import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { Connection, PublicKey, type Commitment, type VersionedTransaction } from '@solana/web3.js';

export type SolanaNetwork = 'mainnet' | 'testnet';

/**
 * What the keeper needs to know of Solana and of Orderly's vault on it, by
 * network. "testnet" is Orderly's test network, which lives on Solana devnet.
 * Every value is recorded, with where it came from, in docs/INTEGRATION.md.
 */
export const SOLANA = {
  mainnet: {
    publicRpc: 'https://api.mainnet-beta.solana.com',
    /** The first block's hash: it names the cluster, so an RPC of the wrong one is caught at start. */
    genesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    vaultProgram: 'ErBmAD61mGFKvrFNaTJuxoPwqrS8GgtwtqJTJVjFWx9Q',
    vaultAuthority: '2AoLiH5kVBG2ot1qKoh4ro8F95KQb7HEBbJmkxrwYBec',
    /** The vault's own USDC account: every deposit goes into it and every withdrawal comes out of it. */
    vaultUsdc: '77puyQ4K4ov82qzBuda4q9iMh2Ux49YnnBNWqxQkcrXE',
    lookupTable: '8iq7xCQt3bLdRRn4A46d5GuaXYinBoiAhbe2sUmZVzwg',
    /** Orderly's chain as LayerZero numbers it. */
    orderlyEid: 30213,
    /** Orderly's contract on its own chain that the vault's messages go to. */
    peer: '0xCecAe061aa078e13b5e70D5F9eCee90a3F2B6AeA',
    /** Compute units a deposit may use. Measured 346,303 on a real mainnet deposit (three verifiers). */
    depositComputeUnits: 500_000,
  },
  testnet: {
    publicRpc: 'https://api.devnet.solana.com',
    genesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    usdcMint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    vaultProgram: '9shwxWDUNhtwkHocsUAmrNAQfBH2DHh4njdAEdHZZkF2',
    vaultAuthority: 'CT9AgCVpWQCuPyVMriYKxTdrkH5DFmn2oiYhGKcNwPCm',
    vaultUsdc: 'HL4NkDbY9FgQySWJwpK92W8iXq1b5wovLvL7K3roedCj',
    lookupTable: 'BbGKfxuPwDmu58BjPpd7PMG69TqnZjSpKaLDMgf9E9Dr',
    orderlyEid: 40200,
    peer: '0x5Bf771A65d057e778C5f0Ed52A0003316f94322D',
    /** Measured 225,576 on Orderly's own faucet deposit (one verifier). */
    depositComputeUnits: 400_000,
  },
} as const;

export const USDC_DECIMALS = 6;
/** Size of an SPL token account. */
export const TOKEN_ACCOUNT_BYTES = 165;
/** The newest transaction version the keeper reads. Mainnet has had version 1 since 2026: Orderly's withdrawals use it. */
export const MAX_TX_VERSION = 1;

/** web3.js's own type for the `fetch` it is given. */
export type RpcFetch = NonNullable<NonNullable<ConstructorParameters<typeof Connection>[1] & object>['fetch']>;

/**
 * A connection whose every request gives up after `timeoutMs`, and which
 * never retries by itself: a 429 is an error at once, because the callers own
 * their retries and some of them have two seconds to live. Tests hand in a
 * `fetch` that answers from recorded replies.
 */
export function makeConnection(url: string, opts: { timeoutMs: number; commitment?: Commitment; fetch?: RpcFetch }): Connection {
  const inner: RpcFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const withTimeout: RpcFetch = (input, init) => inner(input, { ...init, signal: AbortSignal.timeout(opts.timeoutMs) });
  return new Connection(url, { commitment: opts.commitment ?? 'finalized', disableRetryOnRateLimit: true, fetch: withTimeout });
}

/**
 * A wallet's USDC account: the ASSOCIATED token account of the wallet for the
 * mint, and nothing else. A wallet can own other token accounts for the same
 * mint; the keeper neither reads nor pays them, so that "the payout wallet's
 * USDC" is one account whose every change is one transaction in its history.
 */
export function ataOf(owner: PublicKey, mint: PublicKey): PublicKey {
  // Derived by hand so that an owner off the curve gets an address too: reading such an account is harmless.
  return PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM_ID)[0];
}

export interface TokenAccountData {
  mint: string;
  owner: string;
  amount: bigint;
}

/** Reads mint, owner and amount out of an SPL token account's bytes. Null when the bytes are not one. */
export function parseTokenAccount(data: Uint8Array | null | undefined): TokenAccountData | null {
  if (!data || data.length < 72) return null;
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return { mint: new PublicKey(b.subarray(0, 32)).toBase58(), owner: new PublicKey(b.subarray(32, 64)).toBase58(), amount: b.readBigUInt64LE(64) };
}

/** Supply and decimals out of an SPL mint's bytes (82 bytes: supply at 36, decimals at 44). Null when the bytes are not one. */
export function parseMint(data: Uint8Array | null | undefined): { supply: bigint; decimals: number } | null {
  if (!data || data.length < 82) return null;
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return { supply: b.readBigUInt64LE(36), decimals: b.readUInt8(44) };
}

/** An amount of micro USDC as a JS number. Throws past 2^53: such a figure is a bug, not a balance. */
export function microOf(amount: bigint): number {
  if (amount < 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`amount out of range: ${amount}`);
  return Number(amount);
}

/**
 * The bytes of every `Program data:` line a given program wrote while it was
 * the one running, in order. The logs name each program as it is entered and
 * left, so an event is only ever taken from the program that owns it: another
 * program in the same transaction cannot pass its own bytes off as the vault's.
 */
export function programDataOf(logs: readonly string[], program: string): Buffer[] {
  const out: Buffer[] = [];
  const stack: string[] = [];
  for (const line of logs) {
    const enter = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[\d+\]$/.exec(line);
    if (enter?.[1]) {
      stack.push(enter[1]);
      continue;
    }
    if (/^Program [1-9A-HJ-NP-Za-km-z]{32,44} (success|failed)/.test(line)) {
      stack.pop();
      continue;
    }
    if (line.startsWith('Program data: ') && stack[stack.length - 1] === program) {
      try {
        out.push(Buffer.from(line.slice('Program data: '.length).trim(), 'base64'));
      } catch {
        // Not base64: not an event.
      }
    }
  }
  return out;
}

/** One token account's balance as a simulation or a transaction reports it. */
export interface TokenBalance {
  /** Position of the account among the transaction's account keys (its own, then those from lookup tables). */
  accountIndex: number;
  mint: string;
  owner: string;
  amount: bigint;
}

export interface Simulation {
  slot: number;
  /** Null when the transaction would succeed. */
  err: unknown;
  logs: string[];
  unitsConsumed: number;
  /** The accounts asked for, as they would be afterwards, in the order asked. */
  accounts: ({ lamports: bigint; owner: string; data: Buffer } | null)[];
  returnData: { programId: string; data: Buffer } | null;
  /**
   * Every account's SOL, and every token account's balance, before and after,
   * from the node's own run of the transaction: both ends from one state, so
   * nothing that happens to the wallet meanwhile can blur the difference.
   * Null from a node too old to report them.
   */
  balances: { pre: bigint[]; post: bigint[]; preToken: TokenBalance[]; postToken: TokenBalance[] } | null;
}

interface RawRpc {
  _rpcRequest(method: string, args: unknown[]): Promise<{ result?: unknown; error?: { message?: string } }>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function tokenBalances(v: unknown): TokenBalance[] | null {
  if (!Array.isArray(v)) return null;
  const out: TokenBalance[] = [];
  for (const r of v) {
    const ui = isObj(r) ? r['uiTokenAmount'] : null;
    if (!isObj(r) || !isObj(ui) || typeof r['accountIndex'] !== 'number' || typeof r['mint'] !== 'string' || typeof ui['amount'] !== 'string') return null;
    out.push({ accountIndex: r['accountIndex'], mint: r['mint'], owner: typeof r['owner'] === 'string' ? r['owner'] : '', amount: BigInt(ui['amount']) });
  }
  return out;
}

/**
 * Simulates a transaction and returns everything the node says about it.
 * web3.js's own call drops the before-and-after balances newer nodes report,
 * and those are what a payment is proven with, so the request is made through
 * the connection's transport directly.
 */
export async function simulate(
  conn: Connection,
  tx: VersionedTransaction,
  opts: { sigVerify: boolean; replaceRecentBlockhash: boolean; minContextSlot?: number; accounts?: string[] },
): Promise<Simulation> {
  const config = {
    encoding: 'base64',
    commitment: 'confirmed',
    sigVerify: opts.sigVerify,
    replaceRecentBlockhash: opts.replaceRecentBlockhash,
    ...(opts.minContextSlot !== undefined ? { minContextSlot: opts.minContextSlot } : {}),
    ...(opts.accounts ? { accounts: { encoding: 'base64', addresses: opts.accounts } } : {}),
  };
  const res = await (conn as unknown as RawRpc)._rpcRequest('simulateTransaction', [Buffer.from(tx.serialize()).toString('base64'), config]);
  if (res.error) throw new Error(`simulateTransaction: ${res.error.message ?? 'error'}`);
  const result = res.result;
  const value = isObj(result) ? result['value'] : null;
  const context = isObj(result) ? result['context'] : null;
  if (!isObj(value) || !isObj(context) || typeof context['slot'] !== 'number') throw new Error('simulateTransaction: no result');
  const accounts = (Array.isArray(value['accounts']) ? value['accounts'] : []).map((a: unknown) => {
    if (!isObj(a) || typeof a['lamports'] !== 'number' || typeof a['owner'] !== 'string' || !Array.isArray(a['data'])) return null;
    return { lamports: BigInt(a['lamports']), owner: a['owner'], data: Buffer.from(String(a['data'][0] ?? ''), 'base64') };
  });
  const rd = value['returnData'];
  const returnData = isObj(rd) && typeof rd['programId'] === 'string' && Array.isArray(rd['data']) ? { programId: rd['programId'], data: Buffer.from(String(rd['data'][0] ?? ''), 'base64') } : null;
  const lamports = (v: unknown): bigint[] | null => (Array.isArray(v) && v.every((n) => typeof n === 'number' && Number.isSafeInteger(n)) ? v.map((n) => BigInt(n as number)) : null);
  const pre = lamports(value['preBalances']);
  const post = lamports(value['postBalances']);
  const preToken = tokenBalances(value['preTokenBalances']);
  const postToken = tokenBalances(value['postTokenBalances']);
  return {
    slot: context['slot'],
    err: value['err'] ?? null,
    logs: Array.isArray(value['logs']) ? value['logs'].map(String) : [],
    unitsConsumed: typeof value['unitsConsumed'] === 'number' ? value['unitsConsumed'] : 0,
    accounts,
    returnData,
    balances: pre && post && preToken && postToken && pre.length === post.length ? { pre, post, preToken, postToken } : null,
  };
}
