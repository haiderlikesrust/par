import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, type VersionedTransaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../src/adapters/fake/clock';
import { JupiterApi, JupiterBusy } from '../src/adapters/live/jupiter-api';
import { makeConnection } from '../src/adapters/live/solana';
import type { FetchLike } from '../src/adapters/live/transport';
import { floorMicro, usdToLamports } from '../src/collector/amounts';
import { accountsOf } from '../src/collector/live/chain';
import { JUPITER_PROGRAM, JupiterSwapper, checkSwapMessage, type JupiterSwapperOptions } from '../src/collector/live/jupiter';
import { SwapRefusal, type SwapTerms } from '../src/collector/types';
import { clone, deadRpc, fixture, http, recordingLogger, replay, type Recorded, type Reply, type ReplayOptions } from './helpers-live';

/**
 * The swapper against one order Jupiter's public API really gave for 1 SOL of
 * a stranger's public wallet, and against what a mainnet node answered while
 * the adapter put that order together and simulated it (signature checks off:
 * nothing was signed or sent). Every order that must be refused is that one
 * with something changed: in Jupiter's answer, or in what the node says the
 * simulation did. No key exists anywhere in this file, and nothing here
 * reaches a network.
 */

interface RawIx {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}
/** Jupiter's answer to `/swap/v2/build`. */
interface Build {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  computeBudgetInstructions: RawIx[];
  setupInstructions: RawIx[];
  swapInstruction: RawIx;
  cleanupInstruction: RawIx | null;
  otherInstructions: RawIx[];
  tipInstruction: RawIx | null;
  addressesByLookupTableAddress: Record<string, string[]>;
  blockhashWithMetadata: { blockhash: string };
  [k: string]: unknown;
}
interface Figures {
  lastValidHeight: number;
  lamports: string;
  route: string;
  expectedMicro: number;
  minimumMicro: number;
  floorMicro: number;
  simulatedMicro: number;
  feeCeilingLamports: string;
}
interface SwapFixture {
  taker: string;
  payout: string;
  usdcMint: string;
  lamports: string;
  solPrice: number;
  slippageBps: number;
  overhead: string;
  offer: Figures;
  report: Record<string, unknown>;
  http: { url: string; status: number; body: Build }[];
  rpc: Recorded[];
  /** A finalized transfer of USDC somebody else made, read the way a landed swap is. */
  landed: { sig: string; payer: string; receiver: string; result: { ok: boolean; micro: number; spentLamports: string }; rpc: Recorded[] };
}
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

const J = fixture<SwapFixture>('jupiter-swap-mainnet.json');
const RPC = 'https://rpc.invalid';
const ME = J.taker;
const PAYOUT = J.payout;
const USDC = J.usdcMint;
const SOL = BigInt(J.lamports);
const TERMS: SwapTerms = { slippageBps: J.slippageBps, solPrice: J.solPrice };
const FLOOR = J.offer.floorMicro;
const RESERVE = 100_000_000n;

const SYSTEM = SystemProgram.programId.toBase58();
const TOKEN = TOKEN_PROGRAM_ID.toBase58();
const ATA = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
const BUDGET = ComputeBudgetProgram.programId.toBase58();
const WSOL = 'So11111111111111111111111111111111111111112';
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
/** A token that is neither side of the swap. */
const THIRD_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
/** A wallet that has nothing to do with the swap. */
const OTHER = '78XzttEEYUBXBdMtYJf9wJFfji9xCTsN1ZHWoHwU43oi';

/** The accounts of the recorded order, by the place the chain gives them in the transaction. */
const MY_WSOL = '46LqEMLzDKUgVRqKPiF78u1aG4PRZgPCp31kjGDvdG6q';
const MY_USDC = 'EY7bQP426N2Sx9NDWnKexYQYgtU4RH16S1xFn9U6SVZg';
const DEST = 'Ca3tfkfMZHP8r8Mt2seZwHkwHo2Yr5SUchykksDvzfaN';
const IX_WALLET = 0;
const IX_MY_USDC = 2;
const IX_DEST = 3;
/** Jupiter's setup instructions, in the order it sends them. */
const SETUP_OPEN_WSOL = 0;
const SETUP_FUND = 1;
const SETUP_SYNC = 2;
const SETUP_OPEN_USDC = 3;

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
function put(a: AccountValue, at: number, bytes: Uint8Array | number[]): AccountValue {
  const data = Buffer.from(a.data[0], 'base64');
  data.set(bytes, at);
  return { ...a, data: [data.toString('base64'), 'base64'] };
}

/** An instruction as Jupiter writes one. `s` marks a signer, `w` an account written to. */
const ix = (programId: string, accounts: [string, string?][], data: Uint8Array | number[]): RawIx => ({
  programId,
  accounts: accounts.map(([pubkey, flags = '']) => ({ pubkey, isSigner: flags.includes('s'), isWritable: flags.includes('w') })),
  data: Buffer.from(data).toString('base64'),
});

interface MakeOpts extends ReplayOptions, Partial<JupiterSwapperOptions> {
  /** Changes Jupiter's recorded answer before it is given. */
  body?: (b: Build) => void;
  /** Answers in Jupiter's place. */
  answer?: () => Reply;
  calls?: readonly Recorded[];
}

function make(opts: MakeOpts = {}) {
  const { edit, loose, body, answer, calls, ...over } = opts;
  const net = replay(calls ?? J.rpc, { edit, loose });
  const web = http(() => {
    if (answer) return answer();
    const b = clone(J.http[0]!.body);
    body?.(b);
    return { status: J.http[0]!.status, body: b };
  });
  const out = recordingLogger();
  const clock = new FakeClock();
  const api = new JupiterApi({ fetch: web.fetch, clock, log: out.log, sleep: async (ms) => void clock.advance(ms) });
  const swapper = new JupiterSwapper({
    conn: makeConnection(RPC, { timeoutMs: 5_000, fetch: net.fetch }),
    api,
    collector: ME,
    payout: PAYOUT,
    usdcMint: USDC,
    maxSlippagePct: 1,
    maxOrderUsd: 2_000,
    priorityFeeCap: 1_000_000,
    reserveLamports: RESERVE,
    log: out.log,
    ...over,
  });
  return { swapper, net, web, clock, lines: out.lines };
}

/** The sentence an order was refused with. Anything but a refusal fails the test. */
const refusal = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'NOT REFUSED',
    (e: unknown) => {
      expect(e).toBeInstanceOf(SwapRefusal);
      return (e as Error).message;
    },
  );

const NOT_SIGNED = 'the swap is not one the collector signs: ';

/** What is wrong with the transaction's own bytes when Jupiter's answer is changed. Never simulated. */
async function shape(change: (b: Build) => void): Promise<string> {
  const m = make({ body: change });
  const said = await refusal(m.swapper.quote(SOL, TERMS));
  expect(m.net.count('simulateTransaction')).toBe(0);
  expect(said.startsWith(NOT_SIGNED)).toBe(true);
  return said.slice(NOT_SIGNED.length);
}

/** The second simulation is the one of the transaction as it would be signed: it names the accounts to be shown. */
const isFinalRun = (c: Recorded): boolean => c.method === 'simulateTransaction' && (c.params as [string, { accounts?: unknown }])[1].accounts !== undefined;
const finalRun = (change: (v: SimValue) => void): NonNullable<ReplayOptions['edit']> => (c) => {
  if (isFinalRun(c)) change((c.result as { value: SimValue }).value);
  return c;
};
/** Why the order is refused when the node says the simulation did something else. */
const simulated = (change: (v: SimValue) => void, over: Partial<JupiterSwapperOptions> = {}): Promise<string> => refusal(make({ edit: finalRun(change), ...over }).swapper.quote(SOL, TERMS));

const base64 = (tx: VersionedTransaction): string => Buffer.from(tx.serialize()).toString('base64');
const recordedRuns = (): string[] => J.rpc.filter((c) => c.method === 'simulateTransaction').map((c) => (c.params as [string])[0]);
const tokenAt = (list: SimToken[], index: number): SimToken => list.find((t) => t.accountIndex === index)!;
const figures = <T extends { lamports: bigint; feeCeilingLamports: bigint }>(o: T) => ({ ...o, lamports: String(o.lamports), feeCeilingLamports: String(o.feeCeilingLamports) });

describe('a real order for 1 SOL', () => {
  it('passes every check, and comes back as the transaction that was simulated on mainnet, unsigned', async () => {
    const { swapper, net, web } = make();
    const offer = await swapper.quote(SOL, TERMS);
    const { tx, ...rest } = offer;
    expect(figures(rest)).toEqual(J.offer);
    expect(base64(tx)).toBe(recordedRuns()[1]);
    expect(tx.signatures).toHaveLength(1);
    expect(tx.signatures[0]!.every((b) => b === 0)).toBe(true);

    // Asked of Jupiter exactly as it was when this was recorded: the payout wallet's USDC account as the destination.
    expect(web.asked.map((a) => a.url)).toEqual([J.http[0]!.url]);
    expect(new URL(web.asked[0]!.url).searchParams.get('destinationTokenAccount')).toBe(DEST);
    expect(swapper.destinationAccount).toBe(DEST);
    expect(swapper.deliversTo).toBe('payout');
    expect(net.asked.map((a) => a.method).sort()).toEqual(['getLatestBlockhash', 'getMultipleAccounts', 'getRecentPrioritizationFees', 'simulateTransaction', 'simulateTransaction']);
    expect(net.count('sendTransaction')).toBe(0);
  });

  it('holds the order to the venue price: 1% under 61.294 dollars, rounded up', () => {
    expect(floorMicro(SOL, J.solPrice, 1)).toBe(FLOOR);
    expect(FLOOR).toBe(60_681_060);
    expect(J.offer.minimumMicro).toBeGreaterThanOrEqual(FLOOR);
    expect(J.offer.simulatedMicro).toBeGreaterThanOrEqual(FLOOR);
  });

  it('reports what the simulation showed', async () => {
    const { swapper } = make();
    expect(swapper.lastReport).toBeNull();
    await swapper.quote(SOL, TERMS);
    const r = swapper.lastReport!;
    expect({ ...r, lamports: String(r.lamports), spentLamports: String(r.spentLamports), feeCeilingLamports: String(r.feeCeilingLamports) }).toEqual(J.report);
    // The wallet is down by the SOL swapped and the fee, and by nothing else.
    expect(r.spentLamports).toBe(SOL + r.feeCeilingLamports);
  });

  it('is our own transaction: our blockhash, our compute limit and fee, nobody tipped', async () => {
    const { swapper, net } = make({
      body: (b) => {
        // A tip Jupiter might ask for is not an instruction that is ever read.
        b.tipInstruction = ix(SYSTEM, [[ME, 'sw'], [OTHER, 'w']], [...u32(2), ...u64(1_000_000n)]);
      },
    });
    const { tx } = await swapper.quote(SOL, TERMS);
    expect(base64(tx)).toBe(recordedRuns()[1]);

    const ours = (J.rpc.find((c) => c.method === 'getLatestBlockhash')!.result as { value: { blockhash: string } }).value.blockhash;
    expect(tx.message.recentBlockhash).toBe(ours);
    expect(J.http[0]!.body.blockhashWithMetadata.blockhash).not.toBe(ours);

    const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
    const called = tx.message.compiledInstructions.map((i) => ({ program: keys[i.programIdIndex]!, data: Buffer.from(i.data) }));
    expect(called.map((c) => c.program)).toEqual([BUDGET, BUDGET, ATA, SYSTEM, TOKEN, ATA, JUPITER_PROGRAM, TOKEN]);
    // The first run, with every unit a transaction may have, used 147,700: a quarter more, and 20,000.
    const measured = (J.rpc.find((c) => c.method === 'simulateTransaction')!.result as { value: SimValue }).value.unitsConsumed;
    expect([called[0]!.data[0], called[0]!.data.readUInt32LE(1)]).toEqual([2, Math.ceil(measured * 1.25) + 20_000]);
    expect([called[1]!.data[0], called[1]!.data.readBigUInt64LE(1)]).toEqual([3, 10_000n]);
    // Jupiter's own price for a compute unit is not ours.
    expect(Buffer.from(J.http[0]!.body.computeBudgetInstructions[0]!.data, 'base64').equals(called[1]!.data)).toBe(false);

    // The node was asked twice: once to measure, once for the transaction as it would be signed.
    const runs = net.asked.filter((a) => a.method === 'simulateTransaction');
    expect(runs.map((a) => a.params[0])).toEqual(recordedRuns());
    expect(runs.every((a) => (a.params[1] as { sigVerify: boolean }).sigVerify === false)).toBe(true);
  });

  it('as a probe gives the figures and no transaction, and may dip into the reserve', async () => {
    const left = BigInt((J.rpc.filter(isFinalRun)[0]!.result as { value: SimValue }).value.accounts[IX_WALLET]!.lamports);
    const { swapper } = make({ reserveLamports: left + 1n });
    const quote = await swapper.probe(SOL, TERMS);
    const { lastValidHeight: _never, ...want } = J.offer;
    expect(figures(quote)).toEqual(want);
    expect(Object.keys(quote)).not.toContain('tx');
    expect(Object.keys(quote)).not.toContain('lastValidHeight');
  });

  it('as an order to sign, never leaves the wallet under its reserve', async () => {
    const left = BigInt((J.rpc.filter(isFinalRun)[0]!.result as { value: SimValue }).value.accounts[IX_WALLET]!.lamports);
    expect(await refusal(make({ reserveLamports: left + 1n }).swapper.quote(SOL, TERMS))).toBe('the swap would leave the collector wallet with less SOL than its reserve');
    await expect(make({ reserveLamports: left }).swapper.quote(SOL, TERMS)).resolves.toBeDefined();
  });
});

describe('before Jupiter is asked anything', () => {
  /** Refused, and neither Jupiter nor the node heard of it. */
  async function unasked(lamports: bigint, terms: SwapTerms, over: Partial<JupiterSwapperOptions> = {}): Promise<string> {
    const m = make(over);
    const said = await refusal(m.swapper.quote(lamports, terms));
    expect(m.web.asked).toEqual([]);
    expect(m.net.asked).toEqual([]);
    return said;
  }

  it('no price, no swap', async () => {
    const unknown = "SOL's price at the venue is not known, so the swap cannot be held to it";
    for (const solPrice of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, null as unknown as number]) {
      expect(await unasked(SOL, { ...TERMS, solPrice })).toBe(unknown);
    }
  });

  it('no swap worth more than one swap may be', async () => {
    const cap = usdToLamports(2_000, J.solPrice)!;
    expect(await unasked(cap + 1n, TERMS)).toBe(`the swap is larger than one swap may be (${cap + 1n} lamports, over 2000 dollars at the venue's price)`);
    expect(await unasked(SOL, TERMS, { maxOrderUsd: 61 })).toMatch(/^the swap is larger than one swap may be/);
    // Exactly the limit is not over it: 61.294 dollars buys 1 SOL.
    await expect(make({ maxOrderUsd: J.solPrice }).swapper.quote(SOL, TERMS)).resolves.toBeDefined();
  });

  it('nothing, and no slippage that is not a whole number of basis points', async () => {
    expect(await unasked(0n, TERMS)).toBe('nothing to swap');
    expect(await unasked(-1n, TERMS)).toBe('nothing to swap');
    for (const slippageBps of [0, 10_001, 12.5, Number.NaN]) expect(await unasked(SOL, { ...TERMS, slippageBps })).toBe('bad slippage');
  });
});

describe("an answer of Jupiter's that is not the swap asked for", () => {
  const answered = (change: (b: Build) => void): Promise<string> => refusal(make({ body: change }).swapper.quote(SOL, TERMS));

  it('a refusal of its own is a refusal', async () => {
    const m = make({ answer: () => ({ status: 400, body: { error: 'Could not find any route' } }) });
    expect(await refusal(m.swapper.quote(SOL, TERMS))).toBe('Jupiter would not build the swap (HTTP 400: Could not find any route)');
    expect(m.net.asked).toEqual([]);
    expect(await refusal(make({ answer: () => ({ status: 404, body: 'not found' }) }).swapper.quote(SOL, TERMS))).toBe('Jupiter would not build the swap (HTTP 404: not found)');
    expect(await refusal(make({ answer: () => ({ status: 200, body: [] }) }).swapper.quote(SOL, TERMS))).toBe('Jupiter would not build the swap (HTTP 200)');
  });

  it('a Jupiter that is down, busy or out of reach is not a refusal: the same order is worth asking for again', async () => {
    const down = make({ answer: () => ({ status: 503, body: 'upstream' }) }).swapper.quote(SOL, TERMS);
    await expect(down).rejects.toThrow('Jupiter /swap/v2/build: HTTP 503');
    await expect(down).rejects.not.toBeInstanceOf(SwapRefusal);

    const busy = make({ answer: () => ({ status: 429, body: {} }) });
    await expect(busy.swapper.quote(SOL, TERMS)).rejects.toBeInstanceOf(JupiterBusy);
    // And while it is being left alone, it is not asked at all.
    await expect(busy.swapper.quote(SOL, TERMS)).rejects.toBeInstanceOf(JupiterBusy);
    expect(busy.web.asked).toHaveLength(1);

    const gone = make({
      answer: () => {
        throw new Error('getaddrinfo ENOTFOUND');
      },
    }).swapper.quote(SOL, TERMS);
    await expect(gone).rejects.toThrow('Jupiter /swap/v2/build: getaddrinfo ENOTFOUND');
    await expect(gone).rejects.not.toBeInstanceOf(SwapRefusal);
  });

  it('another amount, another token, or figures that are not figures', async () => {
    const other = "Jupiter's answer is not for the swap that was asked for";
    expect(await answered((b) => (b.inAmount = '999999999'))).toBe(other);
    expect(await answered((b) => (b.inputMint = USDC))).toBe(other);
    expect(await answered((b) => (b.outputMint = THIRD_MINT))).toBe(other);
    expect(await answered((b) => (b.outAmount = '61.3'))).toBe(other);
    expect(await answered((b) => (b.otherAmountThreshold = 60_997_359 as unknown as string))).toBe(other);
    expect(await answered((b) => (b.swapMode = 'ExactOut'))).toBe("Jupiter's answer is not a swap of an exact amount in");
  });

  it('an order that may deliver less than the floor when it runs, whatever it expects to deliver', async () => {
    expect(await answered((b) => (b.otherAmountThreshold = String(FLOOR - 1)))).toBe('Jupiter offers too little: its order may deliver as little as 60.681059 USDC where at least 60.68106 is needed');
    // Exactly the floor is enough.
    const atFloor = await make({ body: (b) => (b.otherAmountThreshold = String(FLOOR)) }).swapper.quote(SOL, TERMS);
    expect(atFloor.minimumMicro).toBe(FLOOR);
  });

  it('instructions a swap has no need of, or no swap at all', async () => {
    expect(await answered((b) => b.otherInstructions.push(ix(MEMO, [], [1])))).toBe("Jupiter's answer carries instructions a swap has no need of");
    expect(await answered((b) => delete (b as Partial<Build>).swapInstruction)).toBe("Jupiter's answer has no swap instruction");
    const unreadable = "Jupiter's answer holds an instruction that cannot be read";
    expect(await answered((b) => (b.swapInstruction.programId = 'not an address'))).toBe(unreadable);
    expect(await answered((b) => (b.setupInstructions[0] = { programId: ATA, data: '' } as RawIx))).toBe(unreadable);
    expect(await answered((b) => (b.swapInstruction.accounts[3] = { pubkey: WSOL } as RawIx['accounts'][number]))).toBe(unreadable);
  });

  it('lookup tables that are too many, not addresses, or not what the chain holds', async () => {
    const m = make({
      body: (b) => {
        for (const t of [MEMO, THIRD_MINT, OTHER, PAYOUT, DEST]) b.addressesByLookupTableAddress[t] = [];
      },
    });
    expect(await refusal(m.swapper.quote(SOL, TERMS))).toBe('the route goes through too many lookup tables');
    expect(m.net.asked).toEqual([]);
    expect(await answered((b) => (b.addressesByLookupTableAddress = { 'not an address': [] }))).toBe("Jupiter's answer names a lookup table that is not an address");

    const table = Object.keys(J.http[0]!.body.addressesByLookupTableAddress)[0]!;
    const tables = (change: (v: (AccountValue | null)[]) => void): NonNullable<ReplayOptions['edit']> => (c) => {
      if (c.method === 'getMultipleAccounts') change((c.result as { value: (AccountValue | null)[] }).value);
      return c;
    };
    const missing = `a lookup table of the route is not on the chain (${table})`;
    expect(await refusal(make({ edit: tables((v) => (v[0] = null)) }).swapper.quote(SOL, TERMS))).toBe(missing);
    expect(await refusal(make({ edit: tables((v) => (v[0]!.owner = TOKEN)) }).swapper.quote(SOL, TERMS))).toBe(missing);
  });

  it('reads what a table index stands for from the chain, not from Jupiter', async () => {
    // Jupiter's own list of what the tables hold is replaced with nonsense: the transaction is the same one.
    const { tx } = await make({
      body: (b) => {
        for (const t of Object.keys(b.addressesByLookupTableAddress)) b.addressesByLookupTableAddress[t] = [OTHER, OTHER, OTHER];
      },
    }).swapper.quote(SOL, TERMS);
    expect(base64(tx)).toBe(recordedRuns()[1]);
  });
});

describe('checks 1 to 3: a transaction that is not a plain swap, by its own bytes', () => {
  it('the recorded order is one', async () => {
    const { tx } = await make().swapper.quote(SOL, TERMS);
    expect(tx.message.header.numRequiredSignatures).toBe(1);
    expect(tx.message.staticAccountKeys[0]!.toBase58()).toBe(ME);
  });

  it('1. a fee payer that is not the collector wallet', () => {
    // Put together here from Jupiter's own recorded instructions, with a stranger paying.
    const b = J.http[0]!.body;
    const instructions = [...b.setupInstructions, b.swapInstruction, b.cleanupInstruction!].map(
      (r) => new TransactionInstruction({ programId: new PublicKey(r.programId), keys: r.accounts.map((a) => ({ ...a, pubkey: new PublicKey(a.pubkey) })), data: Buffer.from(r.data, 'base64') }),
    );
    const parties = { collector: ME, wsol: MY_WSOL, usdc: MY_USDC, usdcMint: USDC, lamports: SOL };
    const compiled = (payer: string) => {
      const message = new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message([]);
      return checkSwapMessage(message, accountsOf(message, [])!, parties);
    };
    expect(compiled(ME)).toBeNull();
    expect(compiled(OTHER)).toBe('the fee payer is not the collector wallet');
    // And the same instructions for another amount than the one being swapped are not this swap.
    const message = new TransactionMessage({ payerKey: new PublicKey(ME), recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message([]);
    expect(checkSwapMessage(message, accountsOf(message, [])!, { ...parties, lamports: SOL - 1n })).toBe('a transfer of SOL that is not the amount being swapped');
  });

  it('1. a second signature asked for', async () => {
    expect(await shape((b) => (b.swapInstruction.accounts.find((a) => a.pubkey === MY_WSOL)!.isSigner = true))).toBe("the transaction asks for 2 signatures: only the collector wallet's is expected");
    expect(await shape((b) => b.setupInstructions.push(ix(SYSTEM, [[ME, 'sw'], [MY_WSOL, 'w'], [OTHER, 's']], [...u32(2), ...u64(SOL)])))).toMatch(/^the transaction asks for 2 signatures/);
  });

  it('2. a top-level instruction of a program that is not on the list', async () => {
    expect(await shape((b) => b.setupInstructions.push(ix(MEMO, [], Buffer.from('hello'))))).toBe(`a top-level instruction of a program that is not allowed (${MEMO})`);
    // The newer token program is not on it either: SOL and USDC are both of the old one.
    expect(await shape((b) => b.setupInstructions.push(ix(TOKEN_2022_PROGRAM_ID.toBase58(), [[MY_WSOL, 'w']], [17])))).toBe(`a top-level instruction of a program that is not allowed (${TOKEN_2022_PROGRAM_ID.toBase58()})`);
    expect(await shape((b) => (b.cleanupInstruction = ix('Stake11111111111111111111111111111111111111', [[ME, 'sw']], [0])))).toMatch(/^a top-level instruction of a program that is not allowed/);
  });

  it("2. Jupiter's program twice, or not at all", async () => {
    expect(await shape((b) => b.setupInstructions.push(clone(b.swapInstruction)))).toBe("more than one instruction of Jupiter's program");
    expect(await shape((b) => (b.swapInstruction = clone(b.setupInstructions[SETUP_SYNC]!)))).toBe("no instruction of Jupiter's program");
  });

  it('2. a Compute Budget instruction that is not the limit or the price', async () => {
    expect(await shape((b) => b.setupInstructions.push(ix(BUDGET, [], [1, ...u32(256_000)])))).toBe('a Compute Budget instruction other than the unit limit and the unit price');
  });

  it('3. an Approve: another key allowed to spend', async () => {
    expect(await shape((b) => b.setupInstructions.push(ix(TOKEN, [[MY_WSOL, 'w'], [OTHER], [ME, 's']], [4, ...u64(SOL)])))).toBe('a token instruction a swap has no need of (Approve)');
    expect(await shape((b) => b.setupInstructions.push(ix(TOKEN, [[MY_USDC, 'w'], [USDC], [OTHER], [ME, 's']], [13, ...u64(1n), 6])))).toBe('a token instruction a swap has no need of (ApproveChecked)');
  });

  it('3. a SetAuthority: an account handed to another owner', async () => {
    expect(await shape((b) => b.setupInstructions.push(ix(TOKEN, [[MY_USDC, 'w'], [ME, 's']], [6, 2, 1, ...key(OTHER)])))).toBe('a token instruction a swap has no need of (SetAuthority)');
  });

  it('3. a stray Transfer', async () => {
    expect(await shape((b) => b.setupInstructions.push(ix(TOKEN, [[MY_USDC, 'w'], [DEST, 'w'], [ME, 's']], [3, ...u64(100n)])))).toBe('a token instruction a swap has no need of (Transfer)');
    expect(await shape((b) => b.setupInstructions.push(ix(TOKEN, [[MY_USDC, 'w'], [USDC], [DEST, 'w'], [ME, 's']], [12, ...u64(100n), 6])))).toBe('a token instruction a swap has no need of (TransferChecked)');
    // Anything not named is refused by its number: a Burn.
    expect(await shape((b) => b.setupInstructions.push(ix(TOKEN, [[MY_USDC, 'w'], [USDC, 'w'], [ME, 's']], [8, ...u64(100n)])))).toBe('a token instruction a swap has no need of (number 8)');
  });

  it('3. a CloseAccount of another account, or one that pays somebody else', async () => {
    expect(await shape((b) => b.setupInstructions.push(ix(TOKEN, [[MY_USDC, 'w'], [ME, 'w'], [ME, 's']], [9])))).toBe('a CloseAccount of an account other than the wrapped-SOL account');
    expect(await shape((b) => (b.cleanupInstruction!.accounts[1]!.pubkey = OTHER))).toBe('a CloseAccount that does not pay back into the collector wallet');
    // Closed on another key's say: an account of the wallet's that somebody else controls is not its own.
    expect(await shape((b) => (b.cleanupInstruction!.accounts[2] = { pubkey: OTHER, isSigner: false, isWritable: false }))).toBe('a CloseAccount that does not pay back into the collector wallet');
  });

  it('3. a SyncNative on another account', async () => {
    expect(await shape((b) => (b.setupInstructions[SETUP_SYNC]!.accounts[0]!.pubkey = MY_USDC))).toBe('a token instruction on an account that is not the wrapped-SOL account');
  });

  it('3. SOL moved anywhere but into the wrapped-SOL account, in any amount but the one being swapped', async () => {
    expect(await shape((b) => (b.setupInstructions[SETUP_FUND]!.accounts[1]!.pubkey = OTHER))).toBe("a transfer of SOL to an account that is not the collector wallet's own wrapped-SOL account");
    expect(await shape((b) => (b.setupInstructions[SETUP_FUND]!.data = Buffer.from([...u32(2), ...u64(SOL + 1n)]).toString('base64')))).toBe('a transfer of SOL that is not the amount being swapped');
    expect(await shape((b) => b.setupInstructions.push(clone(b.setupInstructions[SETUP_FUND]!)))).toBe('more than one transfer of SOL');
    expect(await shape((b) => b.setupInstructions.push(ix(SYSTEM, [[ME, 'sw'], [DEST, 'w']], [...u32(2), ...u64(5_000n)])))).toBe("a transfer of SOL to an account that is not the collector wallet's own wrapped-SOL account");
  });

  it('3. a System instruction that is not a transfer', async () => {
    expect(await shape((b) => b.setupInstructions.push(ix(SYSTEM, [[ME, 'sw']], [...u32(1), ...key(JUPITER_PROGRAM)])))).toBe('a System instruction would hand an account to another program (Assign)');
    expect(await shape((b) => b.setupInstructions.push(ix(SYSTEM, [[ME, 'sw'], [MY_WSOL, 'w']], [...u32(0), ...u64(SOL), ...u64(165n), ...key(TOKEN)])))).toBe('a System instruction other than a plain transfer');
    // TransferWithSeed (11) moves SOL too, and is not the plain transfer.
    expect(await shape((b) => b.setupInstructions.push(ix(SYSTEM, [[ME, 'sw'], [ME, 's'], [MY_WSOL, 'w']], [...u32(11), ...u64(SOL)])))).toBe('a System instruction other than a plain transfer');
  });

  it('3. a token account opened for a third token, at another address, or for somebody else', async () => {
    const needless = 'a token account opened that a swap of SOL for USDC has no need of';
    const open = (b: Build) => b.setupInstructions[SETUP_OPEN_USDC]!.accounts;
    expect(
      await shape((b) => {
        open(b)[1]!.pubkey = OTHER;
        open(b)[3]!.pubkey = THIRD_MINT;
      }),
    ).toBe(needless);
    expect(await shape((b) => (open(b)[3]!.pubkey = THIRD_MINT))).toBe(needless);
    expect(await shape((b) => (open(b)[1]!.pubkey = DEST))).toBe(needless);
    const forOther = 'a token account opened for somebody other than the collector wallet';
    expect(await shape((b) => (open(b)[2]!.pubkey = PAYOUT))).toBe(forOther);
    expect(await shape((b) => (b.setupInstructions[SETUP_OPEN_WSOL]!.accounts[5]!.pubkey = TOKEN_2022_PROGRAM_ID.toBase58()))).toBe(forOther);
    // RecoverNested (2) moves tokens out of an account.
    expect(await shape((b) => (b.setupInstructions[SETUP_OPEN_USDC]!.data = Buffer.from([2]).toString('base64')))).toBe('an Associated Token instruction other than opening an account');
  });
});

describe('check 4: what the simulation shows', () => {
  it('a simulation that fails, in either run', async () => {
    const fail = (v: SimValue): void => {
      v.err = { InstructionError: [6, { Custom: 6001 }] };
      v.logs.push('Program log: AnchorError occurred. Error Code: SlippageToleranceExceeded. Error Number: 6001.');
    };
    const said = 'the simulation failed: {"InstructionError":[6,{"Custom":6001}]} (Program log: AnchorError occurred. Error Code: SlippageToleranceExceeded. Error Number: 6001.)';
    expect(await simulated(fail)).toBe(said);
    const first = make({
      edit: (c) => {
        if (c.method === 'simulateTransaction' && !isFinalRun(c)) fail((c.result as { value: SimValue }).value);
        return c;
      },
    });
    expect(await refusal(first.swapper.quote(SOL, TERMS))).toBe(said);
    expect(first.net.count('simulateTransaction')).toBe(1);
  });

  it('a node that would not simulate says nothing about the order: not a refusal', async () => {
    const p = make({ edit: (c) => (c.method === 'simulateTransaction' ? { method: c.method, params: c.params, error: { code: -32002, message: 'node is behind' } } : c) }).swapper.quote(SOL, TERMS);
    await expect(p).rejects.toThrow(/^the swap could not be simulated: /);
    await expect(p).rejects.not.toBeInstanceOf(SwapRefusal);
  });

  it('a node that does not say what each account held before and after', async () => {
    const unproven = 'the node did not report balances before and after, so the swap cannot be proven';
    expect(await simulated((v) => delete v.postBalances)).toBe(unproven);
    expect(await simulated((v) => v.preBalances!.pop())).toBe(unproven);
    expect(await simulated((v) => delete (v as Partial<SimValue>).preTokenBalances)).toBe(unproven);
  });

  it('SOL down by more than the swap and its fees', async () => {
    const fees = BigInt(J.offer.feeCeilingLamports);
    expect(await simulated((v) => (v.postBalances![IX_WALLET]! -= 1))).toBe(`the simulation took ${SOL + fees + 1n} lamports from the collector wallet, more than the ${SOL} being swapped and ${fees} of fees`);
    expect(await simulated((v) => (v.postBalances![IX_WALLET] = 0))).toMatch(/^the simulation took 5077558814 lamports from the collector wallet/);
  });

  it('USDC up by less than the floor', async () => {
    expect(await simulated((v) => (tokenAt(v.postTokenBalances, IX_DEST).uiTokenAmount.amount = String(FLOOR - 1)))).toBe('the simulation delivered 60.681059 USDC where at least 60.68106 is needed');
    expect(await simulated((v) => (tokenAt(v.postTokenBalances, IX_DEST).uiTokenAmount.amount = '0'))).toBe('the simulation delivered 0 USDC where at least 60.68106 is needed');
    // Exactly the floor is enough, and what is reported is what the simulation delivered, not what Jupiter expected.
    const atFloor = await make({ edit: finalRun((v) => (tokenAt(v.postTokenBalances, IX_DEST).uiTokenAmount.amount = String(FLOOR))) }).swapper.quote(SOL, TERMS);
    expect(atFloor.simulatedMicro).toBe(FLOOR);
    expect(atFloor.expectedMicro).toBe(J.offer.expectedMicro);
  });

  it("USDC that does not arrive in the payout wallet's own account", async () => {
    const elsewhere = "the simulation did not pay into the payout wallet's USDC account";
    expect(await simulated((v) => (v.postTokenBalances = v.postTokenBalances.filter((t) => t.accountIndex !== IX_DEST)))).toBe(elsewhere);
    expect(await simulated((v) => (v.preTokenBalances = v.preTokenBalances.filter((t) => t.accountIndex !== IX_DEST)))).toBe(elsewhere);
    // An account that ends up somebody else's, or holds another token, is not the payout wallet's USDC.
    expect(await simulated((v) => (tokenAt(v.postTokenBalances, IX_DEST).owner = OTHER))).toBe(elsewhere);
    expect(await simulated((v) => (tokenAt(v.postTokenBalances, IX_DEST).mint = THIRD_MINT))).toBe(elsewhere);
  });

  it("another token account of the wallet changed: USDC taken from it, or left in it", async () => {
    expect(await simulated((v) => (tokenAt(v.postTokenBalances, IX_MY_USDC).uiTokenAmount.amount = '99'))).toBe(`the transaction changes a token account of the collector wallet by -1, outside what it may (${MY_USDC})`);
    expect(await simulated((v) => (tokenAt(v.postTokenBalances, IX_MY_USDC).uiTokenAmount.amount = '105'))).toBe(`the transaction changes a token account of the collector wallet by 5, outside what it may (${MY_USDC})`);
    expect(await simulated((v) => (tokenAt(v.postTokenBalances, IX_MY_USDC).owner = OTHER))).toBe(`the transaction takes a token account away from the collector wallet (${MY_USDC})`);
  });

  it('a token account opened for the wallet that the swap has no reason to open', async () => {
    const said = await simulated((v) => v.postTokenBalances.push({ ...tokenAt(v.postTokenBalances, IX_MY_USDC), accountIndex: 4, mint: THIRD_MINT }));
    expect(said).toBe('the transaction opens a token account for the collector wallet that it has no reason to');
  });

  it("another key let in to the wallet's USDC account without a token moving", async () => {
    const mine = (v: SimValue, bytes: (a: AccountValue) => AccountValue): void => {
      v.accounts[IX_MY_USDC] = bytes(v.accounts[IX_MY_USDC]!);
    };
    const some = (address: string): Buffer => Buffer.concat([u32(1), key(address)]);
    expect(await simulated((v) => mine(v, (a) => put(a, 72, some(OTHER))))).toBe(`the transaction lets another key spend from a token account of the collector wallet (${MY_USDC})`);
    expect(await simulated((v) => mine(v, (a) => put(a, 129, some(OTHER))))).toBe(`the transaction lets another key close a token account of the collector wallet (${MY_USDC})`);
    expect(await simulated((v) => mine(v, (a) => put(a, 32, key(OTHER))))).toBe(`the transaction gives away a token account of the collector wallet (${MY_USDC})`);
  });

  it('the wallet itself handed to a program, or not shown', async () => {
    expect(await simulated((v) => (v.accounts[IX_WALLET]!.owner = JUPITER_PROGRAM))).toBe('the transaction would hand the collector wallet itself to a program');
    // A wallet the node does not show is a wallet with nothing in it, as far as the reserve goes.
    expect(await simulated((v) => (v.accounts[IX_WALLET] = null))).toBe('the swap would leave the collector wallet with less SOL than its reserve');
    expect(await refusal(make({ edit: finalRun((v) => (v.accounts[IX_WALLET] = null)) }).swapper.probe(SOL, TERMS))).toBe('the simulation did not show the collector wallet afterwards');
  });

  it("SOL moved through the wallet's USDC account that is not its rent", async () => {
    expect(await simulated((v) => (v.postBalances![IX_MY_USDC]! += 6_000_000))).toBe("the swap moves 6000000 lamports through the collector wallet's USDC account, which is not rent");
    expect(await simulated((v) => (v.postBalances![IX_MY_USDC]! -= 1))).toBe("the swap moves -1 lamports through the collector wallet's USDC account, which is not rent");
  });

  it("the rent of the wallet's own USDC account, the first time, is a cost the order may have", async () => {
    // As it is for a wallet that has never held USDC: Jupiter's instructions open the account and its rent stays there.
    const first = finalRun((v) => {
      v.preBalances![IX_MY_USDC] = 0;
      v.postBalances![IX_MY_USDC] = 1_488_440;
      v.postBalances![IX_WALLET]! -= 1_488_440;
      v.preTokenBalances = v.preTokenBalances.filter((t) => t.accountIndex !== IX_MY_USDC);
      tokenAt(v.postTokenBalances, IX_MY_USDC).uiTokenAmount.amount = '0';
    });
    const offer = await make({ edit: first }).swapper.quote(SOL, TERMS);
    expect(offer.feeCeilingLamports).toBe(BigInt(J.offer.feeCeilingLamports) + 1_488_440n);
  });
});

describe('before any order, and after one has landed', () => {
  const dest = (change: (a: AccountValue) => AccountValue | null): NonNullable<ReplayOptions['edit']> => (c, q) => {
    if (c.method === 'getAccountInfo' && q.params[0] === DEST) {
      const r = c.result as { value: AccountValue | null };
      r.value = change(r.value!);
    }
    return c;
  };

  it("finds the payout wallet's USDC account, which a stranger's real wallet has", async () => {
    const { swapper, net } = make();
    expect(await swapper.problem()).toBeNull();
    expect(net.asked.map((a) => [a.method, a.params[0]])).toEqual([['getAccountInfo', DEST]]);
  });

  it('will not open one for it: no account, no swap', async () => {
    const none = `the payout wallet has no USDC account yet (${DEST}): send it any amount of USDC once, and the collector will pay into that account`;
    expect(await make({ edit: dest(() => null) }).swapper.problem()).toBe(none);
    expect(await make({ edit: dest((a) => ({ ...a, owner: SYSTEM })) }).swapper.problem()).toBe(none);
    expect(await make({ edit: dest((a) => ({ ...a, owner: TOKEN_2022_PROGRAM_ID.toBase58() })) }).swapper.problem()).toBe(none);
  });

  it('will not pay into an account at that address that is not the payout wallet’s USDC', async () => {
    const notItsOwn = "the payout wallet's USDC account is not its own";
    expect(await make({ edit: dest((a) => put(a, 32, key(OTHER))) }).swapper.problem()).toBe(notItsOwn);
    expect(await make({ edit: dest((a) => put(a, 0, key(THIRD_MINT))) }).swapper.problem()).toBe(notItsOwn);
  });

  it('will not swap from the payout wallet into itself', async () => {
    const { swapper, net } = make({ payout: ME });
    expect(await swapper.problem()).toBe('the collector wallet and the payout wallet are the same address');
    expect(net.asked).toEqual([]);
  });

  it('counts the fees of a swap at their cap as its overhead', async () => {
    const { swapper, net } = make();
    // 5,000 for the signature, and 1,400,000 units at the cap of one lamport each.
    expect(await swapper.overheadLamports()).toBe(1_405_000n);
    expect(await swapper.overheadLamports()).toBe(BigInt(J.overhead));
    // The wallet's own USDC account is there, and is not looked for twice.
    expect(net.asked.map((a) => [a.method, a.params[0]])).toEqual([['getAccountInfo', MY_USDC]]);
    expect(await make({ priorityFeeCap: 10_000 }).swapper.overheadLamports()).toBe(19_000n);
  });

  it("adds the rent of the wallet's own USDC account while it has none", async () => {
    const rent: Recorded = { method: 'getMinimumBalanceForRentExemption', params: [], result: 1_488_440 };
    const { swapper, net } = make({
      calls: [...J.rpc, rent],
      loose: ['getMinimumBalanceForRentExemption'],
      edit: (c, q) => {
        if (c.method === 'getAccountInfo' && q.params[0] === MY_USDC) (c.result as { value: unknown }).value = null;
        return c;
      },
    });
    expect(await swapper.overheadLamports()).toBe(1_405_000n + 1_488_440n);
    expect(await swapper.overheadLamports()).toBe(1_405_000n + 1_488_440n);
    expect(net.count('getMinimumBalanceForRentExemption')).toBe(1);
    expect(net.asked.find((a) => a.method === 'getMinimumBalanceForRentExemption')!.params[0]).toBe(165);
  });

  /** A swapper for the two wallets of the landed transfer, which is read the way a landed swap is. */
  const landed = (opts: MakeOpts = {}) => make({ calls: J.landed.rpc, collector: J.landed.payer, payout: J.landed.receiver, ...opts });

  it("reads what arrived from the destination account's own change in the finalized transaction", async () => {
    const { swapper, net } = landed();
    expect(await swapper.delivered(J.landed.sig)).toEqual({ ok: true, micro: J.landed.result.micro, spentLamports: BigInt(J.landed.result.spentLamports) });
    expect(J.landed.result).toEqual({ ok: true, micro: 100, spentLamports: '5050' });
    expect(net.asked).toHaveLength(1);
    expect(net.asked[0]!.params[1]).toMatchObject({ commitment: 'finalized' });
  });

  it('counts nothing as arrived for a swap that failed on chain, and still what it cost', async () => {
    const failed: NonNullable<ReplayOptions['edit']> = (c) => {
      (c.result as { meta: { err: unknown } }).meta.err = { InstructionError: [6, { Custom: 6001 }] };
      return c;
    };
    expect(await landed({ edit: failed }).swapper.delivered(J.landed.sig)).toEqual({ ok: false, micro: 0, spentLamports: 5_050n });
  });

  it('counts nothing for a transaction that paid another account', async () => {
    // The same transaction, asked about by a swapper whose payout wallet is a third party.
    expect(await landed({ payout: PAYOUT }).swapper.delivered(J.landed.sig)).toEqual({ ok: true, micro: 0, spentLamports: 5_050n });
  });

  it('does not know while the transaction is not final', async () => {
    expect(await landed({ edit: (c) => ({ ...c, result: null }) }).swapper.delivered(J.landed.sig)).toBeNull();
  });

  it("refuses to count another wallet's transaction", async () => {
    await expect(landed({ collector: PAYOUT }).swapper.delivered(J.landed.sig)).rejects.toThrow(`transaction ${J.landed.sig} was not paid for by the collector wallet`);
  });

  it('lets a node that cannot be reached be an ordinary error, to be tried again', async () => {
    const out = recordingLogger();
    const clock = new FakeClock();
    const web = http(() => ({ status: J.http[0]!.status, body: J.http[0]!.body }));
    const swapper = new JupiterSwapper({
      conn: makeConnection(RPC, { timeoutMs: 1_000, fetch: deadRpc }),
      api: new JupiterApi({ fetch: web.fetch, clock, log: out.log, sleep: async (ms) => void clock.advance(ms) }),
      collector: ME,
      payout: PAYOUT,
      usdcMint: USDC,
      maxSlippagePct: 1,
      maxOrderUsd: 2_000,
      priorityFeeCap: 1_000_000,
      reserveLamports: RESERVE,
      log: out.log,
    });
    await expect(swapper.problem()).rejects.not.toBeInstanceOf(SwapRefusal);
    await expect(swapper.quote(SOL, TERMS)).rejects.not.toBeInstanceOf(SwapRefusal);
    await expect(swapper.delivered(J.landed.sig)).rejects.not.toBeInstanceOf(SwapRefusal);
  });
});

describe("the one gate every request to Jupiter goes through", () => {
  const KEY = 'jup-rate-limit-key-for-this-test';

  function gate(answer: (n: number) => Reply | Error, opts: { key?: string; baseUrl?: string } = {}) {
    const clock = new FakeClock();
    const out = recordingLogger();
    const calls: { url: string; headers: Record<string, string>; at: number }[] = [];
    const slept: number[] = [];
    let inFlight = 0;
    let most = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, headers: init?.headers ?? {}, at: clock.now() });
      most = Math.max(most, ++inFlight);
      // Answer on a later turn, so that requests made together would overlap if nothing held them apart.
      await new Promise((r) => setImmediate(r));
      inFlight--;
      const r = answer(calls.length);
      if (r instanceof Error) throw r;
      const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      return { status: r.status ?? 200, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null }, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
    };
    const api = new JupiterApi({
      fetch: fetchImpl,
      clock,
      log: out.log,
      apiKey: opts.key ?? null,
      ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
      sleep: async (ms) => {
        slept.push(ms);
        clock.advance(ms);
      },
    });
    return { api, clock, calls, slept, lines: out.lines, most: () => most };
  }
  const ok = (): Reply => ({ body: { fine: true } });
  const busy = (headers: Record<string, string> = {}): Reply => ({ status: 429, body: { error: 'Too many requests' }, headers });
  /** The seconds until the next request may be made, after a refused one. */
  const waitOf = async (p: Promise<unknown>, clock: FakeClock): Promise<number> => {
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(JupiterBusy);
    return ((e as JupiterBusy).until - clock.now()) / 1000;
  };

  it('asks with the path, the query and nothing else', async () => {
    const { api, calls } = gate(ok, { baseUrl: 'https://jupiter.invalid/' });
    expect(await api.get('/tokens/v2/search', { query: THIRD_MINT })).toEqual({ status: 200, body: { fine: true } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://jupiter.invalid/tokens/v2/search?query=${THIRD_MINT}`);
    expect(calls[0]!.headers).toEqual({ accept: 'application/json' });
    expect(api.hasKey).toBe(false);
  });

  it('goes to api.jup.ag unless told otherwise', async () => {
    const { api, calls } = gate(ok);
    await api.get('/swap/v2/build', { amount: '1' });
    expect(calls[0]!.url).toBe('https://api.jup.ag/swap/v2/build?amount=1');
  });

  it('without a key, keeps requests a little over two seconds apart', async () => {
    const { api, calls, slept } = gate(ok);
    await api.get('/a', {});
    await api.get('/a', {});
    await api.get('/a', {});
    expect(slept).toEqual([2_100, 2_100]);
    expect(calls.map((c) => c.at - calls[0]!.at)).toEqual([0, 2_100, 4_200]);
  });

  it('with a key, a little over one second', async () => {
    const { api, slept } = gate(ok, { key: KEY });
    await api.get('/a', {});
    await api.get('/a', {});
    expect(slept).toEqual([1_100]);
    expect(api.hasKey).toBe(true);
  });

  it('waits only for what is left of the gap', async () => {
    const { api, clock, slept } = gate(ok);
    await api.get('/a', {});
    clock.advance(1_500);
    await api.get('/a', {});
    clock.advance(60_000);
    await api.get('/a', {});
    expect(slept).toEqual([600]);
  });

  it('makes one request at a time, in the order asked, whoever asks', async () => {
    const { api, calls, most } = gate(ok);
    await Promise.all([api.get('/first', {}), api.get('/second', {}), api.get('/third', {})]);
    expect(most()).toBe(1);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/first', '/second', '/third']);
    expect(calls.map((c) => c.at - calls[0]!.at)).toEqual([0, 2_100, 4_200]);
  });

  it('carries on after a request that failed', async () => {
    const { api, calls } = gate((n) => (n === 1 ? new Error('socket hang up') : ok()));
    const [first, second] = await Promise.allSettled([api.get('/a', {}), api.get('/b', {})]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
    expect(calls).toHaveLength(2);
  });

  it('hands back whatever Jupiter said, with its status, for the caller to judge', async () => {
    const { api } = gate((n) => (n === 1 ? { status: 400, body: { error: 'bad amount' } } : n === 2 ? { status: 502, body: '<html>Bad gateway</html>' } : { body: 'x'.repeat(1_000) }));
    expect(await api.get('/a', {})).toEqual({ status: 400, body: { error: 'bad amount' } });
    expect(await api.get('/a', {})).toEqual({ status: 502, body: '<html>Bad gateway</html>' });
    // Text that is not JSON is cut short: it is for an error message, not for use.
    expect(((await api.get('/a', {})).body as string).length).toBe(300);
  });

  it('on a 429 leaves Jupiter alone for five seconds, and asks nothing meanwhile', async () => {
    const { api, clock, calls, lines } = gate((n) => (n === 1 ? busy() : ok()));
    const first = api.get('/swap/v2/build', { taker: ME });
    await expect(first).rejects.toThrow('Jupiter asked for fewer requests; the next one is in 5 s');
    expect(await waitOf(first, clock)).toBe(5);

    clock.advance(4_999);
    await expect(api.get('/swap/v2/build', { taker: ME })).rejects.toThrow('Jupiter asked for fewer requests; the next one is in 1 s');
    expect(calls).toHaveLength(1);
    clock.advance(1);
    expect((await api.get('/swap/v2/build', { taker: ME })).status).toBe(200);
    expect(calls).toHaveLength(2);

    // Said once, as a warning, with the path and never the query.
    expect(lines).toEqual([{ level: 'warn', msg: 'Jupiter answered 429: leaving it alone for a while', data: { path: '/swap/v2/build', seconds: 5 } }]);
  });

  it('waits twice as long each time it happens again, up to five minutes, and starts over after an answer', async () => {
    let refusing = true;
    const { api, clock } = gate(() => (refusing ? busy() : ok()));
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const wait = await waitOf(api.get('/a', {}), clock);
      waits.push(wait);
      clock.advance(wait * 1000);
    }
    expect(waits).toEqual([5, 10, 20, 40, 80, 160, 300, 300, 300]);

    refusing = false;
    expect((await api.get('/a', {})).status).toBe(200);
    refusing = true;
    clock.advance(10_000);
    expect(await waitOf(api.get('/a', {}), clock)).toBe(5);
  });

  it("believes Jupiter's own word on when to come back, when that is a sane time ahead", async () => {
    const at = (clock: FakeClock, seconds: number): Record<string, string> => ({ 'X-RateLimit-Reset': String(Math.floor(clock.now() / 1000) + seconds) });
    const one = (headers: (clock: FakeClock) => Record<string, string>): Promise<number> => {
      const g = gate(() => busy(headers(g.clock)));
      return waitOf(g.api.get('/a', {}), g.clock);
    };
    expect(await one((c) => at(c, 30))).toBe(30);
    // Sooner than our own wait: ours stands.
    expect(await one((c) => at(c, 2))).toBe(5);
    // In the past, further off than five minutes, or not a time at all: ours stands.
    expect(await one((c) => at(c, -60))).toBe(5);
    expect(await one((c) => at(c, 3_600))).toBe(5);
    expect(await one(() => ({ 'x-ratelimit-reset': 'soon' }))).toBe(5);
    expect(await one(() => ({}))).toBe(5);
  });

  it('sends the key in its header and nowhere else, and never writes it down', async () => {
    const { api, clock, calls, lines } = gate((n) => (n === 1 ? busy() : n === 2 ? new Error('socket hang up') : ok()), { key: `  ${KEY}  ` });
    const errors: string[] = [];
    await api.get('/swap/v2/build', { taker: ME }).catch((e: Error) => errors.push(e.message));
    clock.advance(5_000);
    await api.get('/swap/v2/build', { taker: ME }).catch((e: Error) => errors.push(e.message));
    await api.get('/swap/v2/build', { taker: ME });

    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.headers['x-api-key']).toBe(KEY);
      expect(c.url).not.toContain(KEY);
    }
    // A request that could not be made names the path, and not what was asked for whom.
    expect(errors).toEqual(['Jupiter asked for fewer requests; the next one is in 5 s', 'Jupiter /swap/v2/build: socket hang up']);
    expect(JSON.stringify([errors, lines])).not.toContain(KEY);
    expect(JSON.stringify([errors, lines])).not.toContain(ME);
  });

  it('treats an empty key as no key', async () => {
    const { api, calls, slept } = gate(ok, { key: '   ' });
    await api.get('/a', {});
    await api.get('/a', {});
    expect(api.hasKey).toBe(false);
    expect(calls[0]!.headers).toEqual({ accept: 'application/json' });
    expect(slept).toEqual([2_100]);
  });
});
