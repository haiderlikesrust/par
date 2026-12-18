import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../src/adapters/fake/clock';
import { SolanaHolders } from '../src/adapters/live/holders';
import { SolanaSettlement, WrongClusterError } from '../src/adapters/live/settlement';
import { SOLANA, makeConnection, type RpcFetch, type SolanaNetwork } from '../src/adapters/live/solana';
import { TimeoutError } from '../src/adapters/live/transport';
import { orderlyAccountId } from '../src/core/accountid';
import { silentLogger } from '../src/log';
import type { TxOutcome } from '../src/ports';
import { clone, deadRpc, fixture, recordingLogger, replay, type Recorded, type ReplayOptions } from './helpers-live';

/**
 * The Solana adapters against answers real RPC nodes gave (test/fixtures), and
 * against answers spelled out here where a case cannot be recorded (a
 * transaction that expires, a node that is down). Nothing reaches a network.
 */

interface SigRow {
  signature: string;
  slot: number;
  blockTime: number | null;
  err: unknown;
  memo: null;
  confirmationStatus: string;
}
interface ParsedTx {
  slot: number;
  blockTime: number;
  meta: { err: unknown; logMessages: string[]; preTokenBalances: TokenRow[]; postTokenBalances: TokenRow[] };
  transaction: { message: { accountKeys: { pubkey: string }[] } };
}
interface TokenRow {
  accountIndex: number;
  mint: string;
  owner: string;
  uiTokenAmount: { amount: string };
}

const DEV = fixture<{ owner: string; calls: Recorded[] }>('solana-settlement-devnet.json');
const MAIN = fixture<{ owner: string; broker: string; since: number; failedRow: SigRow; calls: Recorded[] }>('solana-settlement-mainnet.json');
const HOLD = fixture<{ mint: string; calls: Recorded[] }>('solana-holders-devnet.json');

const RPC = 'https://rpc.invalid';
const RPC2 = 'https://rpc2.invalid';
const NOBODY = '13XksWxYNYQAAUgeZd1xgrjaqxFBJAdhi9GTTVomf9Gi';

/** The recorded signatures of the mainnet wallet: a transfer in, a swap out, and a withdrawal from Orderly. */
const TRANSFER_IN = '52XRwVjr3BntpsiFeBx8HQBNBo7s49MzFZzzKDdNzRv6GY4Q63jGC8UmF13DhrQuUxBBwnFQDYXEMUd2ifxpRNm5';
const SWAP_OUT = 'nXxGjLvS5wmEbnLzyapo7TMTXqUrC5QBT4Vx28ave4uPNuCagXejt3KxdgJpT481kLzmdNDbwitP9w3oZXfuYLe';
const WITHDRAWAL = 'zE1vCvnRe66ADL7mX9TaabSrZd6XKJsuEnUuy74WFeyi6xJp7AfGv82TcTVXY7TRfEHdYqcXZH6Bui6iaVAX9Bj';
const OLDER = '4gHqdB7dnSNkwFFEGfcUuDkgc7XfTsZZVH5b1QVGoa7UeDMR3TL7FH36UqZuurS8e38WrMHBWxgb5hda54qe5aWY';
const MAIN_DEPOSIT = '5UvgDoTL3VzbqJifD2DQiGJvuuFGPmhCu5CnZi6gHAydERFdANCnZSRf6CjGE1KGmYWKshEdQJUS4rGau2AhLdai';
const DEV_DEPOSIT = '4XEL8puQRVE9Y5DjVUmb7GzYdydc6yjpa9vHxApNQ2oEeeKBrQBzGB3oGEwm7NcftxubqteyKGSSh8jRtWmGKzJo';
const DEV_WITHDRAWAL = '4HWreS8G8KBGUesKrAwzudxLBR15fabbVtgBKq1NomM3AGvofFV18eGzJQqdkobbmigJbqZuF6MEPe8ZmWb6Hzy1';

function settlement(calls: readonly Recorded[], opts: { network?: SolanaNetwork; brokerId?: string; log?: typeof silentLogger } & ReplayOptions = {}) {
  const net = replay(calls, opts);
  const s = new SolanaSettlement({
    network: opts.network ?? 'mainnet',
    brokerId: opts.brokerId ?? MAIN.broker,
    rpcUrl: RPC,
    secondRpcUrl: RPC2,
    log: opts.log ?? silentLogger,
    fetch: net.fetch,
  });
  return { s, net };
}

const sigsOf = (calls: readonly Recorded[]): SigRow[] => calls.find((c) => c.method === 'getSignaturesForAddress')?.result as SigRow[];
const txOf = (calls: readonly Recorded[], sig: string): Recorded => {
  const c = calls.find((x) => x.method === 'getTransaction' && (x.params as unknown[])[0] === sig);
  if (!c) throw new Error(`no recorded transaction ${sig}`);
  return c;
};
/** A signature nobody ever made: 64 bytes that only count upwards. */
const madeUpSig = (n: number): string => bs58.encode(Uint8Array.from({ length: 64 }, (_, i) => (i < 4 ? (n >> (8 * i)) & 0xff : 0x5a)));

/* -------------------------------------------------------------------------- */

describe('settlement: what became of a transaction', () => {
  const SIG = madeUpSig(1);
  const LAST_VALID = 1_000;
  type Status = 'unknown' | 'processed' | 'confirmed' | 'finalized' | 'finalized, failed' | 'down';
  interface Provider {
    /** The newest finalized block height, or the node cannot be reached at all. */
    height: number | 'down';
    status: Status;
  }

  /** A node that says exactly this about the one signature, and keeps what it was asked. */
  function node(p: Provider): { fetch: RpcFetch; asked: { method: string; params: unknown[] }[] } {
    const asked: { method: string; params: unknown[] }[] = [];
    const fetchImpl = async (_input: unknown, init?: { body?: unknown }): Promise<Response> => {
      const req = JSON.parse(String(init?.body)) as { id: unknown; method: string; params: unknown[] };
      asked.push({ method: req.method, params: req.params });
      const reply = (result: unknown): Response => new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }), { status: 200 });
      if (req.method === 'getBlockHeight') {
        if (p.height === 'down') throw new Error('connect ECONNREFUSED');
        return reply(p.height);
      }
      if (req.method === 'getSignatureStatuses') {
        if (p.status === 'down') throw new Error('socket hang up');
        const failed = p.status === 'finalized, failed';
        const level = failed ? 'finalized' : p.status;
        const value =
          p.status === 'unknown'
            ? null
            : // The shape a node really answers in (compare the recorded one in the devnet fixture).
              { slot: 478_402_414, confirmations: level === 'finalized' ? null : 3, err: failed ? { InstructionError: [2, { Custom: 1 }] } : null, status: failed ? { Err: { InstructionError: [2, { Custom: 1 }] } } : { Ok: null }, confirmationStatus: level };
        return reply({ context: { apiVersion: '3.0.0', slot: 478_444_000 }, value: [value] });
      }
      throw new Error(`unexpected ${req.method}`);
    };
    return { fetch: fetchImpl as unknown as RpcFetch, asked };
  }

  async function ask(primary: Provider, second: Provider, lastValidHeight = LAST_VALID) {
    const a = node(primary);
    const b = node(second);
    const s = new SolanaSettlement({
      network: 'mainnet',
      brokerId: 'woofi_pro',
      rpcUrl: RPC,
      secondRpcUrl: RPC2,
      log: silentLogger,
      connections: { primary: makeConnection(RPC, { timeoutMs: 5_000, fetch: a.fetch }), second: makeConnection(RPC2, { timeoutMs: 5_000, fetch: b.fetch }) },
    });
    const outcome = await s.outcome({ sig: SIG, lastValidHeight }).then(
      (o): TxOutcome | 'throws' => o,
      () => 'throws' as const,
    );
    return { outcome, a, b };
  }

  const heights: (number | 'down')[] = [LAST_VALID - 1, LAST_VALID, LAST_VALID + 1, LAST_VALID + 500, 'down'];
  const statuses: Status[] = ['unknown', 'processed', 'confirmed', 'finalized', 'finalized, failed', 'down'];
  const providers: Provider[] = heights.flatMap((height) => statuses.map((status) => ({ height, status })));

  /**
   * The rule, said once more in other words than the adapter's, for all nine
   * hundred combinations of what two providers can say.
   */
  function expected(primary: Provider, second: Provider): TxOutcome | 'throws' {
    // Without the primary's word there is no answer at all.
    if (primary.height === 'down' || primary.status === 'down') return 'throws';
    if (primary.status === 'finalized') return { state: 'landed', ok: true, slot: 478_402_414 };
    if (primary.status === 'finalized, failed') return { state: 'landed', ok: false, slot: 478_402_414 };
    // Seen, but not final yet.
    if (primary.status !== 'unknown') return { state: 'pending' };
    const deadAt = (p: Provider): boolean => p.height !== 'down' && p.status === 'unknown' && p.height > LAST_VALID;
    // Dead only when BOTH say so: past the last valid height at `finalized`, and no trace of the signature.
    return deadAt(primary) && deadAt(second) ? { state: 'expired' } : { state: 'pending' };
  }

  it('follows the rule for every combination of what the two providers say', async () => {
    const seen = { landed: 0, pending: 0, expired: 0, throws: 0 };
    for (const primary of providers) {
      for (const second of providers) {
        const { outcome } = await ask(primary, second);
        expect(outcome, `primary ${JSON.stringify(primary)}, second ${JSON.stringify(second)}`).toEqual(expected(primary, second));
        seen[outcome === 'throws' ? 'throws' : outcome.state]++;
      }
    }
    expect(providers).toHaveLength(30);
    // 2 heights past the limit at each provider, both without a trace of the signature: the only four ways to be dead.
    expect(seen).toEqual({ landed: 240, pending: 356, expired: 4, throws: 300 });
  });

  it('expired needs both providers past the last valid height AND both without the signature, at finalized, with history searched', async () => {
    const past: Provider = { height: LAST_VALID + 1, status: 'unknown' };
    const { outcome, a, b } = await ask(past, past);
    expect(outcome).toEqual({ state: 'expired' });
    // Each provider: the height first, then the signature. The other way round a transaction could land in between
    // and be taken for dead. The height is the finalized one, and the status is looked for in all of history.
    for (const asked of [a.asked, b.asked]) {
      expect(asked).toEqual([
        { method: 'getBlockHeight', params: [{ commitment: 'finalized' }] },
        { method: 'getSignatureStatuses', params: [[SIG], { searchTransactionHistory: true }] },
      ]);
    }

    // One step short of each condition in turn, and it is only pending.
    const notYet: [string, Provider, Provider][] = [
      ['the primary is exactly at the last valid height', { height: LAST_VALID, status: 'unknown' }, past],
      ['the second is exactly at the last valid height', past, { height: LAST_VALID, status: 'unknown' }],
      ['the second has seen it, even just now', past, { height: LAST_VALID + 500, status: 'processed' }],
      ['the second has it finalized, though the primary lost it', past, { height: LAST_VALID + 500, status: 'finalized' }],
      ['the second cannot be reached', past, { height: 'down', status: 'unknown' }],
      ['the second answers the height but not the status', past, { height: LAST_VALID + 500, status: 'down' }],
    ];
    for (const [name, primary, second] of notYet) expect((await ask(primary, second)).outcome, name).toEqual({ state: 'pending' });
  });

  it('landed needs the primary to call it finalized: confirmed is not yet a fact', async () => {
    const anything: Provider = { height: LAST_VALID + 500, status: 'unknown' };
    expect((await ask({ height: LAST_VALID + 500, status: 'confirmed' }, anything)).outcome).toEqual({ state: 'pending' });
    expect((await ask({ height: LAST_VALID + 500, status: 'processed' }, anything)).outcome).toEqual({ state: 'pending' });
    const landed = await ask({ height: LAST_VALID + 500, status: 'finalized' }, anything);
    expect(landed.outcome).toEqual({ state: 'landed', ok: true, slot: 478_402_414 });
    // The second provider is not even asked once the primary knows the signature.
    expect(landed.b.asked).toEqual([]);
    // Landed and failed is still landed: the transaction is over, and nothing moved.
    expect((await ask({ height: LAST_VALID + 500, status: 'finalized, failed' }, anything)).outcome).toEqual({ state: 'landed', ok: false, slot: 478_402_414 });
    // And the second provider alone can never make it landed.
    expect((await ask({ height: LAST_VALID + 500, status: 'unknown' }, { height: LAST_VALID + 500, status: 'finalized' })).outcome).toEqual({ state: 'pending' });
  });

  it('a transaction with no last valid height on record can never be called dead', async () => {
    const past: Provider = { height: 5_000_000, status: 'unknown' };
    for (const lastValidHeight of [0, -1, Number.NaN]) expect((await ask(past, past, lastValidHeight)).outcome).toEqual({ state: 'pending' });
  });

  it('throws when the primary cannot be read, whatever the second says', async () => {
    const fine: Provider = { height: LAST_VALID + 500, status: 'finalized' };
    expect((await ask({ height: 'down', status: 'unknown' }, fine)).outcome).toBe('throws');
    expect((await ask({ height: LAST_VALID + 500, status: 'down' }, fine)).outcome).toBe('throws');
  });

  it('reads a real finalized transaction as landed', async () => {
    // Recorded on devnet: the height, then the status of a withdrawal from weeks before.
    const { s, net } = settlement(DEV.calls, { network: 'testnet', brokerId: 'demo' });
    expect(await s.outcome({ sig: DEV_WITHDRAWAL, lastValidHeight: 1 })).toEqual({ state: 'landed', ok: true, slot: 530187607 });
    expect(net.asked.map((a) => a.method)).toEqual(['getBlockHeight', 'getSignatureStatuses']);
  });
});

describe('settlement: sending', () => {
  const RAW = Buffer.from('these bytes are not a transaction').toString('base64');

  function senders(primary: 'ok' | string, second: 'ok' | string, log = silentLogger) {
    const asked: { url: string; method: string; params: unknown[] }[] = [];
    const node =
      (what: 'ok' | string): RpcFetch =>
      (async (input: unknown, init?: { body?: unknown }): Promise<Response> => {
        const req = JSON.parse(String(init?.body)) as { id: unknown; method: string; params: unknown[] };
        asked.push({ url: String(input), method: req.method, params: req.params });
        const body = what === 'ok' ? { result: madeUpSig(7) } : { error: { code: -32002, message: what } };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...body }), { status: 200 });
      }) as unknown as RpcFetch;
    const s = new SolanaSettlement({
      network: 'mainnet',
      brokerId: 'woofi_pro',
      rpcUrl: RPC,
      secondRpcUrl: RPC2,
      log,
      connections: { primary: makeConnection(RPC, { timeoutMs: 5_000, fetch: node(primary) }), second: makeConnection(RPC2, { timeoutMs: 5_000, fetch: node(second) }) },
    });
    return { s, asked };
  }

  it('sends the stored bytes to both providers, without the node simulating or re-sending by itself', async () => {
    const { s, asked } = senders('ok', 'ok');
    await s.broadcast(RAW);
    expect(asked.map((a) => a.url).sort()).toEqual([RPC, RPC2]);
    for (const a of asked) {
      expect(a.method).toBe('sendTransaction');
      expect(a.params[0]).toBe(RAW);
      expect(a.params[1]).toMatchObject({ encoding: 'base64', skipPreflight: true, maxRetries: 0 });
    }
  });

  it('a transaction the network already has was sent: that is what was wanted', async () => {
    const already = 'Transaction simulation failed: This transaction has already been processed';
    await expect(senders(already, already).s.broadcast(RAW)).resolves.toBeUndefined();
    await expect(senders('AlreadyProcessed: transaction has already been processed', 'ok').s.broadcast(RAW)).resolves.toBeUndefined();
  });

  it('one provider is enough, and with neither it throws', async () => {
    const { log, lines } = recordingLogger();
    await expect(senders('node is behind', 'ok', log).s.broadcast(RAW)).resolves.toBeUndefined();
    expect(lines.map((l) => l.msg)).toEqual(['broadcast: the primary RPC refused, the second took it']);
    await expect(senders('ok', 'node is behind').s.broadcast(RAW)).resolves.toBeUndefined();
    await expect(senders('node is behind', 'Blockhash not found').s.broadcast(RAW)).rejects.toThrow(/node is behind/);
  });
});

describe('settlement: balances', () => {
  it("reads a wallet's USDC from its own USDC account at finalized, and zero when it has none", async () => {
    const { s, net } = settlement(DEV.calls, { network: 'testnet', brokerId: 'demo' });
    expect(await s.usdcBalance(DEV.owner)).toEqual({ micro: 4_000_000, slot: 530336133 });
    expect(await s.usdcBalance(NOBODY)).toEqual({ micro: 0, slot: 530336135 });
    expect(await s.feeBalance(DEV.owner)).toBe(0n);
    expect(net.asked.map((a) => [a.method, (a.params[1] as { commitment?: string }).commitment])).toEqual([
      ['getAccountInfo', 'finalized'],
      ['getAccountInfo', 'finalized'],
      ['getBalance', 'finalized'],
    ]);
    // The account asked for is the associated one, derived from the wallet and the mint and nothing else.
    expect(net.asked[0]?.params[0]).toBe(s.usdcAccountOf(DEV.owner).toBase58());
    expect(s.usdcAccountOf(DEV.owner).toBase58()).toBe('FWDgusgUCAAH5NtuDQDeks98WA59pdt616GAc35rqdae');
  });

  it('throws on an account that is there but is not a USDC account, and when the RPC cannot be read', async () => {
    const wrongProgram = settlement(DEV.calls, {
      network: 'testnet',
      brokerId: 'demo',
      edit: (c) => {
        if (c.method === 'getAccountInfo') (c.result as { value: { owner: string } }).value.owner = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
        return c;
      },
    });
    await expect(wrongProgram.s.usdcBalance(DEV.owner)).rejects.toThrow(/is not a USDC token account/);
    const dead = new SolanaSettlement({ network: 'testnet', brokerId: 'demo', rpcUrl: RPC, secondRpcUrl: RPC2, log: silentLogger, fetch: deadRpc });
    await expect(dead.usdcBalance(DEV.owner)).rejects.toThrow();
    await expect(dead.feeBalance(DEV.owner)).rejects.toThrow();
  });

  it('refuses an RPC of the wrong cluster', async () => {
    const dev = settlement(DEV.calls, { network: 'testnet', brokerId: 'demo' });
    await expect(dev.s.checkCluster()).resolves.toBeUndefined();
    // The same node, with settings that say mainnet: devnet money would be taken for real money.
    const wrong = settlement(DEV.calls, { network: 'mainnet' });
    const e = await wrong.s.checkCluster().then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(WrongClusterError);
    expect(String(e)).toMatch(/SOLANA_RPC_URL is not a Solana mainnet RPC \(its first block is EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG\): check SOLANA_RPC_URL and NETWORK/);
  });
});

describe("settlement: the moves of a wallet's USDC", () => {
  const moves = [
    { sig: WITHDRAWAL, slot: 478402414, time: 1796607212000, deltaMicro: 836_000_000 },
    { sig: SWAP_OUT, slot: 478402540, time: 1796607239000, deltaMicro: -836_000_000 },
    { sig: TRANSFER_IN, slot: 478403288, time: 1796607397000, deltaMicro: 1_000 },
  ];

  it('lists every change after the last one on record, oldest first, each from its own transaction', async () => {
    // Recorded on mainnet: 836 USDC arrive from Orderly, leave again in a swap 27 seconds later, and a stranger sends 0.001.
    const { s, net } = settlement(MAIN.calls);
    expect(sigsOf(MAIN.calls).map((r) => r.signature)).toEqual([TRANSFER_IN, SWAP_OUT, WITHDRAWAL, OLDER]);
    expect(await s.usdcMoves(MAIN.owner, OLDER)).toEqual(moves);
    expect(net.asked[0]).toMatchObject({ method: 'getSignaturesForAddress', params: [s.usdcAccountOf(MAIN.owner).toBase58(), { limit: 1000, commitment: 'finalized' }] });
    // The withdrawal is a version-1 transaction: it is asked for in a way that can read one.
    expect(net.asked.filter((a) => a.method === 'getTransaction').map((a) => a.params[1])).toEqual(Array(3).fill({ encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 1 }));
    expect((txOf(MAIN.calls, WITHDRAWAL).result as { version: unknown }).version).toBe(1);
  });

  it('stops exactly at the transaction it is told came last', async () => {
    expect(await settlement(MAIN.calls).s.usdcMoves(MAIN.owner, WITHDRAWAL)).toEqual(moves.slice(1));
    expect(await settlement(MAIN.calls).s.usdcMoves(MAIN.owner, SWAP_OUT)).toEqual(moves.slice(2));
    const newest = settlement(MAIN.calls);
    expect(await newest.s.usdcMoves(MAIN.owner, TRANSFER_IN)).toEqual([]);
    expect(newest.net.count('getTransaction')).toBe(0);
  });

  it('with nothing on record it reads back to the first transaction of the account', async () => {
    // Recorded on devnet: an account with one transaction in all of its history.
    const { s } = settlement(DEV.calls, { network: 'testnet', brokerId: 'demo' });
    expect(await s.usdcMoves(DEV.owner, null)).toEqual([{ sig: DEV_WITHDRAWAL, slot: 530187607, time: 1796580488000, deltaMicro: 4_000_000 }]);
  });

  it('throws when the transaction on record is no longer in the history: the books cannot be continued from nowhere', async () => {
    await expect(settlement(MAIN.calls).s.usdcMoves(MAIN.owner, madeUpSig(3))).rejects.toThrow(/is not in the account's history/);
  });

  it('skips failed transactions without reading them: they move no tokens', async () => {
    // A real failed row from further down the same wallet's history, put among the recorded ones.
    expect(MAIN.failedRow.err).not.toBeNull();
    const { s, net } = settlement(MAIN.calls, {
      edit: (c) => {
        if (c.method === 'getSignaturesForAddress') (c.result as SigRow[]).splice(1, 0, MAIN.failedRow);
        return c;
      },
    });
    expect(await s.usdcMoves(MAIN.owner, OLDER)).toEqual(moves);
    expect(net.asked.filter((a) => a.method === 'getTransaction').map((a) => a.params[0])).not.toContain(MAIN.failedRow.signature);
  });

  it('leaves nothing out quietly: a transaction that cannot be read fails the whole list', async () => {
    const lost = settlement(MAIN.calls, {
      edit: (c, asked) => {
        if (c.method === 'getTransaction' && asked.params[0] === SWAP_OUT) c.result = null;
        return c;
      },
    });
    await expect(lost.s.usdcMoves(MAIN.owner, OLDER)).rejects.toThrow(new RegExp(`transaction ${SWAP_OUT} could not be read`));
    const down = settlement(MAIN.calls, {
      edit: (c) => {
        if (c.method === 'getTransaction') throw new Error('socket hang up');
        return c;
      },
    });
    await expect(down.s.usdcMoves(MAIN.owner, OLDER)).rejects.toThrow();
  });

  it('follows a long history page by page', async () => {
    // A thousand made-up failed transactions on top of the recorded ones: a full first page, so a second is asked for.
    const first: SigRow[] = Array.from({ length: 1000 }, (_, i) => ({ signature: madeUpSig(10_000 + i), slot: 478_500_000 - i, blockTime: 1796610000 - i, err: { InstructionError: [0, { Custom: 1 }] }, memo: null, confirmationStatus: 'finalized' }));
    const account = settlement(MAIN.calls).s.usdcAccountOf(MAIN.owner).toBase58();
    const pageOne: Recorded = { method: 'getSignaturesForAddress', params: [account, { limit: 1000, commitment: 'finalized' }], result: first };
    const pageTwo: Recorded = { method: 'getSignaturesForAddress', params: [account, { limit: 1000, before: first[999]!.signature, commitment: 'finalized' }], result: sigsOf(MAIN.calls) };
    const { s, net } = settlement([pageOne, pageTwo, ...MAIN.calls.filter((c) => c.method === 'getTransaction')]);
    expect(await s.usdcMoves(MAIN.owner, OLDER)).toEqual(moves);
    expect(net.count('getSignaturesForAddress')).toBe(2);
    expect(net.count('getTransaction')).toBe(3);
  });

  it('counts the one USDC account, not whatever else of the wallet a transaction changes', async () => {
    // In the recorded swap another wallet has TWO token accounts that change: its USDC goes up, its wrapped SOL down.
    const trader = '8FnX3xo2yYw3EUE6w3nQA4GfXGS9wpK6oj3veJpbFzLo';
    const swap = txOf(MAIN.calls, SWAP_OUT);
    const tx = swap.result as ParsedTx;
    const changed = tx.meta.postTokenBalances.filter((b) => b.owner === trader).map((b) => {
      const before = tx.meta.preTokenBalances.find((p) => p.accountIndex === b.accountIndex);
      return [b.mint, BigInt(b.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? '0')];
    });
    expect(changed).toEqual([
      [SOLANA.mainnet.usdcMint, 125_411_417n],
      ['So11111111111111111111111111111111111111112', -2_066_639_199n],
    ]);
    const account = settlement([]).s.usdcAccountOf(trader).toBase58();
    expect(account).toBe('2Y7HATmn9aJBcxCskE5V2U2epmjvkZmB51zTJBbhj4cU');
    // The trader's list of signatures is made up of the one recorded row; the transaction is as recorded.
    const row = sigsOf(MAIN.calls).find((r) => r.signature === SWAP_OUT)!;
    const list: Recorded = { method: 'getSignaturesForAddress', params: [account, { limit: 1000, commitment: 'finalized' }], result: [row] };
    const want = [{ sig: SWAP_OUT, slot: 478402540, time: 1796607239000, deltaMicro: 125_411_417 }];
    expect(await settlement([list, swap]).s.usdcMoves(trader, null)).toEqual(want);

    // Edited: the second account is made a USDC account too (a wallet can own several for one mint). Still only
    // the associated account counts, so the sum of the moves stays the balance of that one account.
    const edited = clone(swap);
    for (const side of ['preTokenBalances', 'postTokenBalances'] as const) {
      for (const b of (edited.result as ParsedTx).meta[side]) if (b.owner === trader) b.mint = SOLANA.mainnet.usdcMint;
    }
    expect(await settlement([list, edited]).s.usdcMoves(trader, null)).toEqual(want);
  });
});

describe('settlement: withdrawals from the venue', () => {
  it('finds a withdrawal out of the account the wallet has under OUR broker', async () => {
    const { s } = settlement(MAIN.calls);
    expect(MAIN.broker).toBe('raydium');
    // 837 USDC asked for, 1 kept by the venue as its fee: 836 arrived, and that is what is counted.
    expect(await s.venueWithdrawals(MAIN.owner, MAIN.since)).toEqual([{ sig: WITHDRAWAL, time: 1796607212000, micro: 836_000_000 }]);
  });

  it('is blind to what the same wallet takes out of an account under another broker', async () => {
    // The very same transaction, read by a keeper whose broker id is another: none of the pool's business.
    for (const brokerId of ['woofi_pro', 'orderly', 'demo']) {
      const { s } = settlement(MAIN.calls, { brokerId });
      expect(await s.venueWithdrawals(MAIN.owner, MAIN.since), brokerId).toEqual([]);
    }
  });

  it('a transfer from somebody else and a swap are not withdrawals', async () => {
    const { s, net } = settlement(MAIN.calls);
    const got = await s.venueWithdrawals(MAIN.owner, MAIN.since);
    // All three transactions since then were read; only the vault's payout counts.
    expect(net.asked.filter((a) => a.method === 'getTransaction').map((a) => a.params[0])).toEqual([TRANSFER_IN, SWAP_OUT, WITHDRAWAL]);
    expect(got.map((w) => w.sig)).toEqual([WITHDRAWAL]);
  });

  it('counts from `sinceMs` on and reads nothing older', async () => {
    const at = settlement(MAIN.calls);
    expect(await at.s.venueWithdrawals(MAIN.owner, 1796607212000)).toHaveLength(1);
    const after = settlement(MAIN.calls);
    expect(await after.s.venueWithdrawals(MAIN.owner, 1796607212001)).toEqual([]);
    // The list is newest first: it stops at the first row from before, and that transaction is never fetched.
    expect(after.net.asked.filter((a) => a.method === 'getTransaction').map((a) => a.params[0])).toEqual([TRANSFER_IN, SWAP_OUT]);
  });

  it('reads the older form of withdrawal too', async () => {
    // Recorded on devnet: a legacy transaction, 4 test USDC out of an account under "demo".
    const demo = settlement(DEV.calls, { network: 'testnet', brokerId: 'demo' });
    expect(await demo.s.venueWithdrawals(DEV.owner, 0)).toEqual([{ sig: DEV_WITHDRAWAL, time: 1796580488000, micro: 4_000_000 }]);
    const other = settlement(DEV.calls, { network: 'testnet', brokerId: 'woofi_pro' });
    expect(await other.s.venueWithdrawals(DEV.owner, 0)).toEqual([]);
  });

  it('counts a payout of the vault whose event cannot be read, and says so', async () => {
    const { log, lines } = recordingLogger();
    const { s } = settlement(MAIN.calls, {
      brokerId: 'woofi_pro',
      log,
      edit: (c, asked) => {
        if (c.method === 'getTransaction' && asked.params[0] === WITHDRAWAL) {
          const tx = c.result as ParsedTx;
          tx.meta.logMessages = tx.meta.logMessages.filter((l) => !l.startsWith('Program data: '));
        }
        return c;
      },
    });
    // The vault paid this wallet and did not say from which account: erring on the pool's side, it counts.
    expect(await s.venueWithdrawals(MAIN.owner, MAIN.since)).toEqual([{ sig: WITHDRAWAL, time: 1796607212000, micro: 836_000_000 }]);
    expect(lines.filter((l) => l.level === 'warn')).toEqual([{ level: 'warn', msg: 'a vault payout carries no readable withdrawal event: counted as a withdrawal', data: { owner: MAIN.owner, sig: WITHDRAWAL } }]);
  });

  it('fails rather than answer in part', async () => {
    const lost = settlement(MAIN.calls, {
      edit: (c, asked) => {
        if (c.method === 'getTransaction' && asked.params[0] === WITHDRAWAL) c.result = null;
        return c;
      },
    });
    await expect(lost.s.venueWithdrawals(MAIN.owner, MAIN.since)).rejects.toThrow(/could not be read/);

    // A wallet with more transactions since then than can be read: three full pages, and no end in sight.
    const busy = settlement(MAIN.calls, {
      loose: ['getSignaturesForAddress'],
      edit: (c, asked) => {
        if (c.method !== 'getSignaturesForAddress') return c;
        const page = Number((asked.params[1] as { before?: string }).before ? 1 : 0) + lostPages++;
        c.result = Array.from({ length: 1000 }, (_, i): SigRow => ({ signature: madeUpSig(page * 1000 + i), slot: 478_500_000, blockTime: 1796610000, err: null, memo: null, confirmationStatus: 'finalized' }));
        return c;
      },
    });
    let lostPages = 0;
    await expect(busy.s.venueWithdrawals(MAIN.owner, MAIN.since)).rejects.toThrow(/too many transactions since then to read/);
    expect(busy.net.count('getTransaction')).toBe(0);
  });
});

describe('settlement: the nonce of a deposit', () => {
  it("reads it from the vault's own event", async () => {
    // A deposit a wallet made through a front end on mainnet, and one Orderly's faucet made on devnet.
    expect(await settlement(MAIN.calls).s.depositNonce(MAIN_DEPOSIT)).toBe('78233');
    expect(await settlement(DEV.calls, { network: 'testnet', brokerId: 'demo' }).s.depositNonce(DEV_DEPOSIT)).toBe('6406');
  });

  it('is null, never a guess, for anything that is not exactly one deposit of the vault', async () => {
    // A withdrawal: a transaction of the vault, with an event of the vault, but not a deposit.
    expect(await settlement(MAIN.calls).s.depositNonce(WITHDRAWAL)).toBeNull();
    // Somebody's transfer.
    expect(await settlement(MAIN.calls).s.depositNonce(TRANSFER_IN)).toBeNull();

    const edited = (change: (tx: ParsedTx) => void) =>
      settlement(MAIN.calls, {
        edit: (c) => {
          if (c.method === 'getTransaction') change(c.result as ParsedTx);
          return c;
        },
      }).s.depositNonce(MAIN_DEPOSIT);
    const isEvent = (l: string): boolean => l.startsWith('Program data: ') && Buffer.from(l.slice(14), 'base64').length === 168;
    // Two deposit events in one transaction: which nonce would be ours?
    expect(
      await edited((tx) => {
        const i = tx.meta.logMessages.findIndex(isEvent);
        expect(i).toBeGreaterThan(-1);
        tx.meta.logMessages.splice(i, 0, tx.meta.logMessages[i]!);
      }),
    ).toBeNull();
    // The same bytes written by another program: anybody can log anything, only the vault's word counts.
    expect(
      await edited((tx) => {
        tx.meta.logMessages = tx.meta.logMessages.map((l) => l.split(SOLANA.mainnet.vaultProgram).join('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'));
      }),
    ).toBeNull();
    // An event cut short.
    expect(
      await edited((tx) => {
        tx.meta.logMessages = tx.meta.logMessages.map((l) => (isEvent(l) ? `Program data: ${Buffer.from(l.slice(14), 'base64').subarray(0, 160).toString('base64')}` : l));
      }),
    ).toBeNull();
    // The transaction failed: whatever it logged, nothing was deposited.
    expect(await edited((tx) => (tx.meta.err = { InstructionError: [0, { Custom: 6000 }] }))).toBeNull();
    // Untouched, the same path gives the nonce: each case above was null for its own reason.
    expect(await edited(() => undefined)).toBe('78233');
  });

  it('is null while the transaction cannot be read', async () => {
    const notYet = settlement(MAIN.calls, {
      edit: (c) => {
        if (c.method === 'getTransaction') c.result = null;
        return c;
      },
    });
    expect(await notYet.s.depositNonce(MAIN_DEPOSIT)).toBeNull();
    const dead = new SolanaSettlement({ network: 'mainnet', brokerId: 'woofi_pro', rpcUrl: RPC, secondRpcUrl: RPC2, log: silentLogger, fetch: deadRpc });
    expect(await dead.depositNonce(MAIN_DEPOSIT)).toBeNull();
  });

  it('the account the recorded deposit credited is the depositor\'s own under its broker', () => {
    // What ties the two chains together: the id in the vault's event is the one Orderly's chain credits.
    const tx = txOf(MAIN.calls, MAIN_DEPOSIT).result as ParsedTx;
    const depositor = tx.transaction.message.accountKeys[0]!.pubkey;
    expect(depositor).toBe('7wzoTC3ZyZE7rm8EqBj7bnJhytYNMAjkXqMrbUdnEfT6');
    expect(orderlyAccountId(depositor, 'raydium')).toBe('0xa70daf28299e1a836a53f2ae938e3457e8ea19e436a6903f063ce8140bf009bc');
  });
});

/* -------------------------------------------------------------------------- */

describe('holders: who holds the token', () => {
  const holders = (opts: ReplayOptions & { log?: typeof silentLogger; fetch?: RpcFetch } = {}) => {
    const net = replay(HOLD.calls, opts);
    const h = new SolanaHolders({ mint: HOLD.mint, rpcUrl: RPC, clock: new FakeClock(), log: opts.log ?? silentLogger, fetch: opts.fetch ?? net.fetch });
    return { h, net };
  };
  const VAULT_AUTHORITY = 'CT9AgCVpWQCuPyVMriYKxTdrkH5DFmn2oiYhGKcNwPCm';

  it('adds up every token account of the mint per owner, at one slot, in one request', async () => {
    // Recorded on devnet: Orderly's test USDT, fourteen token accounts.
    const { h, net } = holders();
    expect(() => h.decimals).toThrow(/has not been read yet/);
    const scan = await h.scan();
    expect(h.decimals).toBe(6);
    expect(scan.slot).toBe(530336339);
    const accounts = (HOLD.calls.find((c) => c.method === 'getProgramAccounts')?.result as { value: unknown[] }).value;
    expect(accounts).toHaveLength(14);
    // Accounts that hold nothing are no holders, and an owner with several accounts is one holder.
    expect(scan.rows).toHaveLength(11);
    expect(new Set(scan.rows.map((r) => r.owner)).size).toBe(11);
    expect(scan.rows.every((r) => r.balance > 0n)).toBe(true);
    expect(scan.rows.reduce((sum, r) => sum + r.balance, 0n)).toBe(1_000_123_456_000_000n);
    expect(scan.rows.find((r) => r.owner === 'G3FbtvQewNnfL1P8sbDmVNLwp6gfJFTymttn9geYaRWQ')?.balance).toBe(1_006_058_500_000n);
    // The time is the block's own, from the chain.
    const blockTime = HOLD.calls.find((c) => c.method === 'getBlockTime')?.result as number;
    expect(scan.time).toBe(blockTime * 1000);

    const scanReq = net.asked.find((a) => a.method === 'getProgramAccounts');
    expect(scanReq?.params[0]).toBe('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
    expect(scanReq?.params[1]).toMatchObject({ commitment: 'finalized', withContext: true, dataSlice: { offset: 32, length: 40 }, filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: HOLD.mint } }] });
    expect(net.count('getProgramAccounts')).toBe(1);
  });

  it('marks the owners that are programs, not people', async () => {
    const { h } = holders();
    const scan = await h.scan();
    const programOwned = scan.rows.filter((r) => r.programOwned).map((r) => r.owner);
    expect(programOwned).toEqual(['G3FbtvQewNnfL1P8sbDmVNLwp6gfJFTymttn9geYaRWQ', '24PNhTaNtomHhoy3fTRaMhAFCRj4uHqhZEEoWrKDbR5p', 'HmsdrYgTX7Nv9ZBTcf375F4C1WG7dVkpF8DZX43BJa6y', VAULT_AUTHORITY]);
    // Orderly's vault authority is an address no key can sign for: a program's, whatever the chain says owns its account.
    expect(programOwned).toContain(VAULT_AUTHORITY);
    expect(scan.rows.filter((r) => !r.programOwned)).toHaveLength(7);
  });

  it('reads the supply at a slot no older than the scan, so the two can be compared', async () => {
    const { h, net } = holders();
    const scan = await h.scan();
    expect(await h.supply()).toBe(1_000_123_456_000_000n);
    const last = net.asked.filter((a) => a.method === 'getAccountInfo').pop();
    expect(last?.params[1]).toEqual({ encoding: 'base64', commitment: 'finalized', minContextSlot: scan.slot });
    expect(scan.slot).toBe(530336339);
  });

  it('says so when the supply changed while the holders were being read', async () => {
    const { log, lines } = recordingLogger();
    let reads = 0;
    const { h } = holders({
      log,
      edit: (c) => {
        // The third read of the mint (after the scan): 1,000 tokens fewer, as after a burn.
        if (c.method === 'getAccountInfo' && ++reads === 3) {
          const value = (c.result as { value: { data: [string, string] } }).value;
          const data = Buffer.from(value.data[0], 'base64');
          data.writeBigUInt64LE(data.readBigUInt64LE(36) - 1_000_000_000n, 36);
          value.data[0] = data.toString('base64');
        }
        return c;
      },
    });
    await h.scan();
    expect(await h.supply()).toBe(1_000_122_456_000_000n);
    expect(lines.filter((l) => l.level === 'info')).toEqual([
      { level: 'info', msg: 'the token supply changed while the holders were being read (a burn or a mint)', data: { before: '1000123456000000', after: '1000122456000000', scanSlot: 530336339 } },
    ]);
  });

  it("reads one holder's tokens in one request, a few seconds fresher than the scan", async () => {
    const { h, net } = holders();
    expect(await h.balanceOf('G3FbtvQewNnfL1P8sbDmVNLwp6gfJFTymttn9geYaRWQ')).toBe(1_006_058_500_000n);
    expect(await h.balanceOf(NOBODY)).toBe(0n);
    expect(net.asked).toEqual([
      { url: RPC, method: 'getTokenAccountsByOwner', params: ['G3FbtvQewNnfL1P8sbDmVNLwp6gfJFTymttn9geYaRWQ', { mint: HOLD.mint }, { encoding: 'base64', commitment: 'confirmed' }] },
      { url: RPC, method: 'getTokenAccountsByOwner', params: [NOBODY, { mint: HOLD.mint }, { encoding: 'base64', commitment: 'confirmed' }] },
    ]);
  });

  it('gives up on one holder well inside a second: the rescue it is asked for cannot wait', async () => {
    const never = (() => new Promise<Response>(() => undefined)) as unknown as RpcFetch;
    const { h } = holders({ fetch: never });
    const started = Date.now();
    const e = await h.balanceOf(NOBODY).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(TimeoutError);
    expect(String(e)).toMatch(/balanceOf: no answer within 800 ms/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  /** The recorded mint as a Token-2022 mint with these extensions (type and length of each), as pump.fun's coins are laid out. */
  const asToken2022 = (extensions: [number, number][]) => (c: Recorded, asked: { method: string; params: unknown[] }): Recorded => {
    if (c.method === 'getAccountInfo' && asked.params[0] === HOLD.mint) {
      const value = (c.result as { value: { owner: string; data: [string, string] } }).value;
      value.owner = TOKEN_2022;
      if (extensions.length > 0) {
        const base = Buffer.from(value.data[0], 'base64');
        const parts = [base, Buffer.alloc(165 - base.length), Buffer.from([1])];
        for (const [type, length] of extensions) {
          const head = Buffer.alloc(4);
          head.writeUInt16LE(type, 0);
          head.writeUInt16LE(length, 2);
          parts.push(head, Buffer.alloc(length, 7));
        }
        value.data[0] = Buffer.concat(parts).toString('base64');
      }
    }
    // Every recorded account is answered once, by the request for accounts with extensions; the plain layout has none.
    if (c.method === 'getProgramAccounts' && JSON.stringify(asked.params).includes('"dataSize":165')) (c.result as { value: unknown[] }).value = [];
    return c;
  };
  const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

  it("reads a Token-2022 mint, as pump.fun's coins are, in two requests the RPC answers from its index", async () => {
    // A name and a picture, as pump.fun's coins carry: metadata pointer (18) and the metadata itself (19).
    const { h, net } = holders({ loose: ['getProgramAccounts'], edit: asToken2022([[18, 64], [19, 120]]) });
    const scan = await h.scan();
    expect(h.decimals).toBe(6);
    expect(scan.rows).toHaveLength(11);
    expect(scan.rows.reduce((sum, r) => sum + r.balance, 0n)).toBe(1_000_123_456_000_000n);
    expect(await h.supply()).toBe(1_000_123_456_000_000n);
    const asks = net.asked.filter((x) => x.method === 'getProgramAccounts');
    expect(asks.map((x) => x.params[0])).toEqual([TOKEN_2022, TOKEN_2022]);
    // Accounts with extensions (byte 165 is 2, "a token account"), then accounts of the plain layout: both by mint.
    expect(asks[0]?.params[1]).toMatchObject({ dataSlice: { offset: 32, length: 40 }, filters: [{ memcmp: { offset: 0, bytes: HOLD.mint } }, { memcmp: { offset: 165, bytes: '3' } }] });
    expect(asks[1]?.params[1]).toMatchObject({ dataSlice: { offset: 32, length: 40 }, filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: HOLD.mint } }] });
    // A Token-2022 mint with no extensions at all is the plain layout, and is read the same way.
    const bare = holders({ loose: ['getProgramAccounts'], edit: asToken2022([]) });
    expect((await bare.h.scan()).rows).toHaveLength(11);
    // One holder's tokens, from an account of either program.
    const one = holders({ edit: (c, asked) => {
      if (c.method === 'getTokenAccountsByOwner') for (const row of (c.result as { value: { account: { owner: string } }[] }).value) row.account.owner = TOKEN_2022;
      return asToken2022([[18, 64]])(c, asked);
    } });
    expect(await one.h.balanceOf('G3FbtvQewNnfL1P8sbDmVNLwp6gfJFTymttn9geYaRWQ')).toBe(1_006_058_500_000n);
  });

  it('refuses a Token-2022 mint whose extensions change what a holder holds, and a mint of no token program', async () => {
    // A fee on every transfer (1), hidden balances (4), interest (10), a delegate who may take tokens (12), a scaled amount (25).
    for (const ext of [1, 4, 10, 12, 25]) {
      const refused = holders({ loose: ['getProgramAccounts'], edit: asToken2022([[18, 64], [ext, 40]]) });
      await expect(refused.h.ready()).rejects.toThrow(new RegExp(`is a Token-2022 mint with an extension the keeper does not support \\(number ${ext}\\)`));
      // And a scan does not go round the refusal.
      await expect(refused.h.scan()).rejects.toThrow(/does not support/);
      expect(refused.net.count('getProgramAccounts')).toBe(0);
      expect(() => refused.h.decimals).toThrow();
    }
    const otherProgram = holders({
      edit: (c) => {
        if (c.method === 'getAccountInfo') (c.result as { value: { owner: string } }).value.owner = '11111111111111111111111111111111';
        return c;
      },
    });
    await expect(otherProgram.h.ready()).rejects.toThrow(/is not a token mint \(it belongs to 11111111111111111111111111111111, not to a token program\)/);

    const missing = holders({
      edit: (c) => {
        if (c.method === 'getAccountInfo') (c.result as { value: unknown }).value = null;
        return c;
      },
    });
    await expect(missing.h.ready()).rejects.toThrow(new RegExp(`TOKEN_ADDRESS ${HOLD.mint} is not an account on this network`));

    // A token ACCOUNT given as the mint: right program, wrong thing.
    const notMint = holders({
      edit: (c) => {
        if (c.method === 'getAccountInfo') (c.result as { value: { data: [string, string] } }).value.data[0] = Buffer.alloc(165).toString('base64');
        return c;
      },
    });
    await expect(notMint.h.ready()).rejects.toThrow(/is not a token mint/);
  });

  it('fails clearly on an RPC that will not list a token\'s accounts', async () => {
    // What the public mainnet RPC answers for any token of size.
    const { h } = holders({
      edit: (c) => {
        if (c.method === 'getProgramAccounts') return { ...c, result: undefined, error: { code: -32012, message: 'scan aborted: The accumulated scan results exceeded the limit' } };
        return c;
      },
    });
    await expect(h.scan()).rejects.toThrow(/the holder scan was refused or timed out \(it needs an RPC that allows getProgramAccounts on the token program; set SOLANA_RPC_URL to one of your own\): .*scan aborted/);
  });

  it('a mint that could not be read at first is read again on the next try', async () => {
    let fail = true;
    const { h } = holders({
      edit: (c) => {
        if (fail && c.method === 'getAccountInfo') throw new Error('socket hang up');
        return c;
      },
    });
    await expect(h.ready()).rejects.toThrow();
    fail = false;
    await expect(h.ready()).resolves.toBeUndefined();
    expect(h.decimals).toBe(6);
  });
});
