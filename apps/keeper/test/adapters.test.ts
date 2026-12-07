import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toMicro } from '@app/shared';
import bs58 from 'bs58';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DryRunSigner } from '../src/adapters/dryrun-signer';
import { FakeClock } from '../src/adapters/fake/clock';
import { FakeVenue } from '../src/adapters/fake/venue';
import { JupiterApi } from '../src/adapters/live/jupiter-api';
import { LiveSigner, type TxBuilder } from '../src/adapters/live/signer';
import { LiveTokenFeed } from '../src/adapters/live/tokenfeed';
import { PriceStream, WS_QUIET_MS } from '../src/adapters/price-stream';
import { DEFAULT_BUDGETS, VENUE_WEIGHT, WeightLimiter } from '../src/adapters/weight-limiter';
import { loadConfig } from '../src/config';
import { orderlyAccountId } from '../src/core/accountid';
import { MARKS_STALE_MS, MarksFeed, STREAM_SLOW_MS } from '../src/core/marks';
import { silentLogger } from '../src/log';
import { Refused, type Payment, type SignedTx, type Venue } from '../src/ports';
import { DAY, HOUR } from '../src/util';
import { addr, evmAddr } from './helpers';
import { fixture, http, type Reply } from './helpers-live';

const PAYOUT = addr(0xa11ce);
const DEST = addr(0xde57);
const BROKER = 'demo';
/** Stands in for a signed transaction. No key is involved anywhere in these tests. */
const DUMMY_TX: SignedTx = { sig: bs58.encode(new Uint8Array(64).fill(0x11)), raw: 'bm90IGEgdHJhbnNhY3Rpb24=', lastValidHeight: 1_150 };

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('venue account id', () => {
  /**
   * The venue's own recipe, keccak256(abi.encode(bytes32 wallet, bytes32 keccak256(broker))), worked out once
   * with another library's encoder and hash and kept on file: the keeper's arithmetic is checked against it.
   */
  const RECORDED = fixture<{ ids: Record<string, Record<string, string>> }>('account-ids.json').ids;
  const independently = (owner: string, broker: string): string => {
    const id = RECORDED[broker]?.[owner];
    if (!id) throw new Error(`no recorded account id for ${owner} under ${broker}`);
    return id;
  };

  it('is derived exactly as the venue derives it, byte for byte', () => {
    for (const broker of ['demo', 'orderly', 'woofi_pro', 'a broker with spaces and ünïcödé']) {
      for (const owner of [addr(1), addr(0xffff_ffff), PAYOUT, DEST, '11111111111111111111111111111111']) {
        expect(orderlyAccountId(owner, broker), `${owner} under ${broker}`).toBe(independently(owner, broker));
      }
    }
    expect(orderlyAccountId(DEST, BROKER)).toMatch(/^0x[0-9a-f]{64}$/);
    // The fake venue names accounts the same way, so a test world and the real one agree on who is who.
    expect(new FakeVenue(new FakeClock(), BROKER).accountId(DEST)).toBe(orderlyAccountId(DEST, BROKER));
  });

  it('belongs to one wallet under one broker, and to nothing that is not a wallet', () => {
    const id = orderlyAccountId(DEST, BROKER);
    expect(orderlyAccountId(DEST, BROKER)).toBe(id);
    expect(orderlyAccountId(addr(0xde58), BROKER)).not.toBe(id);
    expect(orderlyAccountId(DEST, 'Demo')).not.toBe(id);
    // Addresses are case-sensitive: the same letters in another case are another wallet, or none at all.
    expect(DEST.toLowerCase()).not.toBe(DEST);
    expect(() => orderlyAccountId(DEST.toLowerCase(), BROKER)).toThrow(/not a Solana address/);
    expect(() => orderlyAccountId(evmAddr(7), BROKER)).toThrow(/not a Solana address/);
    expect(() => orderlyAccountId('', BROKER)).toThrow(/not a Solana address/);
    expect(() => orderlyAccountId(`${DEST}1`, BROKER)).toThrow(/not a Solana address/);
  });
});

describe('live signer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parry-signer-'));
  const killFile = join(dir, 'KILL');
  afterEach(() => rmSync(killFile, { force: true }));

  const LIMITS = { maxSendMicro: toMicro(1000), maxDestDailyMicro: toMicro(3000), maxGlobalDailyMicro: toMicro(1500) };
  const accountIdOf = (owner: string): string => orderlyAccountId(owner, BROKER);
  const make = (build?: TxBuilder, opts: { limits?: typeof LIMITS; now?: () => number } = {}) =>
    new LiveSigner({ address: PAYOUT, limits: opts.limits ?? LIMITS, killFile, log: silentLogger, accountIdOf, build, now: opts.now });
  const refund = (usd: number, owner = DEST): Payment => ({ kind: 'transfer', owner, amountMicro: toMicro(usd) });
  const rescue = (usd: number, owner = DEST): Payment => ({ kind: 'margin', owner, accountId: accountIdOf(owner), amountMicro: toMicro(usd) });
  const refusal = async (p: Promise<SignedTx>): Promise<string> => {
    const e = await p.then(
      () => null,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(Refused);
    return e instanceof Error ? e.message : '';
  };

  it('signs and never sends: hands the builder the payment as it was checked, and the transaction back untouched', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('the signer must not use the network');
    });
    try {
      const built: Payment[] = [];
      const signer = make(async (p) => {
        built.push(p);
        return DUMMY_TX;
      });
      expect(signer.address).toBe(PAYOUT);
      expect(signer.dryRun).toBe(false);
      expect(await signer.sign(refund(12.34))).toEqual(DUMMY_TX);
      expect(await signer.sign(rescue(50))).toEqual(DUMMY_TX);
      expect(built).toEqual([
        { kind: 'transfer', owner: DEST, amountMicro: 12_340_000 },
        { kind: 'margin', owner: DEST, accountId: accountIdOf(DEST), amountMicro: 50_000_000 },
      ]);
      // It has no way to send: broadcasting is the sender's job, after the bytes are stored.
      expect('broadcast' in signer).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(() => new LiveSigner({ address: evmAddr(1), limits: LIMITS, killFile, log: silentLogger })).toThrow(/Solana address/);
  });

  it('every failure on the way to a signature is a refusal: nothing was signed, so nothing can have moved', async () => {
    // The builder says no itself: the simulation showed the transfer would fail.
    expect(
      await refusal(
        make(async () => {
          throw new Refused('Insufficient funds: the simulation failed');
        }).sign(refund(10)),
      ),
    ).toBe('Insufficient funds: the simulation failed');
    // Anything else that stops it before a signature exists is just as definite.
    expect(
      await refusal(
        make(async () => {
          throw new Error('socket hang up');
        }).sign(refund(10)),
      ),
    ).toBe('could not build the transaction: socket hang up');
    // A signer that was given no builder (the key was checked and dropped) has no signature for anything.
    expect(await refusal(make().sign(refund(10)))).toBe('this signer has no transaction builder');
    expect(await refusal(make().sign(rescue(10)))).toBe('this signer has no transaction builder');
  });

  it('refuses on its own limits and on the kill file without building anything', async () => {
    let now = 1_800_000_000_000;
    const build = vi.fn(async () => DUMMY_TX);
    const signer = make(build, { now: () => now });
    expect(await refusal(signer.sign(refund(1000.01)))).toMatch(/over the per-transfer limit \(1000\.01 USDC\)/);
    expect(await refusal(signer.sign(refund(0)))).toBe('bad amount');
    expect(await refusal(signer.sign({ kind: 'transfer', owner: DEST, amountMicro: 1.5 }))).toBe('bad amount');
    expect(await refusal(signer.sign(refund(10, PAYOUT)))).toBe('destination is the payout wallet');
    expect(await refusal(signer.sign(refund(10, 'nonsense')))).toMatch(/not a Solana address/);
    expect(await refusal(signer.sign(refund(10, evmAddr(7))))).toMatch(/not a Solana address/);
    writeFileSync(killFile, '');
    expect(await refusal(signer.sign(refund(10)))).toBe('kill file present');
    expect(build).not.toHaveBeenCalled();
    rmSync(killFile);

    // A rolling day's total of what was signed. A payment that was refused, or could not be built, is not spending.
    expect(await signer.sign(refund(1000))).toEqual(DUMMY_TX);
    build.mockRejectedValueOnce(new Error('no blockhash'));
    expect(await refusal(signer.sign(refund(400)))).toMatch(/could not build/);
    expect(await refusal(signer.sign(refund(600)))).toBe('over the daily limit');
    now += HOUR;
    expect(await signer.sign(refund(500))).toEqual(DUMMY_TX);
    expect(await refusal(signer.sign(refund(1)))).toBe('over the daily limit');
    expect(build).toHaveBeenCalledTimes(3);

    // A day after the first of them it no longer counts; the second, an hour younger, still does.
    now += DAY - HOUR;
    expect(await signer.sign(refund(1000))).toEqual(DUMMY_TX);
    expect(await refusal(signer.sign(refund(1)))).toBe('over the daily limit');

    // The limit per wallet is counted for each wallet by itself.
    const perWallet = make(build, { limits: { maxSendMicro: toMicro(100), maxDestDailyMicro: toMicro(150), maxGlobalDailyMicro: toMicro(10_000) } });
    expect(await perWallet.sign(rescue(100))).toEqual(DUMMY_TX);
    expect(await refusal(perWallet.sign(refund(51)))).toBe('over the daily limit for this wallet');
    expect(await perWallet.sign(refund(50))).toEqual(DUMMY_TX);
    expect(await perWallet.sign(refund(100, addr(0xde58)))).toEqual(DUMMY_TX);
  });

  it("refuses a rescue that names any account at the venue but the destination's own", async () => {
    const build = vi.fn(async () => DUMMY_TX);
    const signer = make(build);
    const other = addr(0xde58);
    // A deposit credits the account it names. Naming somebody else's would pay somebody else.
    expect(await refusal(signer.sign({ kind: 'margin', owner: DEST, accountId: accountIdOf(other), amountMicro: toMicro(10) }))).toBe(
      "the venue account is not the destination's own",
    );
    expect(await refusal(signer.sign({ kind: 'margin', owner: DEST, accountId: orderlyAccountId(DEST, 'another-broker'), amountMicro: toMicro(10) }))).toBe(
      "the venue account is not the destination's own",
    );
    for (const bad of ['', '0x1234', accountIdOf(DEST).toUpperCase(), accountIdOf(DEST).slice(2), DEST]) {
      expect(await refusal(signer.sign({ kind: 'margin', owner: DEST, accountId: bad, amountMicro: toMicro(10) })), bad).toBe('bad venue account id');
    }
    expect(build).not.toHaveBeenCalled();
    expect(await signer.sign(rescue(10))).toEqual(DUMMY_TX);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('is only ever built in live mode, from the environment, and takes the key out of it', () => {
    const demo = loadConfig({ KEEPER_MODE: 'demo' });
    expect(() => LiveSigner.fromEnv(demo, silentLogger, {})).toThrow(/live mode/);

    const live = loadConfig({
      KEEPER_MODE: 'live',
      BROKER_ID: BROKER,
      SOLANA_RPC_URL: 'https://rpc.invalid',
      TOKEN_ADDRESS: addr(1),
      PAYOUT_ADDRESS: PAYOUT,
      PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key',
    });
    // The config object never carries the key.
    expect(JSON.stringify(live)).not.toContain('placeholder-not-a-key');
    expect(live.payoutAddress).toBe(PAYOUT);
    const env: NodeJS.ProcessEnv = { PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(() => LiveSigner.fromEnv(live, silentLogger, env)).toThrow(/base58 Solana secret key \(64 bytes\)/);
    expect(env['PAYOUT_PRIVATE_KEY']).toBeUndefined();

    // Sixty-four bytes that are not a key pair are refused, and taken out of the environment all the same.
    const junk = bs58.encode(new Uint8Array(64).fill(7));
    const env2: NodeJS.ProcessEnv = { PAYOUT_PRIVATE_KEY: junk };
    expect(() => LiveSigner.fromEnv(live, silentLogger, env2)).toThrow(/not a valid Solana secret key/);
    expect(env2['PAYOUT_PRIVATE_KEY']).toBeUndefined();

    expect(() => LiveSigner.fromEnv(live, silentLogger, {})).toThrow(/base58 Solana secret key/);
    const env3: NodeJS.ProcessEnv = { PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(() => LiveSigner.fromEnv({ ...live, payoutAddress: null }, silentLogger, env3)).toThrow(/PAYOUT_ADDRESS is required/);
  });
});

describe('dry-run signer', () => {
  it('records and never touches the network', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('the dry-run signer must not use the network');
    });
    try {
      const signer = new DryRunSigner(silentLogger, PAYOUT);
      expect(signer.dryRun).toBe(true);
      expect(signer.address).toBe(PAYOUT);
      // What it hands back is an empty placeholder: there is nothing in it that could be broadcast.
      expect(await signer.sign({ kind: 'transfer', owner: DEST, amountMicro: toMicro(50) })).toEqual({ sig: '', raw: '', lastValidHeight: 0 });
      expect(signer.wouldSend).toHaveLength(1);
      expect(signer.wouldSend[0]).toMatchObject({ kind: 'transfer', owner: DEST, amountMicro: toMicro(50) });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('given the limits, a rehearsal refuses what the live signer would refuse', async () => {
    const signer = new DryRunSigner(silentLogger, PAYOUT, { maxSendMicro: toMicro(100), maxDestDailyMicro: toMicro(150), maxGlobalDailyMicro: toMicro(1000) });
    await expect(signer.sign({ kind: 'transfer', owner: DEST, amountMicro: toMicro(101) })).rejects.toBeInstanceOf(Refused);
    await expect(signer.sign({ kind: 'transfer', owner: PAYOUT, amountMicro: toMicro(1) })).rejects.toThrow('destination is the payout wallet');
    expect(signer.wouldSend).toHaveLength(0);
    await signer.sign({ kind: 'transfer', owner: DEST, amountMicro: toMicro(100) });
    await expect(signer.sign({ kind: 'transfer', owner: DEST, amountMicro: toMicro(51) })).rejects.toThrow('over the daily limit for this wallet');
    expect(signer.wouldSend).toHaveLength(1);
  });
});

describe('weight budget', () => {
  it('keeps each lane inside its share of the 1200 a minute, with room held back for the scan and the accounts near the trigger', async () => {
    const clock = new FakeClock();
    const limiter = new WeightLimiter(clock);
    expect(DEFAULT_BUDGETS).toEqual({ state: 950, ledger: 100, misc: 50 });
    // Ordinary account reads stop at 60% of the 950 state budget…
    let taken = 0;
    while (limiter.has('state', 5)) {
      await limiter.take('state', 5);
      taken += 5;
    }
    expect(taken).toBe(570);
    // …and the scan and the accounts near the trigger can use the rest.
    while (limiter.has('critical', 5)) {
      await limiter.take('critical', 5);
      taken += 5;
    }
    expect(taken).toBe(950);
    expect(limiter.has('critical', 5)).toBe(false);

    // History and everything else have their own budgets.
    for (let i = 0; i < 50; i++) await limiter.take('ledger', 2);
    expect(limiter.has('ledger', 2)).toBe(false);
    for (let i = 0; i < 50; i++) await limiter.take('misc', 1);
    expect(limiter.has('misc', 1)).toBe(false);
    expect(limiter.used()).toBe(1100);
    expect(limiter.used()).toBeLessThanOrEqual(1200 - 100);

    // The window slides.
    clock.advance(60_001);
    expect(limiter.used()).toBe(0);
    expect(limiter.has('state', 5)).toBe(true);
    limiter.stop();
  });

  it('halves every budget for a minute after a 429', async () => {
    const clock = new FakeClock();
    const limiter = new WeightLimiter(clock);
    limiter.penalize();
    expect(limiter.penalized()).toBe(true);
    let taken = 0;
    while (limiter.has('state', 5)) {
      await limiter.take('state', 5);
      taken += 5;
    }
    expect(taken).toBe(285);
    while (limiter.has('critical', 5)) {
      await limiter.take('critical', 5);
      taken += 5;
    }
    expect(taken).toBe(475);
    for (let i = 0; i < 25; i++) await limiter.take('ledger', 2);
    expect(limiter.has('ledger', 2)).toBe(false);
    clock.advance(60_001);
    expect(limiter.penalized()).toBe(false);
    expect(limiter.has('ledger', 2)).toBe(true);
    limiter.stop();
  });

  it('makes a request wait for budget, serving urgent ones first', async () => {
    const clock = new FakeClock();
    const limiter = new WeightLimiter(clock, { state: 10, ledger: 10, misc: 10 });
    await limiter.take('critical', 10);
    const order: string[] = [];
    const slow = limiter.take('state', 2).then(() => order.push('state'));
    const urgent = limiter.take('critical', 2).then(() => order.push('critical'));
    await new Promise((r) => setTimeout(r, 300));
    expect(order).toEqual([]);
    clock.advance(60_001);
    await Promise.all([slow, urgent]);
    expect(order).toEqual(['critical', 'state']);
    limiter.stop();
  });
});

describe('what the venue charges', () => {
  it('every read is charged its weight, in the lane it was asked on, whether or not it succeeds', async () => {
    const clock = new FakeClock();
    const venue = new FakeVenue(clock, BROKER);
    venue.open(DEST, { balance: 100, positions: [{ symbol: 'PERP_BTC_USDC', qty: 0.01, entryPx: 60_000 }] });
    // What the keeper assumes of Orderly: 20 for every position at once, 5 for one account, 2 for a market's liquidations.
    expect(VENUE_WEIGHT).toEqual({ scan: 20, account: 5, liquidations: 2, markets: 1, marks: 1 });

    expect(await venue.positions({ lane: 'critical' })).toHaveLength(1);
    expect((await venue.account(DEST, { lane: 'state' })).exists).toBe(true);
    await venue.account(DEST, { lane: 'critical' });
    await venue.liquidations('PERP_BTC_USDC', 0, { lane: 'ledger' });
    await venue.markets();
    await venue.marks();
    // Asked of the venue's own chain, not of its rate-limited API.
    await venue.depositCredited(venue.accountId(DEST), '1');
    expect(venue.reads.map((r) => [r.method, r.lane])).toEqual([
      ['positions', 'critical'],
      ['account', 'state'],
      ['account', 'critical'],
      ['liquidations', 'ledger'],
      ['markets', 'misc'],
      ['marks', 'misc'],
      ['depositCredited', 'misc'],
    ]);
    expect(venue.weightPerMin()).toBe(20 + 5 + 5 + 2 + 1 + 1);

    // A read that fails was still made, and still counts.
    venue.failNext('account', new Error('HTTP 502'));
    await expect(venue.account(DEST, { lane: 'state' })).rejects.toThrow(/HTTP 502/);
    expect(venue.weightPerMin()).toBe(39);
    clock.advance(60_001);
    expect(venue.weightPerMin()).toBe(0);
    venue.close();
  });

  it('a scan every five seconds leaves ordinary reads 330 a minute and accounts near the trigger 380 more', async () => {
    const clock = new FakeClock();
    const venue = new FakeVenue(clock, BROKER);
    venue.open(DEST, { balance: 100 });
    for (let i = 0; i < 12; i++) await venue.positions({ lane: 'critical' });
    expect(venue.weightPerMin()).toBe(240);

    let ordinary = 0;
    while (venue.hasBudget('state', VENUE_WEIGHT.account)) {
      await venue.account(DEST, { lane: 'state' });
      ordinary++;
    }
    expect(ordinary).toBe(66);
    let urgent = 0;
    while (venue.hasBudget('critical', VENUE_WEIGHT.account)) {
      await venue.account(DEST, { lane: 'critical' });
      urgent++;
    }
    expect(urgent).toBe(76);
    expect(venue.weightPerMin()).toBe(950);
    // History is on a budget of its own: fifty reads of a market's liquidations a minute.
    expect(venue.hasBudget('ledger', VENUE_WEIGHT.liquidations)).toBe(true);
    for (let i = 0; i < 50; i++) await venue.liquidations('PERP_BTC_USDC', 0, { lane: 'ledger' });
    expect(venue.hasBudget('ledger', VENUE_WEIGHT.liquidations)).toBe(false);
    venue.close();
  });
});

describe('price stream', () => {
  /** A socket that only does what the test tells it to: closing it produces no event, as a dead one does not. */
  class FakeSocket extends EventTarget {
    static readonly OPEN = 1;
    static made: FakeSocket[] = [];
    readyState = 0;
    closeCalls = 0;
    readonly sent: string[] = [];
    readonly url: string;
    constructor(url: string) {
      super();
      this.url = url;
      FakeSocket.made.push(this);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      this.closeCalls++;
    }
    opens(): void {
      this.readyState = FakeSocket.OPEN;
      this.dispatchEvent(new Event('open'));
    }
    says(message: unknown): void {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    }
    prices(marks: Record<string, number>): void {
      this.says({ topic: 'markprices', data: Object.entries(marks).map(([symbol, price]) => ({ symbol, price })) });
    }
  }

  const SUBSCRIBE = { id: 'marks', event: 'subscribe', topic: 'markprices' };
  /** How a venue's adapter reads its price topic. The stream itself knows no venue: this is handed to it. */
  const parse = (message: unknown): Record<string, number> | null => {
    const m = message as { topic?: unknown; data?: unknown };
    if (m.topic !== 'markprices' || !Array.isArray(m.data)) return null;
    const out: Record<string, number> = {};
    for (const row of m.data as { symbol?: unknown; price?: unknown }[]) {
      if (typeof row.symbol === 'string' && typeof row.price === 'number' && row.price > 0) out[row.symbol] = row.price;
    }
    return out;
  };

  const make = () => {
    FakeSocket.made = [];
    const clock = new FakeClock();
    const stream = new PriceStream({
      url: 'wss://venue.invalid/ws',
      clock,
      log: silentLogger,
      subscribe: SUBSCRIBE,
      ping: { event: 'ping' },
      parse,
      wsImpl: FakeSocket as unknown as typeof WebSocket,
    });
    const seen: Record<string, number>[] = [];
    stream.subscribe((marks) => seen.push(marks));
    return { clock, stream, seen };
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('replaces a stream that goes quiet without ever closing', () => {
    vi.useFakeTimers();
    const { clock, stream, seen } = make();
    const first = FakeSocket.made[0]!;
    expect(first.url).toBe('wss://venue.invalid/ws');
    first.opens();
    expect(first.sent.map((s) => JSON.parse(s) as unknown)).toEqual([SUBSCRIBE]);
    first.prices({ PERP_BTC_USDC: 60_000 });
    expect(seen).toEqual([{ PERP_BTC_USDC: 60_000 }]);

    // Quiet for as long as is allowed. The socket still answers pings, but a pong is not a price,
    // and neither is a message of the price topic with nothing usable in it.
    clock.advance(WS_QUIET_MS);
    first.says({ event: 'pong' });
    first.prices({});
    first.dispatchEvent(new MessageEvent('message', { data: 'not json' }));
    stream.checkStream();
    expect(first.closeCalls).toBe(0);
    expect(FakeSocket.made).toHaveLength(1);
    expect(seen).toHaveLength(1);

    // A moment longer, with no close and no error from the socket: it is given up on and replaced.
    clock.advance(1);
    stream.checkStream();
    expect(first.closeCalls).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(2);

    const second = FakeSocket.made[1]!;
    second.opens();
    second.prices({ PERP_BTC_USDC: 60_100 });
    // Whatever the old socket still had on the way is not passed on.
    first.prices({ PERP_BTC_USDC: 1 });
    expect(seen).toEqual([{ PERP_BTC_USDC: 60_000 }, { PERP_BTC_USDC: 60_100 }]);
    // And the working stream is left alone.
    stream.checkStream();
    expect(FakeSocket.made).toHaveLength(2);
    stream.close();
  });

  it('gives up on a socket that never opens, and waits longer each time until prices arrive', () => {
    vi.useFakeTimers();
    const { clock, stream, seen } = make();

    // The first socket never opens.
    clock.advance(WS_QUIET_MS + 1);
    stream.checkStream();
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(2);

    // The second opens and delivers nothing: opening proves nothing, so the next wait is twice as long.
    FakeSocket.made[1]!.opens();
    clock.advance(WS_QUIET_MS + 1);
    stream.checkStream();
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(3);

    // The third delivers prices, which puts the wait back to its shortest.
    const third = FakeSocket.made[2]!;
    third.opens();
    third.prices({ PERP_ETH_USDC: 2_100.5 });
    expect(seen).toEqual([{ PERP_ETH_USDC: 2_100.5 }]);
    third.dispatchEvent(new Event('close'));
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(4);

    // Closed for good: nothing is opened again.
    stream.close();
    clock.advance(WS_QUIET_MS + 1);
    stream.checkStream();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.made).toHaveLength(4);
  });
});

describe('token feed', () => {
  interface FeedFixture {
    mint: string;
    pool: string;
    search: Record<string, unknown>[];
    poolBody: Record<string, unknown>;
    ohlcv: { data: { close: number }[] };
    unknownPool: { status: number; body: unknown };
  }
  const F = fixture<FeedFixture>('token-feed-mainnet.json');
  const DEAD = 'dead' as const;
  type Answer = Reply | typeof DEAD;
  /** A feed whose two sources answer what the test says. With nothing said, both answer what they really answered. */
  const make = (routes: { search?: Answer; pool?: Answer; ohlcv?: Answer } = {}, pool: string | null = F.pool) => {
    const clock = new FakeClock();
    const say = (a: Answer): Reply => {
      if (a === DEAD) throw new Error('connect ECONNREFUSED');
      return a;
    };
    const net = http((req) => {
      const u = new URL(req.url);
      if (u.host === 'api.jup.ag' && u.pathname === '/tokens/v2/search' && u.searchParams.get('query') === F.mint) return say(routes.search ?? { body: F.search });
      if (u.host === 'damm-v2.datapi.meteora.ag' && u.pathname === `/pools/${F.pool}`) return say(routes.pool ?? { body: F.poolBody });
      if (u.host === 'damm-v2.datapi.meteora.ag' && u.pathname === `/pools/${F.pool}/ohlcv`) return say(routes.ohlcv ?? { body: F.ohlcv });
      throw new Error(`a request nobody expected: ${req.url}`);
    });
    const jupiter = new JupiterApi({ clock, log: silentLogger, fetch: net.fetch, sleep: async (ms) => void clock.advance(ms) });
    return { feed: new LiveTokenFeed({ mint: F.mint, pool, jupiter, fetch: net.fetch, clock, log: silentLogger }), net, clock };
  };

  it("reads the token's facts from Jupiter and from our own pool on Meteora", async () => {
    const { feed, net } = make();
    expect(await feed.facts()).toEqual({
      address: F.mint,
      name: 'Retarded Bitcoin',
      symbol: 'BITGOIN',
      priceUsd: 2181.9712449581843,
      marketCapUsd: 45817.643153580546,
      // What sits in our pool and what traded in it: Meteora's figures, not Jupiter's across every pool.
      liquidityUsd: 14200.102773283164,
      volume24hUsd: 57315.81332692744,
      change24hPct: 18.43259985615315,
      holders: 740,
      // 3%, as the pool itself is set up.
      feeBps: 300,
    });
    // Two requests, neither with a key, and no address in any case but its own.
    expect(net.asked.map((a) => a.url)).toEqual([`https://api.jup.ag/tokens/v2/search?query=${F.mint}`, `https://damm-v2.datapi.meteora.ag/pools/${F.pool}`]);
  });

  it('a source that is down costs a few figures, and only both being down is an error', async () => {
    // Jupiter down: Meteora knows the name, the price and the holders. The day's change is Jupiter's alone.
    const noJupiter = await make({ search: DEAD }).feed.facts();
    expect(noJupiter).toMatchObject({ name: 'Retarded Bitcoin', symbol: 'BITGOIN', priceUsd: 2181.9712449581843, marketCapUsd: 45817.643153580546, holders: 740, change24hPct: null, feeBps: 300 });
    // Meteora does not know the pool: Jupiter's liquidity and volume across every pool stand in, and the fee is not known.
    const noMeteora = await make({ pool: F.unknownPool }).feed.facts();
    expect(noMeteora).toMatchObject({ priceUsd: 2181.9712449581843, liquidityUsd: 12026.568476073558, feeBps: null });
    expect(noMeteora.volume24hUsd).toBeCloseTo(70072.99980645516, 6);
    // No pool configured: Meteora is not asked at all.
    const bare = make({}, null);
    expect(await bare.feed.facts()).toMatchObject({ symbol: 'BITGOIN', liquidityUsd: 12026.568476073558, feeBps: null });
    expect(bare.net.asked).toHaveLength(1);
    // A search answers with look-alikes too. A row that is not exactly our mint is not ours.
    const lookAlike = [{ ...F.search[0], id: addr(0x5ca) }];
    expect(await make({ search: { body: lookAlike } }).feed.facts()).toMatchObject({ name: 'Retarded Bitcoin', change24hPct: null });
    await expect(make({ search: { body: lookAlike } }, null).feed.facts()).rejects.toThrow(/neither Jupiter nor Meteora lists the token/);
    // A pool that is some other token's shows none of its figures as ours.
    const wrongPool = { ...F.poolBody, token_x: { ...(F.poolBody['token_x'] as object), address: addr(0x5cb) } };
    expect(await make({ pool: { body: wrongPool } }).feed.facts()).toMatchObject({ liquidityUsd: 12026.568476073558, feeBps: null });
    // Nothing answers: there is nothing to show, and the caller keeps what it had.
    await expect(make({ search: DEAD, pool: DEAD }).feed.facts()).rejects.toThrow(/Jupiter[\s\S]*Meteora/);
    await expect(make({ search: { status: 500, body: 'oops' }, pool: { status: 502, body: '' } }).feed.facts()).rejects.toThrow(/HTTP 500[\s\S]*HTTP 502/);
  });

  it("averages the day's hourly closes, in dollars at the SOL price the pool came with", async () => {
    const { feed, net, clock } = make();
    const closes = F.ohlcv.data.map((c) => c.close);
    const solUsd = (F.poolBody['token_y'] as { price: number }).price;
    expect(closes).toHaveLength(25);
    expect(await feed.avgPrice24h()).toBeCloseTo((closes.reduce((a, b) => a + b, 0) / closes.length) * solUsd, 9);
    // The candles are priced in SOL, so the pool is read first for SOL's price; then exactly the last 24 hours are asked for.
    const end = Math.floor(clock.now() / 1000);
    expect(net.asked.map((a) => a.url)).toEqual([
      `https://damm-v2.datapi.meteora.ag/pools/${F.pool}`,
      `https://damm-v2.datapi.meteora.ag/pools/${F.pool}/ohlcv?timeframe=1h&start_time=${end - 86_400}&end_time=${end}`,
    ]);
    // A SOL price read a moment ago with the facts is used again.
    const again = make();
    await again.feed.facts();
    await again.feed.avgPrice24h();
    expect(again.net.asked.filter((a) => a.url.endsWith(F.pool))).toHaveLength(1);
    // Broken candles are left out; no candles, or no pool, is no average.
    const some = { data: [{ close: 2 }, { close: 'broken' }, { close: 0 }, { close: 4 }] };
    expect(await make({ ohlcv: { body: some } }).feed.avgPrice24h()).toBeCloseTo(3 * solUsd, 9);
    expect(await make({ ohlcv: { body: { data: [] } } }).feed.avgPrice24h()).toBeNull();
    expect(await make({}, null).feed.avgPrice24h()).toBeNull();
    await expect(make({ ohlcv: { body: { nothing: true } } }).feed.avgPrice24h()).rejects.toThrow(/no list of candles/);
  });
});

describe('marks feed', () => {
  it('tops a slow stream up from REST, and goes stale only when neither delivers', async () => {
    const clock = new FakeClock();
    const venue = new FakeVenue(clock, BROKER);
    const feed = new MarksFeed(venue, clock, silentLogger);
    const restReads = (): number => venue.reads.filter((r) => r.method === 'marks').length;
    expect(feed.isStale()).toBe(true);
    expect(feed.ageMs()).toBe(Number.POSITIVE_INFINITY);

    feed.start(false);
    let updates = 0;
    const off = feed.onUpdate(() => updates++);
    venue.setMarks({ PERP_BTC_USDC: 60_000 });
    expect(feed.get()).toEqual({ PERP_BTC_USDC: 60_000 });
    expect(feed.isStale()).toBe(false);
    expect(updates).toBe(1);

    // The stream spoke a moment ago: no REST call is made.
    clock.advance(STREAM_SLOW_MS);
    await feed.fallbackTick();
    expect(restReads()).toBe(0);

    // The stream is slow: the same prices are fetched over REST, and they count as fresh.
    clock.advance(1);
    venue.setMarks({ PERP_BTC_USDC: 61_000 }, false); // the price moved but the stream said nothing
    await feed.fallbackTick();
    expect(feed.get()).toEqual({ PERP_BTC_USDC: 61_000 });
    expect(feed.ageMs()).toBe(0);
    expect(updates).toBe(2);

    // REST is polled every few seconds, not on every tick.
    await feed.fallbackTick();
    clock.advance(1_000);
    await feed.fallbackTick();
    expect(restReads()).toBe(1);
    clock.advance(2_500);
    await feed.fallbackTick();
    expect(restReads()).toBe(2);

    // The stream has now been silent past the limit, but REST is delivering: the feed is not stale.
    clock.advance(MARKS_STALE_MS);
    await feed.fallbackTick();
    expect(feed.streamQuiet()).toBe(true);
    expect(feed.isStale()).toBe(false);

    // REST fails as well. A failing poll is survived, and once nothing has arrived from
    // either source for long enough the feed is stale: this is what holds transfers.
    clock.advance(4_000);
    venue.failNext('marks', new Error('down'));
    await feed.fallbackTick();
    expect(feed.get()).toEqual({ PERP_BTC_USDC: 61_000 });
    expect(feed.isStale()).toBe(false);
    clock.advance(MARKS_STALE_MS - 4_000 + 1);
    expect(feed.isStale()).toBe(true);

    venue.publishMarks();
    expect(feed.isStale()).toBe(false);
    expect(feed.streamQuiet()).toBe(false);
    off();
    feed.stop();
    venue.setMarks({ PERP_BTC_USDC: 1 });
    expect(feed.get()).toEqual({ PERP_BTC_USDC: 61_000 });
    // One push, three REST answers, and the push that brought the stream back.
    expect(updates).toBe(5);
    // The price poll is on the budget for everything else: it never takes from the reads of accounts.
    expect(venue.reads.filter((r) => r.method === 'marks').every((r) => r.lane === 'misc')).toBe(true);
    venue.close();
  });

  it('an answer with no prices proves nothing, and a market missing from an answer keeps its last price', async () => {
    const clock = new FakeClock();
    let push: (marks: Record<string, number>) => void = () => undefined;
    let rest: Record<string, number> = {};
    // A venue that says exactly what the test tells it to, on the stream and over REST.
    const notAsked = async (): Promise<never> => {
      throw new Error('not part of this test');
    };
    const venue: Venue = {
      accountId: (owner) => orderlyAccountId(owner, BROKER),
      markets: notAsked,
      positions: notAsked,
      account: notAsked,
      liquidations: notAsked,
      depositCredited: notAsked,
      weightPerMin: () => 0,
      hasBudget: () => true,
      close: () => undefined,
      subscribeMarks: (on) => {
        push = on;
        return () => undefined;
      },
      marks: async () => rest,
    };
    const feed = new MarksFeed(venue, clock, silentLogger);
    feed.start(false);
    let updates = 0;
    feed.onUpdate(() => updates++);

    // Nothing in the push, nothing in the answer: the venue has not been heard from.
    push({});
    await feed.fallbackTick();
    expect(feed.get()).toEqual({});
    expect(feed.isStale()).toBe(true);
    expect(feed.ageMs()).toBe(Number.POSITIVE_INFINITY);
    expect(updates).toBe(0);

    push({ PERP_BTC_USDC: 60_000, PERP_SOL_USDC: 100 });
    expect(feed.isStale()).toBe(false);
    expect(updates).toBe(1);

    // An answer that names one market moves that market and leaves the other where it was.
    clock.advance(STREAM_SLOW_MS + 1);
    rest = { PERP_SOL_USDC: 99 };
    await feed.fallbackTick();
    expect(feed.get()).toEqual({ PERP_BTC_USDC: 60_000, PERP_SOL_USDC: 99 });
    expect(feed.ageMs()).toBe(0);
    expect(updates).toBe(2);

    // An empty answer afterwards neither wipes the prices in hand nor makes them look fresh.
    clock.advance(STREAM_SLOW_MS + 1);
    rest = {};
    await feed.fallbackTick();
    push({});
    expect(feed.get()).toEqual({ PERP_BTC_USDC: 60_000, PERP_SOL_USDC: 99 });
    expect(feed.ageMs()).toBe(STREAM_SLOW_MS + 1);
    expect(updates).toBe(2);
    clock.advance(MARKS_STALE_MS);
    expect(feed.isStale()).toBe(true);
    feed.stop();
  });
});
