import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PublicKey, SystemProgram, type AddressLookupTableAccount, type Connection, type MessageV0, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { priorityFeeFrom } from '../../adapters/live/payments';
import { MAX_TX_VERSION, type Simulation, type TokenBalance } from '../../adapters/live/solana';

/**
 * What the collector's three transaction builders (the claim, the swap, the
 * forward) share: how the accounts of a transaction are listed, how the
 * collector wallet's own property is recognised in a simulation, and how a
 * finalized transaction is read back.
 */

export const SYSTEM_PROGRAM_ID = SystemProgram.programId.toBase58();
export const TOKEN_PROGRAMS = new Set([TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()]);
/** A sane upper bound on the rent of one token account, extensions included. More than this is not rent. */
export const MAX_ACCOUNT_RENT = 5_000_000n;

/** A wallet's associated token account for a mint, under the token program the mint belongs to. */
export function ataFor(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey = TOKEN_PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM_ID)[0];
}

/** Every field of a token account that says who may move what is in it. Null when the bytes are not one. */
export interface TokenAccountFull {
  mint: string;
  owner: string;
  amount: bigint;
  /** A second key allowed to spend from the account, or null. */
  delegate: string | null;
  delegatedAmount: bigint;
  /** A key other than the owner allowed to close the account, or null. */
  closeAuthority: string | null;
}

export function parseTokenAccountFull(data: Uint8Array | null | undefined): TokenAccountFull | null {
  if (!data || data.length < 165) return null;
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  // Byte 108 is the account's state (0 is "not in use"). A Token-2022 account longer than the plain
  // layout says what it is in byte 165: 2 for a token account, 1 for a mint, which is not one.
  if (b.readUInt8(108) === 0 || (b.length > 165 && b.readUInt8(165) !== 2)) return null;
  const key = (at: number): string => new PublicKey(b.subarray(at, at + 32)).toBase58();
  return {
    mint: key(0),
    owner: key(32),
    amount: b.readBigUInt64LE(64),
    delegate: b.readUInt32LE(72) === 0 ? null : key(76),
    delegatedAmount: b.readBigUInt64LE(121),
    closeAuthority: b.readUInt32LE(129) === 0 ? null : key(133),
  };
}

/** Every account a compiled transaction names, in the order the chain numbers them, and which of them it may write to. */
export interface TxAccounts {
  addresses: string[];
  writable: string[];
}

/** Null when an address from a lookup table could not be resolved: such a transaction is never signed. */
export function accountsOf(message: MessageV0, tables: AddressLookupTableAccount[]): TxAccounts | null {
  let keys;
  try {
    keys = message.getAccountKeys({ addressLookupTableAccounts: tables });
  } catch {
    return null;
  }
  const addresses: string[] = [];
  const writable: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys.get(i);
    if (!key) return null;
    addresses.push(key.toBase58());
    if (message.isAccountWritable(i)) writable.push(key.toBase58());
  }
  return { addresses, writable };
}

/** What a simulation says became of the writable accounts it was asked about, by address. */
export function afterOf(sim: Simulation, writable: readonly string[]): Map<string, { lamports: bigint; owner: string; data: Buffer } | null> {
  const out = new Map<string, { lamports: bigint; owner: string; data: Buffer } | null>();
  writable.forEach((address, i) => out.set(address, sim.accounts[i] ?? null));
  return out;
}

export type Balances = NonNullable<Simulation['balances']>;

export const tokenAt = (list: readonly TokenBalance[], addresses: readonly string[], address: string): TokenBalance | undefined => {
  const i = addresses.indexOf(address);
  return i === -1 ? undefined : list.find((b) => b.accountIndex === i);
};

/** How much SOL one account gained in a simulation (negative when it lost). */
export function solDelta(bal: Balances, addresses: readonly string[], address: string): bigint {
  const i = addresses.indexOf(address);
  return i === -1 ? 0n : (bal.post[i] ?? 0n) - (bal.pre[i] ?? 0n);
}

/**
 * Looks at everything the wallet owns that the transaction could have
 * touched, as the simulation left it, and says in words what is wrong, or
 * null when nothing is.
 *
 * `may` lists the wallet's own token accounts the transaction is allowed to
 * change at all: each with the least and the most its balance may change by,
 * or `closes: true` for a wrapped-SOL account that may be closed. Every other
 * token account of the wallet must come out exactly as it went in. And none of
 * them, allowed or not, may come out with another owner, with a second key
 * allowed to spend from it, or with someone else allowed to close it: those
 * are the ways an instruction buried inside another program's call could take
 * hold of the wallet's money without moving any of it yet.
 */
export function walletHarm(args: {
  wallet: string;
  what: string;
  accounts: TxAccounts;
  bal: Balances;
  after: Map<string, { lamports: bigint; owner: string; data: Buffer } | null>;
  may: Map<string, { min: bigint; max: bigint } | { closes: true }>;
}): string | null {
  const { wallet, what, accounts, bal, after, may } = args;
  const me = after.get(wallet);
  if (!me) return `the simulation did not show ${what} afterwards`;
  // A wallet handed to another program is no longer a wallet.
  if (me.owner !== SYSTEM_PROGRAM_ID || me.data.length !== 0) return `the transaction would hand ${what} itself to a program`;

  const indexOf = new Map(accounts.addresses.map((a, i) => [a, i]));
  const mine = new Set<number>();
  for (const b of [...bal.preToken, ...bal.postToken]) if (b.owner === wallet) mine.add(b.accountIndex);
  for (const index of mine) {
    const address = accounts.addresses[index];
    if (address === undefined) return 'the simulation names an account the transaction does not have';
    const was = bal.preToken.find((b) => b.accountIndex === index);
    const is = bal.postToken.find((b) => b.accountIndex === index);
    const rule = may.get(address);
    if (rule && 'closes' in rule) {
      // May be opened, filled, emptied and closed; if it is still there, it must still be the wallet's.
      if (is && is.owner !== wallet) return `the transaction gives away a token account of ${what}`;
      continue;
    }
    if (!was || was.owner !== wallet) {
      // Opened by this transaction, or one that only now names the wallet as its owner.
      if (!rule) return `the transaction opens a token account for ${what} that it has no reason to`;
      if (was && was.owner !== wallet) return `the transaction changes who owns a token account (${address})`;
    }
    if (!is || is.owner !== wallet) return `the transaction takes a token account away from ${what} (${address})`;
    const change = is.amount - (was?.amount ?? 0n);
    if (rule) {
      if (change < rule.min || change > rule.max) return `the transaction changes a token account of ${what} by ${change}, outside what it may (${address})`;
    } else if (change !== 0n) {
      return `the transaction changes another token account of ${what} (${address})`;
    }
  }

  // The same accounts again, by their bytes: who else may spend from them or close them.
  for (const [address, acc] of after) {
    if (!acc || !TOKEN_PROGRAMS.has(acc.owner)) continue;
    const t = parseTokenAccountFull(acc.data);
    if (!t) continue;
    const index = indexOf.get(address);
    const wasMine = index !== undefined && bal.preToken.some((b) => b.accountIndex === index && b.owner === wallet);
    if (t.owner !== wallet && !wasMine) continue;
    if (t.owner !== wallet) return `the transaction gives away a token account of ${what} (${address})`;
    if (t.delegate !== null) return `the transaction lets another key spend from a token account of ${what} (${address})`;
    if (t.closeAuthority !== null && t.closeAuthority !== wallet) return `the transaction lets another key close a token account of ${what} (${address})`;
    if (!may.has(address) && !mine.has(index ?? -1)) return `the transaction opens a token account for ${what} that it has no reason to (${address})`;
  }
  return null;
}

/** The lines of a failed simulation's log that say why, shortened. */
export function hintFrom(logs: readonly string[]): string {
  const lines = logs.filter((l) => /AnchorError|Error Code|Error Message|failed|insufficient|exceeded/i.test(l)).slice(-3);
  return lines.length > 0 ? ` (${lines.join(' | ').slice(0, 400)})` : '';
}

/** The priority fee to set, in micro-lamports per compute unit: what others paid lately, inside the keeper's one cap. */
export async function priorityFee(conn: Connection, cap: number): Promise<number> {
  try {
    return priorityFeeFrom(await conn.getRecentPrioritizationFees(), cap);
  } catch {
    // Not knowing what others pay is no reason to stop: the floor gets a transaction in on a quiet chain,
    // and one that does not get in expires and is made again.
    return priorityFeeFrom([], cap);
  }
}

/** A finalized transaction as the collector reads it back: what it did to its fee payer, and the whole record for the rest. */
export interface Landed {
  ok: boolean;
  /** The first account, which pays the fee. */
  payer: string;
  /** SOL the fee payer gained (negative when it lost), fee included. */
  payerDelta: bigint;
  feeLamports: bigint;
  tx: ParsedTransactionWithMeta;
}

/** Null while the node does not have the transaction at `finalized`. */
export async function readLanded(conn: Connection, sig: string): Promise<Landed | null> {
  const tx = await conn.getParsedTransaction(sig, { commitment: 'finalized', maxSupportedTransactionVersion: MAX_TX_VERSION });
  if (!tx || !tx.meta) return null;
  const payer = tx.transaction.message.accountKeys[0];
  const pre = tx.meta.preBalances[0];
  const post = tx.meta.postBalances[0];
  if (!payer || pre === undefined || post === undefined) throw new Error(`transaction ${sig} has no fee payer on record`);
  return { ok: tx.meta.err === null, payer: payer.pubkey.toBase58(), payerDelta: BigInt(post) - BigInt(pre), feeLamports: BigInt(tx.meta.fee), tx };
}
