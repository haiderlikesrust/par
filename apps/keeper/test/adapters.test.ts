import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { usdSend as sdkUsdSend } from '@nktkas/hyperliquid/api/exchange';
import { toMicro } from '@parry/shared';
import { hashTypedData, type Hex, type LocalAccount } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DryRunSigner } from '../src/adapters/dryrun-signer';
import { FakeClock } from '../src/adapters/fake/clock';
import { FakeExchange } from '../src/adapters/fake/exchange';
import { HyperliquidExchange, RateLimitedError, WS_QUIET_MS, WeightLimiter } from '../src/adapters/live/hyperliquid';
import { MontraFeed } from '../src/adapters/live/montra';
import { LiveSigner, buildUsdSendAction, splitSignature, usdSendTypedData } from '../src/adapters/live/signer';
import { loadConfig } from '../src/config';
import { MIDS_STALE_MS, MidsFeed, STREAM_SLOW_MS } from '../src/core/mids';
import { silentLogger } from '../src/log';
import { addr } from './helpers';

/** A 65-byte signature that is obviously not one: no key is involved anywhere in these tests. */
const DUMMY_SIGNATURE = `0x${'11'.repeat(32)}${'22'.repeat(32)}1b` as Hex;
const PAYOUT = addr(0xa11ce);
const DEST = '0xAbCdEf0123456789aBcDeF0123456789abcdef01';

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('usdSend payload', () => {
  it('formats the action exactly as the exchange expects', () => {
    const action = buildUsdSendAction({ network: 'mainnet', signatureChainId: '0xa4b1', destination: DEST, amountMicro: toMicro(12.34), nonce: 1_800_000_000_123 });
    expect(action).toEqual({
      type: 'usdSend',
      signatureChainId: '0xa4b1',
      hyperliquidChain: 'Mainnet',
      destination: DEST.toLowerCase(),
      amount: '12.34',
      time: 1_800_000_000_123,
    });
    expect(buildUsdSendAction({ network: 'testnet', signatureChainId: '0x66eee', destination: DEST, amountMicro: 5_000_000, nonce: 1 }).hyperliquidChain).toBe('Testnet');
    expect(buildUsdSendAction({ network: 'mainnet', signatureChainId: '0xa4b1', destination: DEST, amountMicro: 1, nonce: 1 }).amount).toBe('0.000001');
    expect(() => buildUsdSendAction({ network: 'mainnet', signatureChainId: '0xa4b1', destination: '0x123', amountMicro: 1, nonce: 1 })).toThrow(/destination/);
    expect(() => buildUsdSendAction({ network: 'mainnet', signatureChainId: '0xa4b1', destination: DEST, amountMicro: 1.5, nonce: 1 })).toThrow();
    expect(() => buildUsdSendAction({ network: 'mainnet', signatureChainId: '0xa4b1', destination: DEST, amountMicro: 1, nonce: 0 })).toThrow(/nonce/);
  });

  it('builds the EIP-712 payload the brief specifies', () => {
    const typed = usdSendTypedData(
      buildUsdSendAction({ network: 'mainnet', signatureChainId: '0xa4b1', destination: DEST, amountMicro: toMicro(12.34), nonce: 1_800_000_000_123 }),
    );
    expect(typed.domain).toEqual({
      name: 'HyperliquidSignTransaction',
      version: '1',
      chainId: 42161,
      verifyingContract: '0x0000000000000000000000000000000000000000',
    });
    expect(typed.primaryType).toBe('HyperliquidTransaction:UsdSend');
    expect(typed.types['HyperliquidTransaction:UsdSend']).toEqual([
      { name: 'hyperliquidChain', type: 'string' },
      { name: 'destination', type: 'string' },
      { name: 'amount', type: 'string' },
      { name: 'time', type: 'uint64' },
    ]);
    expect(typed.message).toEqual({ hyperliquidChain: 'Mainnet', destination: DEST.toLowerCase(), amount: '12.34', time: 1_800_000_000_123n });
  });

  it('matches the SDK byte for byte: same request body, same EIP-712 digest', async () => {
    for (const net of ['mainnet', 'testnet'] as const) {
      const nonce = 1_800_000_000_123;
      // What the SDK itself would sign and post, captured with a wallet and a transport that do neither.
      const captured: { typed?: Parameters<typeof hashTypedData>[0]; body?: { action: unknown; nonce: unknown; signature: unknown } } = {};
      const wallet = {
        address: PAYOUT,
        signTypedData: async (args: unknown): Promise<Hex> => {
          captured.typed = args as Parameters<typeof hashTypedData>[0];
          return DUMMY_SIGNATURE;
        },
      };
      const transport = {
        isTestnet: net === 'testnet',
        request: async (endpoint: string, payload: unknown): Promise<unknown> => {
          expect(endpoint).toBe('exchange');
          captured.body = payload as { action: unknown; nonce: unknown; signature: unknown };
          return { status: 'ok', response: { type: 'default' } };
        },
      };
      await sdkUsdSend(
        { transport, wallet, signatureChainId: '0xa4b1', nonceManager: () => nonce } as unknown as Parameters<typeof sdkUsdSend>[0],
        { destination: DEST as Hex, amount: '12.34' },
      );
      const { typed: sdkTyped, body: sent } = captured;
      if (!sdkTyped || !sent) throw new Error('the SDK did not sign or send');

      const action = buildUsdSendAction({ network: net, signatureChainId: '0xa4b1', destination: DEST, amountMicro: toMicro(12.34), nonce });
      expect(action).toEqual(sent.action);
      expect(JSON.stringify(action)).toBe(JSON.stringify(sent.action));
      expect(sent.nonce).toBe(nonce);
      expect(splitSignature(DUMMY_SIGNATURE)).toEqual(sent.signature);
      expect(hashTypedData(usdSendTypedData(action))).toBe(hashTypedData(sdkTyped));
    }
  });

  it('splits a signature into r, s, v', () => {
    expect(splitSignature(DUMMY_SIGNATURE)).toEqual({ r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 });
    expect(splitSignature(`0x${'11'.repeat(32)}${'22'.repeat(32)}01` as Hex).v).toBe(28);
    expect(() => splitSignature('0x1234')).toThrow();
  });
});

describe('live signer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parry-signer-'));
  const killFile = join(dir, 'KILL');
  afterEach(() => rmSync(killFile, { force: true }));

  /** A stand-in for viem's account object that signs nothing. */
  const account = { address: PAYOUT, signTypedData: async () => DUMMY_SIGNATURE } as unknown as LocalAccount;
  const make = (fetchImpl: typeof fetch, limits = { maxSendMicro: toMicro(1000), maxDestDailyMicro: toMicro(3000), maxGlobalDailyMicro: toMicro(1500) }) =>
    new LiveSigner({ account, network: 'mainnet', apiUrl: 'https://hl.invalid', signatureChainId: '0xa4b1', limits, killFile, log: silentLogger, fetchImpl });
  const req = { destination: DEST, amountMicro: toMicro(12.34), nonce: Date.now() };

  it('posts {action, nonce, signature} to /exchange and reads the answer', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const signer = make(async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return jsonResponse({ status: 'ok', response: { type: 'default' } });
    });
    expect(signer.address).toBe(PAYOUT);
    expect(signer.dryRun).toBe(false);
    expect(await signer.usdSend(req)).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://hl.invalid/exchange');
    expect(calls[0]?.body).toEqual({
      action: { type: 'usdSend', signatureChainId: '0xa4b1', hyperliquidChain: 'Mainnet', destination: DEST.toLowerCase(), amount: '12.34', time: req.nonce },
      nonce: req.nonce,
      signature: splitSignature(DUMMY_SIGNATURE),
    });
  });

  it('tells a definite refusal from an unknown outcome', async () => {
    const answer = async (res: () => Promise<Response>) => make(res as typeof fetch).usdSend({ ...req, nonce: req.nonce + Math.floor(Math.random() * 1e6) });
    expect(await answer(async () => jsonResponse({ status: 'err', response: 'Insufficient balance for withdrawal' }))).toEqual({
      ok: false,
      error: 'Insufficient balance for withdrawal',
      definite: true,
    });
    expect(await answer(async () => jsonResponse({ error: 'bad' }, 422))).toMatchObject({ ok: false, definite: true });
    // Anything that leaves room for the exchange having taken it is not definite.
    expect(await answer(async () => jsonResponse({}, 500))).toMatchObject({ ok: false, definite: false });
    expect(await answer(async () => jsonResponse({}, 429))).toMatchObject({ ok: false, definite: false });
    expect(await answer(async () => new Response('<html>gateway</html>', { status: 200 }))).toMatchObject({ ok: false, definite: false });
    expect(await answer(async () => jsonResponse({ unexpected: true }))).toMatchObject({ ok: false, definite: false });
    expect(
      await answer(async () => {
        throw new Error('socket hang up');
      }),
    ).toEqual({ ok: false, error: 'socket hang up', definite: false });
  });

  it('refuses on its own limits and on the kill file without touching the network', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: 'ok' }));
    const signer = make(fetchImpl as unknown as typeof fetch);
    expect(await signer.usdSend({ ...req, amountMicro: toMicro(1000.01) })).toMatchObject({ ok: false, definite: true });
    expect(await signer.usdSend({ ...req, amountMicro: 0 })).toMatchObject({ ok: false, definite: true });
    expect(await signer.usdSend({ ...req, destination: PAYOUT })).toMatchObject({ ok: false, definite: true });
    expect(await signer.usdSend({ ...req, destination: 'nonsense' })).toMatchObject({ ok: false, definite: true });
    writeFileSync(killFile, '');
    expect(await signer.usdSend(req)).toEqual({ ok: false, error: 'kill file present', definite: true });
    expect(fetchImpl).not.toHaveBeenCalled();
    rmSync(killFile);

    // A rolling day's total, counted once per nonce: a retry of the same transfer is not new spending.
    expect(await signer.usdSend({ ...req, amountMicro: toMicro(1000), nonce: req.nonce + 1 })).toEqual({ ok: true });
    expect(await signer.usdSend({ ...req, amountMicro: toMicro(1000), nonce: req.nonce + 1 })).toEqual({ ok: true });
    expect(await signer.usdSend({ ...req, amountMicro: toMicro(600), nonce: req.nonce + 2 })).toMatchObject({ ok: false, error: 'over the daily limit', definite: true });
    expect(await signer.usdSend({ ...req, amountMicro: toMicro(500), nonce: req.nonce + 3 })).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('is only ever built in live mode, from the environment, and takes the key out of it', () => {
    const demo = loadConfig({ KEEPER_MODE: 'demo' });
    expect(() => LiveSigner.fromEnv(demo, silentLogger, {})).toThrow(/live mode/);

    const live = loadConfig({
      KEEPER_MODE: 'live',
      TOKEN_ADDRESS: addr(1),
      PAYOUT_ADDRESS: PAYOUT,
      PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key',
    });
    // The config object never carries the key.
    expect(JSON.stringify(live)).not.toContain('placeholder-not-a-key');
    const env: NodeJS.ProcessEnv = { PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(() => LiveSigner.fromEnv(live, silentLogger, env)).toThrow(/32-byte hex key/);
    expect(env['PAYOUT_PRIVATE_KEY']).toBeUndefined();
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
      expect(await signer.usdSend({ destination: DEST, amountMicro: toMicro(50), nonce: 123 })).toEqual({ ok: true });
      expect(signer.wouldSend).toHaveLength(1);
      expect(signer.wouldSend[0]).toMatchObject({ destination: DEST, amountMicro: toMicro(50), nonce: 123 });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('weight budget', () => {
  it('keeps each lane inside its share of the 1200 a minute, with room held back for urgent wallets', async () => {
    const clock = new FakeClock();
    const limiter = new WeightLimiter(clock);
    // Ordinary polling stops at 85% of the 700 state budget…
    let taken = 0;
    while (limiter.has('state', 2)) {
      await limiter.take('state', 2);
      taken += 2;
    }
    expect(taken).toBe(594);
    // …and urgent wallets can use the rest.
    while (limiter.has('critical', 2)) {
      await limiter.take('critical', 2);
      taken += 2;
    }
    expect(taken).toBe(700);
    expect(limiter.has('critical', 2)).toBe(false);

    // Ledger and misc have their own budgets.
    for (let i = 0; i < 10; i++) await limiter.take('ledger', 20);
    expect(limiter.has('ledger', 20)).toBe(false);
    for (let i = 0; i < 5; i++) await limiter.take('misc', 20);
    expect(limiter.has('misc', 2)).toBe(false);
    expect(limiter.used()).toBe(1000);
    expect(limiter.used()).toBeLessThanOrEqual(1200 - 200);

    // The window slides.
    clock.advance(60_001);
    expect(limiter.used()).toBe(0);
    expect(limiter.has('state', 2)).toBe(true);
    limiter.stop();
  });

  it('halves every budget for a minute after a 429', async () => {
    const clock = new FakeClock();
    const limiter = new WeightLimiter(clock);
    limiter.penalize();
    expect(limiter.penalized()).toBe(true);
    let taken = 0;
    while (limiter.has('critical', 2)) {
      await limiter.take('critical', 2);
      taken += 2;
    }
    expect(taken).toBe(350);
    for (let i = 0; i < 5; i++) await limiter.take('ledger', 20);
    expect(limiter.has('ledger', 20)).toBe(false);
    clock.advance(60_001);
    expect(limiter.penalized()).toBe(false);
    expect(limiter.has('ledger', 20)).toBe(true);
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

describe('Hyperliquid adapter', () => {
  const state = {
    marginSummary: { accountValue: '0.0', totalNtlPos: '0.0', totalRawUsd: '0.0', totalMarginUsed: '0.0' },
    crossMarginSummary: { accountValue: '0.0', totalNtlPos: '0.0', totalRawUsd: '0.0', totalMarginUsed: '0.0' },
    crossMaintenanceMarginUsed: '0.0',
    withdrawable: '0.0',
    assetPositions: [],
    time: 0,
  };

  const make = (handler: (body: Record<string, unknown>) => Response | Promise<Response>) => {
    const clock = new FakeClock();
    const bodies: Record<string, unknown>[] = [];
    const exchange = new HyperliquidExchange({
      apiUrl: 'https://hl.invalid',
      wsUrl: 'wss://hl.invalid/ws',
      clock,
      log: silentLogger,
      fetchImpl: (async (url: unknown, init?: RequestInit) => {
        expect(String(url)).toBe('https://hl.invalid/info');
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        return handler(body);
      }) as typeof fetch,
    });
    return { clock, exchange, bodies };
  };

  it('asks the info endpoint the documented questions and accounts for their weight', async () => {
    const user = addr(7);
    const { exchange, bodies, clock } = make((body) => {
      switch (body['type']) {
        case 'clearinghouseState':
          return jsonResponse({ ...state, time: clock.now() - 1_500 });
        case 'spotClearinghouseState':
          return jsonResponse({ balances: [{ coin: 'USDC', token: 0, total: '2439.671631', hold: '0.0', entryNtl: '0.0' }] });
        case 'userAbstraction':
          return jsonResponse('unifiedAccount');
        case 'userNonFundingLedgerUpdates':
          return jsonResponse([{ time: 1, hash: '0xa', delta: { type: 'deposit', usdc: '5.0' } }, 'junk']);
        case 'userFillsByTime':
          return jsonResponse(Array.from({ length: 45 }, (_, i) => ({ coin: 'BTC', px: '1', sz: '1', side: 'A', time: i, dir: 'Open Long', closedPnl: '0', hash: `0x${i}` })));
        case 'allMids':
          return jsonResponse({ BTC: '59579.0', ETH: '2148.5', '@107': '67.9', BAD: 'x' });
        default:
          return jsonResponse({}, 400);
      }
    });

    expect(exchange.serverTimeSkewMs()).toBeNull();
    await exchange.clearinghouseState(user);
    expect(exchange.serverTimeSkewMs()).toBe(1_500);
    expect((await exchange.spotState(user)).balances[0]?.total).toBe('2439.671631');
    expect(await exchange.userAbstraction(user)).toBe('unifiedAccount');
    expect(await exchange.ledgerUpdates(user, 100.7, 200)).toEqual([{ time: 1, hash: '0xa', delta: { type: 'deposit', usdc: '5.0' } }]);
    expect(await exchange.fills(user, 100)).toHaveLength(45);
    expect(await exchange.mids()).toEqual({ BTC: 59579, ETH: 2148.5, '@107': 67.9 });

    expect(bodies).toEqual([
      { type: 'clearinghouseState', user },
      { type: 'spotClearinghouseState', user },
      { type: 'userAbstraction', user },
      { type: 'userNonFundingLedgerUpdates', user, startTime: 100, endTime: 200 },
      { type: 'userFillsByTime', user, startTime: 100 },
      { type: 'allMids' },
    ]);
    // 2 + 2 + 20 + 20 + (20 + 2 for 45 fills) + 2
    expect(exchange.weightPerMin()).toBe(68);
    exchange.close();
  });

  it('halves its budget after a 429 and surfaces other failures', async () => {
    const limited = make(() => jsonResponse({}, 429));
    await expect(limited.exchange.clearinghouseState(addr(7))).rejects.toBeInstanceOf(RateLimitedError);
    expect(limited.exchange.limiter.penalized()).toBe(true);
    limited.exchange.close();

    const broken = make(() => jsonResponse({}, 502));
    await expect(broken.exchange.clearinghouseState(addr(7))).rejects.toThrow(/HTTP 502/);
    broken.exchange.close();

    const odd = make(() => jsonResponse({ nothing: 'useful' }));
    await expect(odd.exchange.clearinghouseState(addr(7))).rejects.toThrow(/unexpected shape/);
    await expect(odd.exchange.userAbstraction(addr(7))).rejects.toThrow(/unexpected shape/);
    await expect(odd.exchange.fills(addr(7), 0)).rejects.toThrow(/unexpected shape/);
    odd.exchange.close();
  });
});

describe('Hyperliquid price stream', () => {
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
    prices(mids: Record<string, string>): void {
      this.says({ channel: 'allMids', data: { mids } });
    }
  }

  const make = () => {
    FakeSocket.made = [];
    const clock = new FakeClock();
    const exchange = new HyperliquidExchange({
      apiUrl: 'https://hl.invalid',
      wsUrl: 'wss://hl.invalid/ws',
      clock,
      log: silentLogger,
      wsImpl: FakeSocket as unknown as typeof WebSocket,
    });
    const seen: Record<string, number>[] = [];
    exchange.subscribeMids((mids) => seen.push(mids));
    return { clock, exchange, seen };
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('replaces a stream that goes quiet without ever closing', () => {
    vi.useFakeTimers();
    const { clock, exchange, seen } = make();
    const first = FakeSocket.made[0]!;
    first.opens();
    expect(first.sent.map((s) => JSON.parse(s) as unknown)).toEqual([{ method: 'subscribe', subscription: { type: 'allMids' } }]);
    first.prices({ BTC: '60000' });
    expect(seen).toEqual([{ BTC: 60000 }]);

    // Quiet for as long as is allowed. The socket still answers pings, but a pong is not a price.
    clock.advance(WS_QUIET_MS);
    first.says({ channel: 'pong' });
    exchange.checkStream();
    expect(first.closeCalls).toBe(0);
    expect(FakeSocket.made).toHaveLength(1);

    // A moment longer, with no close and no error from the socket: it is given up on and replaced.
    clock.advance(1);
    exchange.checkStream();
    expect(first.closeCalls).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(2);

    const second = FakeSocket.made[1]!;
    second.opens();
    second.prices({ BTC: '60100' });
    // Whatever the old socket still had on the way is not passed on.
    first.prices({ BTC: '1' });
    expect(seen).toEqual([{ BTC: 60000 }, { BTC: 60100 }]);
    // And the working stream is left alone.
    exchange.checkStream();
    expect(FakeSocket.made).toHaveLength(2);
    exchange.close();
  });

  it('gives up on a socket that never opens, and waits longer each time until prices arrive', () => {
    vi.useFakeTimers();
    const { clock, exchange, seen } = make();

    // The first socket never opens.
    clock.advance(WS_QUIET_MS + 1);
    exchange.checkStream();
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(2);

    // The second opens and delivers nothing: opening proves nothing, so the next wait is twice as long.
    FakeSocket.made[1]!.opens();
    clock.advance(WS_QUIET_MS + 1);
    exchange.checkStream();
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(3);

    // The third delivers prices, which puts the wait back to its shortest.
    const third = FakeSocket.made[2]!;
    third.opens();
    third.prices({ ETH: '2100.5' });
    expect(seen).toEqual([{ ETH: 2100.5 }]);
    third.dispatchEvent(new Event('close'));
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.made).toHaveLength(4);

    // Closed for good: nothing is opened again.
    exchange.close();
    clock.advance(WS_QUIET_MS + 1);
    exchange.checkStream();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.made).toHaveLength(4);
  });
});

describe('Montra adapter', () => {
  const token = '0x339648EE6c0cb89676984adb0c1edaeadffc098c';
  const feed = (routes: Record<string, unknown>) =>
    new MontraFeed({
      baseUrl: 'https://montra.invalid/',
      token,
      fetchImpl: (async (url: unknown) => {
        const path = String(url).replace('https://montra.invalid', '');
        return path in routes ? jsonResponse(routes[path]) : jsonResponse({ error: 'not found' }, 404);
      }) as typeof fetch,
    });
  const t = token.toLowerCase();

  it('reads the token card', async () => {
    const card = await feed({
      [`/api/tokens/${t}`]: {
        address: t,
        name: 'Aethr',
        symbol: 'AETHR',
        poolId: '0x2d35ed771b6753c488892df4a1248d2608d0b627f6aed1c198edef5b798ee839',
        supply: '1000000000000000000000000000',
        burned: '3826',
        priceUsd: 0.00005904414269800889,
        marketCapUsd: 59044.142698008895,
        volume24hUsd: 418516.7431499475,
        change24hPct: null,
        holders: 506,
        totalFeePips: 20000,
        recipient: '0xd8e9cb6ac540df3f2cc7430d9e4fde4e7f377c9f',
        launchBlock: 13834875,
        pool: { hook: '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec', totalFeePips: 20000 },
        quote: { address: '0x0000000000000000000000000000000000000000', symbol: 'HYPE', decimals: 18, native: true },
      },
    }).card();
    expect(card).toEqual({
      address: t,
      name: 'Aethr',
      symbol: 'AETHR',
      supply: '1000000000000000000000000000',
      burned: '3826',
      priceUsd: 0.00005904414269800889,
      marketCapUsd: 59044.142698008895,
      volume24hUsd: 418516.7431499475,
      change24hPct: null,
      holders: 506,
      totalFeePips: 20000,
      recipient: '0xd8e9cb6ac540df3f2cc7430d9e4fde4e7f377c9f',
      poolId: '0x2d35ed771b6753c488892df4a1248d2608d0b627f6aed1c198edef5b798ee839',
      hook: '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec',
      launchBlock: 13834875,
      // Paired with native HYPE: the fee collector needs to know, since it only handles that.
      quoteNative: true,
    });
    // A card that does not say what it is paired with is "unknown", never assumed to be HYPE.
    const bare = await feed({ [`/api/tokens/${t}`]: { address: t, name: 'x', symbol: 'X' } }).card();
    expect(bare.quoteNative).toBeNull();
    const erc20 = await feed({ [`/api/tokens/${t}`]: { address: t, quote: { symbol: 'KNTQ', native: false } } }).card();
    expect(erc20.quoteNative).toBe(false);
    await expect(feed({}).card()).rejects.toThrow(/HTTP 404/);
  });

  it('averages hourly closes in USD, lists holders, and collects launchpad contracts', async () => {
    const f = feed({
      [`/api/tokens/${t}/candles?interval=1h&limit=24`]: {
        interval: '1h',
        candles: [
          { t: 1, close: '0.000001', quoteUsd: 60 },
          { t: 2, close: '0.000003', quoteUsd: 70 },
          { t: 3, close: 'broken', quoteUsd: 70 },
        ],
      },
      [`/api/tokens/${t}/holders?limit=200`]: {
        holders: [
          { address: '0x59B7cdea67901cdc1f3514a785f381a3b93927b4', balance: '25804543269641371306462517', pct: 2.58 },
          { address: 'nope', balance: '1' },
          { address: '0x0cb26da1cfa263a2348a6dd4fa2ccc3f5318841c', balance: '1.5' },
        ],
      },
      '/api/config': {
        chainId: 99901,
        contracts: { poolManager: '0xE2E105D3f7209a9da11f83ccf3e7398a753823f1', hooks: ['0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec'], note: 'text', n: 5 },
      },
    });
    expect(await f.avgPrice24h()).toBeCloseTo((0.000001 * 60 + 0.000003 * 70) / 2, 12);
    expect(await f.topHolders(500)).toEqual([{ address: '0x59b7cdea67901cdc1f3514a785f381a3b93927b4', balance: 25804543269641371306462517n }]);
    expect(await f.protocolAddresses()).toEqual(['0xe2e105d3f7209a9da11f83ccf3e7398a753823f1', '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec']);
    expect(await feed({ [`/api/tokens/${t}/candles?interval=1h&limit=24`]: { candles: [] } }).avgPrice24h()).toBeNull();
  });
});

describe('mids feed', () => {
  it('tops a slow stream up from REST, and goes stale only when neither delivers', async () => {
    const clock = new FakeClock();
    const exchange = new FakeExchange(clock);
    const feed = new MidsFeed(exchange, clock, silentLogger);
    expect(feed.isStale()).toBe(true);
    expect(feed.ageMs()).toBe(Number.POSITIVE_INFINITY);

    feed.start(false);
    let updates = 0;
    const off = feed.onUpdate(() => updates++);
    exchange.setMids({ BTC: 60_000 });
    expect(feed.get()).toEqual({ BTC: 60_000 });
    expect(feed.isStale()).toBe(false);
    expect(updates).toBe(1);

    // The stream spoke a moment ago: no REST call is made.
    clock.advance(STREAM_SLOW_MS);
    await feed.fallbackTick();
    expect(exchange.calls.filter((c) => c.method === 'allMids')).toHaveLength(0);

    // The stream is slow (Hyperliquid has pushed prices as rarely as every twelve seconds):
    // the same prices are fetched over REST, and they count as fresh.
    clock.advance(1);
    exchange.setMids({ BTC: 61_000 }, false); // the price moved but the stream said nothing
    await feed.fallbackTick();
    expect(feed.get()).toEqual({ BTC: 61_000 });
    expect(feed.ageMs()).toBe(0);
    expect(updates).toBe(2);

    // REST is polled every few seconds, not on every tick.
    await feed.fallbackTick();
    clock.advance(1_000);
    await feed.fallbackTick();
    expect(exchange.calls.filter((c) => c.method === 'allMids')).toHaveLength(1);
    clock.advance(2_500);
    await feed.fallbackTick();
    expect(exchange.calls.filter((c) => c.method === 'allMids')).toHaveLength(2);

    // The stream has now been silent past the limit, but REST is delivering: the feed is not stale.
    clock.advance(MIDS_STALE_MS);
    await feed.fallbackTick();
    expect(feed.streamQuiet()).toBe(true);
    expect(feed.isStale()).toBe(false);

    // REST fails as well. A failing poll is survived, and once nothing has arrived from
    // either source for long enough the feed is stale: this is what holds transfers.
    clock.advance(4_000);
    exchange.failNext('allMids', new Error('down'));
    await feed.fallbackTick();
    expect(feed.get()).toEqual({ BTC: 61_000 });
    expect(feed.isStale()).toBe(false);
    clock.advance(MIDS_STALE_MS - 4_000 + 1);
    expect(feed.isStale()).toBe(true);

    exchange.publishMids();
    expect(feed.isStale()).toBe(false);
    expect(feed.streamQuiet()).toBe(false);
    off();
    feed.stop();
    exchange.setMids({ BTC: 1 });
    expect(feed.get()).toEqual({ BTC: 61_000 });
    // One push, three REST answers, and the push that brought the stream back.
    expect(updates).toBe(5);
  });
});
