import { CP_AMM_PROGRAM_ID, CpAmm } from '@meteora-ag/cp-amm-sdk';
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ComputeBudgetProgram, PublicKey, TransactionInstruction, type Transaction, type VersionedTransaction } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../src/adapters/fake/clock';
import { SOLANA, makeConnection } from '../src/adapters/live/solana';
import { MeteoraFees, type MeteoraFeesOptions } from '../src/collector/live/meteora';
import { ClaimRefusal } from '../src/collector/types';
import { HOUR } from '../src/util';
import { deadRpc, fixture, recordingLogger, replay, type Recorded, type ReplayOptions } from './helpers-live';

/**
 * The fee source against what a mainnet node really answered about a real
 * DAMM v2 pool and a real position in it, while the adapter read them and
 * built and simulated a claim for the position's holder (signature checks off:
 * nothing was signed or sent, and the holder is a stranger's public address).
 * Every other state a test needs is that recording with a few bytes changed.
 * No key exists anywhere in this file, and nothing here reaches a network.
 */

interface Report {
  role: 'holder' | 'delegate';
  claimableLamports: string;
  gainedLamports: string;
  rentLamports: string;
  feeCeilingLamports: string;
  unitsUsed: number;
  unitLimit: number;
  priorityFee: number;
  bytes: number;
  writable: string[];
  slot: number;
}
interface ClaimFixture {
  pool: string;
  mint: string;
  position: string;
  holder: string;
  claimSig: string;
  claimable: string;
  report: Report;
  claimedResult: { ok: boolean; lamports: string; feeLamports: string };
  /** `problem()` and then `claimableLamports()`, on a fresh adapter. */
  preflight: Recorded[];
  /** `rehearse()`, on a fresh adapter. */
  claim: Recorded[];
  /** `claimed(claimSig)`: a claim the holder really made earlier. */
  claimed: Recorded[];
}
/** An account as a node hands it back. */
interface AccountValue {
  lamports: number;
  owner: string;
  data: [string, string];
  [k: string]: unknown;
}
interface SimToken {
  accountIndex: number;
  mint: string;
  owner: string;
  uiTokenAmount: { amount: string; [k: string]: unknown };
  [k: string]: unknown;
}
/** What a node says about a simulated transaction. */
interface SimValue {
  err: unknown;
  logs: string[];
  unitsConsumed: number;
  preBalances?: number[];
  postBalances?: number[];
  preTokenBalances: SimToken[];
  postTokenBalances: SimToken[];
  accounts: (AccountValue | null)[];
}

const F = fixture<ClaimFixture>('meteora-claim-mainnet.json');
const RPC = 'https://rpc.invalid';
const ME = F.holder;
const USDC = SOLANA.mainnet.usdcMint;
const WSOL = 'So11111111111111111111111111111111111111112';
/** A wallet that has nothing to do with the position. */
const OTHER = 'AzM482FbnoPF5aLWfq92yN5qstEKw2ZSk9yXpBSCGdtD';
const RESERVE = 100_000_000n;
const WAITING = BigInt(F.claimable);

/** The accounts of the recorded claim, by the place the chain gives them in the transaction. */
const MY_TOKEN = '4QKGSZr6KYTv5qNttBMPSJYyyT9XSxBx57gQkwtXDjMV';
const MY_WSOL = '46LqEMLzDKUgVRqKPiF78u1aG4PRZgPCp31kjGDvdG6q';
const VAULT_TOKEN = '2cx7oPrQxceppc2ku6VqrdL1se4bwzF8REuhibMDzPjF';
const VAULT_SOL = 'crHWGi5qd89R18LRxLqhKHWF6PjAGxr7JTZFEDTU7Pq';
const NFT_ACCOUNT = 'DdEzh6KJ7rL3fBxLotzn6xGUy8Fk56CyibtnGyERc7Hd';
const POOL_AUTHORITY = 'HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC';
const EVENT_AUTHORITY = '3rmHSu74h1ZcmAisVcWerTCiRDQbUrBKmcwptYGjHfet';
const IX_WALLET = 0;
const IX_MY_TOKEN = 1;
const IX_NFT = 15;

/**
 * Where the program keeps the fields the tests change, as byte offsets into
 * the account. The first test below proves each one with the program's own
 * decoder, so a new layout fails there and not in a confusing place.
 */
const POOL_BASE_FEE = 8;
const POOL_TOKEN_B_MINT = 200;
const POOL_TOKEN_B_FLAG = 483;
const POOL_COLLECT_FEE_MODE = 484;
const POSITION_POOL = 8;
const POSITION_FEE_A_PENDING = 136;
const POSITION_FEE_B_PENDING = 144;
const POSITION_PERMISSION = 392;
/** The same for a token account, which is how the position's NFT is held. */
const TOKEN_OWNER = 32;
const TOKEN_AMOUNT = 64;
const TOKEN_DELEGATE = 72;
const TOKEN_CLOSE_AUTHORITY = 129;
/** The two rights over a position's fees, as the bits of its `delegatePermission`. */
const MAY_CLAIM = 8;
const MAY_CLAIM_TO_OWNER = 16;

const key = (address: string): Buffer => new PublicKey(address).toBuffer();
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
/** A key that may or may not be there, as the token program writes it: four bytes that say whether, then the key. */
const some = (address: string): Buffer => Buffer.concat([u32(1), key(address)]);

/** The account with some of its bytes replaced. */
function put(a: AccountValue, at: number, bytes: Uint8Array | number[]): AccountValue {
  const data = Buffer.from(a.data[0], 'base64');
  data.set(bytes, at);
  return { ...a, data: [data.toString('base64'), 'base64'] };
}
const read64 = (a: AccountValue, at: number): bigint => Buffer.from(a.data[0], 'base64').readBigUInt64LE(at);

type Change = (a: AccountValue) => AccountValue | null;
interface Changes {
  pool?: Change;
  position?: Change;
  nft?: Change;
}

/** Changes the pool, the position or the NFT's account wherever the node hands one back. */
function chain(ch: Changes): NonNullable<ReplayOptions['edit']> {
  return (c) => {
    if (c.method === 'getMultipleAccounts') {
      const r = c.result as { value: (AccountValue | null)[] };
      const by = [ch.pool, ch.position, ch.nft];
      r.value = r.value.map((a, i) => {
        const change = by[i];
        return a && change ? change(a) : a;
      });
    }
    if (c.method === 'getAccountInfo' && ch.position) {
      const r = c.result as { value: AccountValue | null };
      if (r.value) r.value = ch.position(r.value);
    }
    return c;
  };
}

/** Changes what the node says the simulation did. */
function sim(change: (v: SimValue) => void): NonNullable<ReplayOptions['edit']> {
  return (c) => {
    if (c.method === 'simulateTransaction') change((c.result as { value: SimValue }).value);
    return c;
  };
}

/** The owner has named the collector wallet as the position's delegate, with these rights. */
const delegated = (permission: number): Changes => ({
  nft: (a) => put(put(a, TOKEN_OWNER, key(OTHER)), TOKEN_DELEGATE, some(ME)),
  position: (a) => put(a, POSITION_PERMISSION, u32(permission)),
});

function make(calls: readonly Recorded[], opts: ReplayOptions & Partial<MeteoraFeesOptions> = {}) {
  const { edit, loose, ...over } = opts;
  const net = replay(calls, { edit, loose });
  const out = recordingLogger();
  const clock = new FakeClock();
  const fees = new MeteoraFees({
    conn: makeConnection(RPC, { timeoutMs: 5_000, fetch: net.fetch }),
    mint: F.mint,
    pool: F.pool,
    position: F.position,
    collector: ME,
    priorityFeeCap: 1_000_000,
    reserveLamports: RESERVE,
    clock,
    log: out.log,
    ...over,
  });
  return { fees, net, clock, lines: out.lines };
}

/** What `problem()` says about the recorded state with something changed. */
const problemWith = (ch: Changes, over: Partial<MeteoraFeesOptions> = {}): Promise<string | null> => make(F.preflight, { edit: chain(ch), ...over }).fees.problem();

/** The sentence a claim was refused with. Anything but a refusal fails the test. */
const refusal = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'NOT REFUSED',
    (e: unknown) => {
      expect(e).toBeInstanceOf(ClaimRefusal);
      return (e as Error).message;
    },
  );
const refusedWith = (change: (v: SimValue) => void, over: Partial<MeteoraFeesOptions> = {}): Promise<string> => refusal(make(F.claim, { edit: sim(change), ...over }).fees.buildClaim());

const base64 = (tx: VersionedTransaction): string => Buffer.from(tx.serialize()).toString('base64');
const recordedClaim = (): string => (F.claim.find((c) => c.method === 'simulateTransaction')!.params as [string])[0];
const tokenAt = (list: SimToken[], index: number): SimToken => list.find((t) => t.accountIndex === index)!;

describe('the pool and the position, read', () => {
  it('patches the bytes the program keeps each field in', () => {
    // No request is made: the SDK's decoder is all that is wanted of it here.
    const decode = new CpAmm(makeConnection(RPC, { timeoutMs: 1_000, fetch: deadRpc }))._program.coder.accounts;
    const [pool, position] = (F.claim.find((c) => c.method === 'getMultipleAccounts')!.result as { value: AccountValue[] }).value as [AccountValue, AccountValue];
    const poolOf = (a: AccountValue) => decode.decode('pool', Buffer.from(a.data[0], 'base64')) as { tokenBMint: PublicKey; tokenBFlag: number; collectFeeMode: number; poolFees: { baseFee: { baseFeeInfo: { data: number[] } } } };
    const positionOf = (a: AccountValue) => decode.decode('position', Buffer.from(a.data[0], 'base64')) as { pool: PublicKey; feeAPending: { toString(): string }; feeBPending: { toString(): string }; delegatePermission: number };

    expect(poolOf(put(pool, POOL_TOKEN_B_MINT, key(USDC))).tokenBMint.toBase58()).toBe(USDC);
    expect(poolOf(put(pool, POOL_TOKEN_B_FLAG, [1])).tokenBFlag).toBe(1);
    expect(poolOf(put(pool, POOL_COLLECT_FEE_MODE, [0])).collectFeeMode).toBe(0);
    expect(poolOf(put(pool, POOL_BASE_FEE, u64(10_000_000n))).poolFees.baseFee.baseFeeInfo.data.slice(0, 8)).toEqual([...u64(10_000_000n)]);
    expect(positionOf(put(position, POSITION_POOL, key(OTHER))).pool.toBase58()).toBe(OTHER);
    expect(positionOf(put(position, POSITION_FEE_A_PENDING, u64(77n))).feeAPending.toString()).toBe('77');
    expect(positionOf(put(position, POSITION_FEE_B_PENDING, u64(78n))).feeBPending.toString()).toBe('78');
    expect(positionOf(put(position, POSITION_PERMISSION, u32(24))).delegatePermission).toBe(24);
  });

  it('finds nothing wrong with a real pool and the wallet that holds its position, and reads the SOL waiting', async () => {
    const { fees, net, lines } = make(F.preflight);
    expect(await fees.problem()).toBeNull();
    expect(await fees.claimableLamports()).toBe(WAITING);
    expect(WAITING).toBe(3_445_714_850n);

    // The position alone once, for its NFT, then the three accounts together: to stay, and then as they are now.
    expect(net.asked.map((a) => a.method)).toEqual(['getAccountInfo', 'getMultipleAccounts', 'getMultipleAccounts']);
    expect(net.asked.map((a) => (a.params[1] as { commitment: string }).commitment)).toEqual(['finalized', 'finalized', 'confirmed']);
    expect(net.asked[1]!.params[0]).toEqual([F.pool, F.position, NFT_ACCOUNT]);

    expect(lines.filter((l) => l.level === 'info')).toEqual([{ level: 'info', msg: 'the collector wallet may claim: it holds the position', data: { position: F.position, owner: ME } }]);
    // The recorded pool takes 3%, which is what Mayday is built around: nothing to warn of.
    expect(lines.filter((l) => l.level === 'warn')).toEqual([]);
  });

  it('says how it may claim once, not on every look', async () => {
    const { fees, lines } = make(F.preflight);
    await fees.problem();
    await fees.problem();
    await fees.problem();
    expect(lines.filter((l) => l.msg.startsWith('the collector wallet may claim'))).toHaveLength(1);
  });

  it('reads the SOL waiting from the position itself: more owed there is more waiting', async () => {
    const { fees } = make(F.claim, { edit: chain({ position: (a) => put(a, POSITION_FEE_B_PENDING, u64(read64(a, POSITION_FEE_B_PENDING) + 1_000n)) }) });
    expect(await fees.claimableLamports()).toBe(WAITING + 1_000n);
  });

  it('reads the SOL waiting with no collector wallet set at all', async () => {
    const { fees } = make(F.preflight, { collector: null });
    expect(await fees.problem()).toBe('no collector wallet is set (COLLECTOR_ADDRESS)');
    expect(await fees.claimableLamports()).toBe(WAITING);
  });

  it('warns, at most once an hour, of a pool whose fee is not 3%, and does not stop for it', async () => {
    const { fees, lines, clock } = make(F.preflight, { edit: chain({ pool: (a) => put(a, POOL_BASE_FEE, u64(10_000_000n)) }) });
    const warned = () => lines.filter((l) => l.msg === "the pool's base fee is not the 3% Mayday is built around");
    expect(await fees.problem()).toBeNull();
    expect(await fees.problem()).toBeNull();
    expect(warned()).toEqual([{ level: 'warn', msg: "the pool's base fee is not the 3% Mayday is built around", data: { baseFeeBps: 100, expected: 300 } }]);
    clock.advance(HOUR);
    await fees.problem();
    expect(warned()).toHaveLength(2);
  });

  it('says so, and moves nothing, when fees wait in the token itself', async () => {
    const { fees, lines } = make(F.claim, { edit: chain({ position: (a) => put(a, POSITION_FEE_A_PENDING, u64(read64(a, POSITION_FEE_A_PENDING) + 5_000n)) }) });
    expect(await fees.claimableLamports()).toBe(WAITING);
    await fees.claimableLamports();
    expect(lines.filter((l) => l.level === 'warn')).toEqual([{ level: 'warn', msg: 'the position has fees waiting in the token itself: the collector moves SOL only and leaves them', data: { smallestUnits: '5000' } }]);
  });

  it('throws what is wrong with the settings when asked what is waiting', async () => {
    const { fees } = make(F.claim, { edit: chain({ pool: () => null }) });
    await expect(fees.claimableLamports()).rejects.toThrow('POOL_ADDRESS is not an account on this chain');
  });
});

describe('a pool or a position that is not what the settings say', () => {
  it('a position that does not exist', async () => {
    expect(await problemWith({ position: () => null })).toBe('POSITION_ADDRESS is not an account on this chain');
  });

  it('a position another program owns', async () => {
    expect(await problemWith({ position: (a) => ({ ...a, owner: TOKEN_PROGRAM_ID.toBase58() }) })).toBe('POSITION_ADDRESS is not a Meteora DAMM v2 position');
  });

  it("an account of Meteora's that is not a position", async () => {
    // The pool's own bytes, where a position was meant to be.
    const pool = (F.preflight[1]!.result as { value: AccountValue[] }).value[0]!;
    expect(await problemWith({ position: (a) => ({ ...a, data: pool.data }) })).toBe('POSITION_ADDRESS is not a Meteora DAMM v2 position');
  });

  it('a pool that does not exist', async () => {
    expect(await problemWith({ pool: () => null })).toBe('POOL_ADDRESS is not an account on this chain');
  });

  it('a pool another program owns', async () => {
    expect(await problemWith({ pool: (a) => ({ ...a, owner: TOKEN_PROGRAM_ID.toBase58() }) })).toBe('POOL_ADDRESS is not a Meteora DAMM v2 pool (another program owns it)');
  });

  it("an account of Meteora's that is not a pool", async () => {
    const position = (F.preflight[1]!.result as { value: AccountValue[] }).value[1]!;
    expect(await problemWith({ pool: (a) => ({ ...a, data: position.data }) })).toBe('POOL_ADDRESS is not a Meteora DAMM v2 pool');
  });

  it('a pool for another token', async () => {
    expect(await problemWith({}, { mint: USDC })).toBe(`the pool's first token is ${F.mint}, not TOKEN_ADDRESS`);
  });

  it('a pool not paired with SOL', async () => {
    expect(await problemWith({ pool: (a) => put(a, POOL_TOKEN_B_MINT, key(USDC)) })).toBe(`the pool is not paired with SOL (its second token is ${USDC})`);
  });

  it('a pool that takes its fee in both tokens', async () => {
    expect(await problemWith({ pool: (a) => put(a, POOL_COLLECT_FEE_MODE, [0]) })).toBe('the pool does not take its fee in SOL only (its collect fee mode is 0, not 1)');
  });

  it('a pool whose SOL side is a Token-2022 mint', async () => {
    expect(await problemWith({ pool: (a) => put(a, POOL_TOKEN_B_FLAG, [1]) })).toBe("the pool's SOL side is not plain wrapped SOL");
  });

  it('a position in another pool', async () => {
    expect(await problemWith({ position: (a) => put(a, POSITION_POOL, key(OTHER)) })).toBe(`the position belongs to another pool (${OTHER})`);
  });

  it('a position that vanished between the two reads', async () => {
    const gone: NonNullable<ReplayOptions['edit']> = (c) => {
      if (c.method === 'getMultipleAccounts') (c.result as { value: unknown[] }).value[1] = null;
      return c;
    };
    expect(await make(F.preflight, { edit: gone }).fees.problem()).toBe('POSITION_ADDRESS is not a Meteora DAMM v2 position');
  });

  it("a position whose NFT nobody can be shown to hold: no account, an empty one, or one the wrong program owns", async () => {
    const unreadable = "the position's NFT account could not be read, so nobody can be shown to own the position";
    expect(await problemWith({ nft: () => null })).toBe(unreadable);
    expect(await problemWith({ nft: (a) => put(a, TOKEN_AMOUNT, u64(0n)) })).toBe(unreadable);
    expect(await problemWith({ nft: (a) => ({ ...a, owner: TOKEN_PROGRAM_ID.toBase58() }) })).toBe(unreadable);
    expect(await problemWith({ nft: (a) => put(a, 0, key(USDC)) })).toBe(unreadable);
  });
});

describe('who may claim', () => {
  it('not a wallet that neither holds the position nor was given the right', async () => {
    const { fees, net } = make(F.preflight, { collector: OTHER });
    const sentence = `the collector wallet may not claim this position's fees: the position belongs to ${ME}, which has not given the collector wallet the right to claim`;
    expect(await fees.problem()).toBe(sentence);
    // What is waiting is a fact about the position, whoever may claim it.
    expect(await fees.claimableLamports()).toBe(WAITING);
    expect(net.count('simulateTransaction')).toBe(0);
  });

  it('builds no claim for a wallet that may not', async () => {
    const { fees, net } = make(F.claim, { collector: OTHER });
    expect(await refusal(fees.buildClaim())).toMatch(/^the collector wallet may not claim this position's fees: the position belongs to GHByn/);
    expect(net.count('getLatestBlockhash')).toBe(0);
    expect(net.count('simulateTransaction')).toBe(0);
  });

  it('builds no claim with no collector wallet', async () => {
    expect(await refusal(make(F.claim, { collector: null }).fees.buildClaim())).toBe('no collector wallet is set (COLLECTOR_ADDRESS)');
  });

  it('builds no claim on a pool that is not the one in the settings', async () => {
    expect(await refusal(make(F.claim, { edit: chain({ pool: (a) => put(a, POOL_COLLECT_FEE_MODE, [0]) }) }).fees.buildClaim())).toMatch(/does not take its fee in SOL only/);
  });

  it("a delegate the owner gave the right to claim into its own accounts", async () => {
    const { fees, lines } = make(F.preflight, { edit: chain(delegated(MAY_CLAIM)) });
    expect(await fees.problem()).toBeNull();
    expect(lines.filter((l) => l.level === 'info')).toEqual([{ level: 'info', msg: "the collector wallet may claim: the position's owner gave it the right to", data: { position: F.position, owner: OTHER } }]);
  });

  it('a delegate with every right is a delegate that may claim', async () => {
    expect(await problemWith(delegated(0xff))).toBeNull();
  });

  it("not a delegate that may only claim into the owner's accounts: the SOL would never reach the collector wallet", async () => {
    expect(await problemWith(delegated(MAY_CLAIM_TO_OWNER))).toBe(
      `the collector wallet may only claim into the accounts of the position's owner (${OTHER}): the owner must give it the ClaimPositionFee permission, not ClaimPositionFeeToOwner`,
    );
  });

  it('not a delegate given no right over the fees', async () => {
    const sentence = `the collector wallet is named as the position's delegate but was not given the right to claim its fees: the owner (${OTHER}) must give it the ClaimPositionFee permission`;
    expect(await problemWith(delegated(0))).toBe(sentence);
    // Rights over the liquidity are not rights over the fees.
    expect(await problemWith(delegated(1 | 2 | 4 | 32 | 64 | 128))).toBe(sentence);
  });

  it('not a wallet the position names a right for but the NFT does not name as delegate', async () => {
    expect(await problemWith({ nft: (a) => put(a, TOKEN_OWNER, key(OTHER)), position: (a) => put(a, POSITION_PERMISSION, u32(MAY_CLAIM)) })).toMatch(/^the collector wallet may not claim this position's fees/);
  });

  it('says again how it may claim when that changes', async () => {
    let asDelegate = false;
    const becomes = chain(delegated(MAY_CLAIM));
    const { fees, lines } = make(F.preflight, { edit: (c, q) => (asDelegate ? becomes(c, q) : c) });
    await fees.problem();
    asDelegate = true;
    await fees.problem();
    expect(lines.filter((l) => l.level === 'info').map((l) => l.msg)).toEqual(['the collector wallet may claim: it holds the position', "the collector wallet may claim: the position's owner gave it the right to"]);
  });
});

describe('the claim, built', () => {
  it('builds exactly the transaction that was simulated on mainnet, and signs nothing', async () => {
    const { fees, net } = make(F.claim);
    const { tx, lastValidHeight } = await fees.buildClaim();
    // The recorded simulation is only played back for these very bytes.
    expect(base64(tx)).toBe(recordedClaim());
    expect(lastValidHeight).toBe(456_483_951);
    expect(tx.signatures).toHaveLength(1);
    expect(tx.signatures[0]!.every((b) => b === 0)).toBe(true);
    expect(net.asked.map((a) => a.method).sort()).toEqual(['getAccountInfo', 'getLatestBlockhash', 'getMultipleAccounts', 'getRecentPrioritizationFees', 'simulateTransaction']);
    expect(net.count('sendTransaction')).toBe(0);

    // Simulated at or after the slot the pool was read at, with signature checks off and the real blockhash.
    const config = net.asked.find((a) => a.method === 'simulateTransaction')!.params[1] as Record<string, unknown>;
    expect(config).toMatchObject({ sigVerify: false, replaceRecentBlockhash: false, commitment: 'confirmed', accounts: { addresses: F.report.writable } });
    expect(config['minContextSlot']).toBe((F.claim[1]!.result as { context: { slot: number } }).context.slot);
  });

  it('names the accounts of a claim and no others', async () => {
    const { tx } = await make(F.claim).fees.buildClaim();
    const m = tx.message;
    const keys = m.staticAccountKeys.map((k) => k.toBase58());
    expect(m.addressTableLookups).toEqual([]);
    expect(m.header.numRequiredSignatures).toBe(1);
    expect(keys[0]).toBe(ME);

    const called = m.compiledInstructions.map((ix) => ({ program: keys[ix.programIdIndex]!, accounts: ix.accountKeyIndexes.map((i) => keys[i]!), data: Buffer.from(ix.data) }));
    expect(called.map((c) => c.program)).toEqual([
      ComputeBudgetProgram.programId.toBase58(),
      ComputeBudgetProgram.programId.toBase58(),
      // The wallet's two token accounts, opened if they are not there yet.
      ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
      ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
      CP_AMM_PROGRAM_ID.toBase58(),
      // The wrapped-SOL account closed into the wallet: that is how wrapped SOL becomes SOL.
      TOKEN_PROGRAM_ID.toBase58(),
    ]);
    expect(called[4]!.accounts).toEqual([
      POOL_AUTHORITY,
      F.pool,
      F.position,
      MY_TOKEN,
      MY_WSOL,
      VAULT_TOKEN,
      VAULT_SOL,
      F.mint,
      WSOL,
      NFT_ACCOUNT,
      ME,
      TOKEN_PROGRAM_ID.toBase58(),
      TOKEN_PROGRAM_ID.toBase58(),
      EVENT_AUTHORITY,
      CP_AMM_PROGRAM_ID.toBase58(),
    ]);
    // CloseAccount (9): the wrapped-SOL account, its lamports to the wallet, on the wallet's say.
    expect([...called[5]!.data]).toEqual([9]);
    expect(called[5]!.accounts).toEqual([MY_WSOL, ME, ME]);

    const writable = keys.filter((_, i) => m.isAccountWritable(i));
    expect(writable).toEqual([ME, MY_TOKEN, MY_WSOL, F.position, VAULT_TOKEN, VAULT_SOL]);
    expect(writable).toEqual(F.report.writable);
  });

  it('reports what the simulation showed: the SOL waiting, less the fee', async () => {
    const { fees, lines } = make(F.claim);
    const report = await fees.rehearse();
    expect({ ...report, claimableLamports: String(report.claimableLamports), gainedLamports: String(report.gainedLamports), rentLamports: String(report.rentLamports), feeCeilingLamports: String(report.feeCeilingLamports) }).toEqual(F.report);
    expect(report.gainedLamports).toBe(WAITING - report.feeCeilingLamports);
    expect(report.unitsUsed).toBeLessThan(report.unitLimit);
    expect(lines.find((l) => l.msg === 'claim built and simulated')?.data).toMatchObject({ as: 'holder', units: 37_905 });
  });

  it('builds the same claim for a delegate with the right: the wallet that signs is the wallet that is paid', async () => {
    // The chain's own word on a delegate is not in this recording: the simulation played back is the holder's.
    // What this shows is that the adapter asks for the same transaction and reports who it claims as.
    const { fees } = make(F.claim, { edit: chain(delegated(MAY_CLAIM)) });
    const { tx, report } = await (fees as unknown as { prepare(): Promise<{ tx: VersionedTransaction; report: { role: string } }> }).prepare();
    expect(base64(tx)).toBe(recordedClaim());
    expect(report.role).toBe('delegate');
  });
});

describe('a claim that is not a plain claim is never handed back', () => {
  it('a simulation that failed', async () => {
    const said = await refusedWith((v) => {
      v.err = { InstructionError: [4, { Custom: 6053 }] };
      v.logs.push('Program log: AnchorError occurred. Error Code: InvalidPermission. Error Number: 6053.');
    });
    expect(said).toBe('the simulation failed: {"InstructionError":[4,{"Custom":6053}]} (Program log: AnchorError occurred. Error Code: InvalidPermission. Error Number: 6053.)');
  });

  it('a node that would not simulate', async () => {
    const { fees } = make(F.claim, { edit: (c) => (c.method === 'simulateTransaction' ? { method: c.method, params: c.params, error: { code: -32002, message: 'node is behind' } } : c) });
    expect(await refusal(fees.buildClaim())).toMatch(/^the simulation could not be run: /);
  });

  it('a node that does not say what each account held before and after', async () => {
    const unproven = 'the node did not report balances before and after, so the claim cannot be proven';
    expect(await refusedWith((v) => delete v.preBalances)).toBe(unproven);
    expect(await refusedWith((v) => v.postBalances!.pop())).toBe(unproven);
    // A list for another transaction than this one.
    expect(
      await refusedWith((v) => {
        v.preBalances!.push(0);
        v.postBalances!.push(0);
      }),
    ).toBe(unproven);
  });

  it('SOL that does not go up', async () => {
    expect(await refusedWith((v) => (v.postBalances![IX_WALLET] = v.preBalances![IX_WALLET]!))).toBe(`the simulation paid the collector wallet 0 lamports where ${WAITING} were waiting`);
    // The fee is all that may be missing: one lamport more is refused.
    expect(await refusedWith((v) => (v.postBalances![IX_WALLET]! -= 1))).toBe(`the simulation paid the collector wallet ${WAITING - 6_501n} lamports where ${WAITING} were waiting`);
    expect(await refusedWith((v) => (v.postBalances![IX_WALLET] = v.preBalances![IX_WALLET]! - 6_500))).toMatch(/^the simulation paid the collector wallet -6500 lamports/);
  });

  it("SOL moved through the wallet's token account that is not its rent", async () => {
    expect(await refusedWith((v) => (v.postBalances![IX_MY_TOKEN]! += 6_000_000))).toBe("the claim moves 6000000 lamports through the wallet's token account, which is not rent");
    expect(await refusedWith((v) => (v.postBalances![IX_MY_TOKEN]! -= 1))).toBe("the claim moves -1 lamports through the wallet's token account, which is not rent");
  });

  it('rent for a token account the claim opens counts towards what was paid', async () => {
    // As it is for a wallet that has never held the token: 1,488,440 lamports stay in the new account.
    const { fees } = make(F.claim, {
      edit: sim((v) => {
        v.preBalances![IX_MY_TOKEN] = 0;
        v.postBalances![IX_MY_TOKEN] = 1_488_440;
        v.postBalances![IX_WALLET]! -= 1_488_440;
        v.preTokenBalances = v.preTokenBalances.filter((t) => t.accountIndex !== IX_MY_TOKEN);
      }),
    });
    const report = await fees.rehearse();
    expect(report.rentLamports).toBe(1_488_440n);
    expect(report.gainedLamports).toBe(WAITING - 6_500n - 1_488_440n);
  });

  it("less of the token in the wallet's own account", async () => {
    const said = await refusedWith((v) => {
      tokenAt(v.preTokenBalances, IX_MY_TOKEN).uiTokenAmount.amount = '1000';
      tokenAt(v.postTokenBalances, IX_MY_TOKEN).uiTokenAmount.amount = '400';
    });
    expect(said).toBe(`the transaction changes a token account of the collector wallet by -600, outside what it may (${MY_TOKEN})`);
  });

  it('another token account of the wallet changed', async () => {
    expect(await refusedWith((v) => (tokenAt(v.postTokenBalances, IX_NFT).uiTokenAmount.amount = '0'))).toBe(`the transaction changes another token account of the collector wallet (${NFT_ACCOUNT})`);
  });

  it('a token account taken from the wallet', async () => {
    const taken = `the transaction takes a token account away from the collector wallet (${NFT_ACCOUNT})`;
    expect(await refusedWith((v) => (tokenAt(v.postTokenBalances, IX_NFT).owner = OTHER))).toBe(taken);
    expect(await refusedWith((v) => (v.postTokenBalances = v.postTokenBalances.filter((t) => t.accountIndex !== IX_NFT)))).toBe(taken);
  });

  it('a token account opened for the wallet that a claim has no reason to open', async () => {
    const said = await refusedWith((v) => v.postTokenBalances.push({ ...tokenAt(v.postTokenBalances, IX_NFT), accountIndex: 16, mint: USDC }));
    expect(said).toBe('the transaction opens a token account for the collector wallet that it has no reason to');
  });

  it("another key let in to the wallet's token account without a lamport moving", async () => {
    const mine = (v: SimValue, bytes: (a: AccountValue) => AccountValue): void => {
      v.accounts[IX_MY_TOKEN] = bytes(v.accounts[IX_MY_TOKEN]!);
    };
    expect(await refusedWith((v) => mine(v, (a) => put(a, TOKEN_DELEGATE, some(OTHER))))).toBe(`the transaction lets another key spend from a token account of the collector wallet (${MY_TOKEN})`);
    expect(await refusedWith((v) => mine(v, (a) => put(a, TOKEN_CLOSE_AUTHORITY, some(OTHER))))).toBe(`the transaction lets another key close a token account of the collector wallet (${MY_TOKEN})`);
    expect(await refusedWith((v) => mine(v, (a) => put(a, TOKEN_OWNER, key(OTHER))))).toBe(`the transaction gives away a token account of the collector wallet (${MY_TOKEN})`);
  });

  it('the wallet itself handed to a program, or not shown', async () => {
    expect(await refusedWith((v) => (v.accounts[IX_WALLET]!.owner = CP_AMM_PROGRAM_ID.toBase58()))).toBe('the transaction would hand the collector wallet itself to a program');
    expect(await refusedWith((v) => (v.accounts[IX_WALLET] = null))).toBe('the simulation did not show the collector wallet afterwards');
  });

  it('a wallet left under its reserve', async () => {
    const left = BigInt((F.claim.find((c) => c.method === 'simulateTransaction')!.result as { value: SimValue }).value.accounts[IX_WALLET]!.lamports);
    expect(await refusedWith(() => undefined, { reserveLamports: left + 1n })).toBe('the claim would leave the collector wallet with less SOL than its reserve');
    await expect(make(F.claim, { reserveLamports: left }).fees.buildClaim()).resolves.toBeDefined();
  });

  describe('were the SDK ever to build something else', () => {
    /** The adapter with its SDK made to hand back the real claim with something added. */
    function tampered(add: (tx: Transaction) => void) {
      const made = make(F.claim);
      const amm = (made.fees as unknown as { amm: CpAmm }).amm;
      const real = amm.claimPositionFee2.bind(amm);
      vi.spyOn(amm, 'claimPositionFee2').mockImplementation(async (p) => {
        const tx = await real(p);
        add(tx);
        return tx;
      });
      return made;
    }
    const claimOf = (tx: Transaction): TransactionInstruction => tx.instructions.find((ix) => ix.programId.equals(CP_AMM_PROGRAM_ID))!;

    it('an account written to that is not part of a claim', async () => {
      const { fees, net } = tampered((tx) => claimOf(tx).keys.push({ pubkey: new PublicKey(OTHER), isSigner: false, isWritable: true }));
      expect(await refusal(fees.buildClaim())).toBe(`the claim would write to an account that is not part of a claim (${OTHER})`);
      // Refused on sight: the node is not even asked to simulate it.
      expect(net.count('simulateTransaction')).toBe(0);
    });

    it('a program called that is not part of a claim', async () => {
      const memo = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
      const { fees, net } = tampered((tx) => tx.add(new TransactionInstruction({ programId: new PublicKey(memo), keys: [], data: Buffer.from('hello') })));
      expect(await refusal(fees.buildClaim())).toBe(`the claim calls a program that is not part of a claim (${memo})`);
      expect(net.count('simulateTransaction')).toBe(0);
    });

    it('a second signature asked for', async () => {
      const { fees, net } = tampered((tx) => claimOf(tx).keys.push({ pubkey: new PublicKey(OTHER), isSigner: true, isWritable: false }));
      expect(await refusal(fees.buildClaim())).toBe('the claim asks for a signature other than the collector wallet');
      expect(net.count('simulateTransaction')).toBe(0);
    });
  });
});

describe('what a claim paid, read back', () => {
  it("is the wallet's own SOL before and after a real claim, with the fee added back", async () => {
    const { fees, net } = make(F.claimed);
    expect(await fees.claimed(F.claimSig)).toEqual({ ok: true, lamports: BigInt(F.claimedResult.lamports), feeLamports: BigInt(F.claimedResult.feeLamports) });
    expect(BigInt(F.claimedResult.lamports)).toBe(4_267_961_362n);
    expect(net.asked).toHaveLength(1);
    expect(net.asked[0]!.params[1]).toMatchObject({ commitment: 'finalized' });

    const meta = (F.claimed[0]!.result as { meta: { preBalances: number[]; postBalances: number[]; fee: number } }).meta;
    expect(BigInt(meta.postBalances[0]! - meta.preBalances[0]! + meta.fee)).toBe(4_267_961_362n);
  });

  it('is nothing for a claim that failed on chain, which still cost its fee', async () => {
    const failed: NonNullable<ReplayOptions['edit']> = (c) => {
      const meta = (c.result as { meta: { err: unknown; preBalances: number[]; postBalances: number[]; fee: number } }).meta;
      meta.err = { InstructionError: [4, { Custom: 6053 }] };
      meta.postBalances[0] = meta.preBalances[0]! - meta.fee;
      return c;
    };
    expect(await make(F.claimed, { edit: failed }).fees.claimed(F.claimSig)).toEqual({ ok: false, lamports: 0n, feeLamports: 7_033n });
  });

  it('is never less than nothing', async () => {
    const lost: NonNullable<ReplayOptions['edit']> = (c) => {
      const meta = (c.result as { meta: { preBalances: number[]; postBalances: number[] } }).meta;
      meta.postBalances[0] = meta.preBalances[0]! - 50_000;
      return c;
    };
    expect(await make(F.claimed, { edit: lost }).fees.claimed(F.claimSig)).toEqual({ ok: true, lamports: 0n, feeLamports: 7_033n });
  });

  it('is not known while the transaction is not final', async () => {
    expect(await make(F.claimed, { edit: (c) => ({ ...c, result: null }) }).fees.claimed(F.claimSig)).toBeNull();
  });

  it("refuses to count another wallet's transaction", async () => {
    await expect(make(F.claimed, { collector: OTHER }).fees.claimed(F.claimSig)).rejects.toThrow(`transaction ${F.claimSig} was not paid for by the collector wallet`);
  });

  it('lets a node that cannot be reached be an ordinary error, to be tried again', async () => {
    const fees = new MeteoraFees({ conn: makeConnection(RPC, { timeoutMs: 1_000, fetch: deadRpc }), mint: F.mint, pool: F.pool, position: F.position, collector: ME, priorityFeeCap: 1_000_000, reserveLamports: RESERVE, clock: new FakeClock(), log: recordingLogger().log });
    await expect(fees.problem()).rejects.not.toBeInstanceOf(ClaimRefusal);
    await expect(fees.buildClaim()).rejects.not.toBeInstanceOf(ClaimRefusal);
  });
});
