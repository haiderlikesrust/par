import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG } from '@app/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, DEMO_PAYOUT_ADDRESS, loadConfig } from '../src/config';
import { OldDatabaseError, WrongModeError, openDb, openReadOnly } from '../src/db';
import { Housekeeping, LEASE_TTL_MS, LeaseError } from '../src/jobs/housekeeping';
import { silentLogger } from '../src/log';
import { StartError, startKeeper, type KeeperDeps } from '../src/runtime';
import { BURN_ADDRESSES, isAddress } from '../src/util';
import { addr, evmAddr, makeWorld } from './helpers';
import { deadRpc, fixture, http, replay, type Recorded } from './helpers-live';

const dir = mkdtempSync(join(tmpdir(), 'parry-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The token's mint and the payout wallet: Solana addresses, in mixed case as real ones are. */
const TOKEN = addr(0x70);
const PAYOUT = addr(0x71);
/** Our id at the venue. On mainnet there is no default for it. */
const BROKER = 'woofi_pro';
const RPC = 'https://rpc.invalid';

describe('configuration', () => {
  it('defaults to demo, with a database of its own', () => {
    const cfg = loadConfig({});
    expect(cfg).toMatchObject({
      mode: 'demo',
      network: 'mainnet',
      brokerId: 'demo',
      solanaRpcUrl: 'https://api.mainnet-beta.solana.com',
      apiPort: 8787,
      corsOrigins: ['http://localhost:3000'],
      tokenAddress: null,
      payoutAddress: DEMO_PAYOUT_ADDRESS,
      watchlist: [],
      feeReserveSol: 0.1,
      poolAddress: null,
      positionAddress: null,
      resumeOnStart: false,
      resolveSend: null,
    });
    // Nothing that only made sense on the old venue or for an EVM token is left in the settings.
    for (const gone of ['signatureChainId', 'unifiedAccounts', 'hlApiUrl', 'hlWsUrl', 'indexFromBlock', 'indexLagBlocks', 'elysiumRpc', 'poolId', 'hookAddress']) {
      expect(cfg, gone).not.toHaveProperty(gone);
    }
    expect(cfg.dbPath).toMatch(/keeper-demo\.sqlite$/);
    expect(cfg.limits).toEqual({ maxSendMicro: 1_000_000_000, maxDestDailyMicro: 3_000_000_000, maxGlobalDailyMicro: Number.POSITIVE_INFINITY });
    // The buy link is a swap of SOL for the mint on Jupiter, unless another is given. With no mint there is none.
    expect(cfg.buyUrl).toBeNull();
    expect(loadConfig({ KEEPER_MODE: 'dry-run', BROKER_ID: BROKER }).buyUrl).toBeNull();
    expect(loadConfig({ KEEPER_MODE: 'dry-run', BROKER_ID: BROKER, TOKEN_ADDRESS: TOKEN }).buyUrl).toBe(`https://jup.ag/swap?sell=So11111111111111111111111111111111111111112&buy=${TOKEN}`);
    expect(loadConfig({ KEEPER_MODE: 'dry-run', BROKER_ID: BROKER, TOKEN_ADDRESS: TOKEN, BUY_URL: 'https://example.com/buy' }).buyUrl).toBe('https://example.com/buy');
    // No overall daily limit unless one is set.
    expect(loadConfig({ MAX_GLOBAL_DAILY_USD: '2500' }).limits.maxGlobalDailyMicro).toBe(2_500_000_000);
    expect(loadConfig({ MAX_GLOBAL_DAILY_USD: '0' }).limits.maxGlobalDailyMicro).toBe(Number.POSITIVE_INFINITY);
    expect(cfg.rules).toEqual(DEFAULT_CONFIG);
    expect(cfg.killFile).toMatch(/KILL$/);
    // Each mode keeps its own file, so demo rows can never sit next to real ones.
    expect(loadConfig({ KEEPER_MODE: 'dry-run', BROKER_ID: BROKER, WATCHLIST: addr(1) }).dbPath).toMatch(/keeper-dry-run\.sqlite$/);
    // One switch for the venue's network and the Solana cluster. Only the test network has a broker id to fall back on.
    expect(loadConfig({ NETWORK: 'testnet' })).toMatchObject({ network: 'testnet', brokerId: 'demo', solanaRpcUrl: 'https://api.devnet.solana.com' });
    expect(loadConfig({ KEEPER_MODE: 'dry-run', NETWORK: 'testnet' })).toMatchObject({ mode: 'dry-run', brokerId: 'demo' });
    expect(loadConfig({ NETWORK: 'testnet', SOLANA_RPC_URL: RPC, BROKER_ID: BROKER })).toMatchObject({ brokerId: BROKER, solanaRpcUrl: RPC });
    // Blank values in an env file are the same as leaving them out.
    expect(loadConfig({ KEEPER_MODE: '', TOKEN_ADDRESS: '  ', API_PORT: '', BROKER_ID: ' ', SOLANA_RPC_URL: '' })).toMatchObject({ mode: 'demo', apiPort: 8787, brokerId: 'demo' });
  });

  it('dry-run works with only a watchlist, whose addresses are kept exactly as they were typed', () => {
    const env = { KEEPER_MODE: 'dry-run', BROKER_ID: BROKER };
    const cfg = loadConfig({ ...env, WATCHLIST: ` ${addr(1)}, ${addr(2)} ,`, WATCHLIST_TIER: 'gold' });
    expect(cfg).toMatchObject({ mode: 'dry-run', brokerId: BROKER, tokenAddress: null, payoutAddress: null, watchlist: [addr(1), addr(2)], watchlistTier: 'gold' });
    // Base58 is case-sensitive: the same letters in another case are another wallet, or no wallet
    // at all. Nothing is ever folded to one case, and an address of the old 0x kind is refused.
    const lower = addr(1).toLowerCase();
    expect(lower).not.toBe(addr(1));
    expect(isAddress(lower)).toBe(false);
    expect(() => loadConfig({ ...env, WATCHLIST: lower })).toThrow(/must be a Solana address[\s\S]*WATCHLIST/);
    expect(() => loadConfig({ ...env, WATCHLIST: evmAddr(1) })).toThrow(/must be a Solana address[\s\S]*WATCHLIST/);
    expect(() => loadConfig({ ...env, WATCHLIST: '0x123' })).toThrow(ConfigError);
    // On mainnet the broker id has to be said: every holder's account at the venue is worked out from it.
    expect(() => loadConfig({ KEEPER_MODE: 'dry-run', WATCHLIST: addr(1) })).toThrow(/NETWORK=mainnet needs BROKER_ID/);
  });

  it('runs before the token launches: no TOKEN_ADDRESS is a state, not a mistake', () => {
    // Everything for live mode except the token. The keeper and the API both start.
    const ready = { KEEPER_MODE: 'live', BROKER_ID: BROKER, SOLANA_RPC_URL: RPC, PAYOUT_ADDRESS: PAYOUT, PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key' };
    const cfg = loadConfig(ready);
    expect(cfg).toMatchObject({
      mode: 'live',
      brokerId: BROKER,
      solanaRpcUrl: RPC,
      tokenAddress: null,
      poolAddress: null,
      positionAddress: null,
      buyUrl: null,
      payoutAddress: PAYOUT,
      watchlist: [],
    });
    expect(cfg.dbPath).toMatch(/keeper-live\.sqlite$/);
    expect(loadConfig({ ...ready, PAYOUT_PRIVATE_KEY: undefined }, { role: 'api' })).toMatchObject({ mode: 'live', tokenAddress: null });
    // The rest of live mode is still checked, so launch day is one setting.
    expect(() => loadConfig({ ...ready, PAYOUT_ADDRESS: undefined })).toThrow(/PAYOUT_ADDRESS/);
    expect(() => loadConfig({ ...ready, PAYOUT_PRIVATE_KEY: undefined })).toThrow(/PAYOUT_PRIVATE_KEY/);
    expect(() => loadConfig({ ...ready, WATCHLIST: addr(1) })).toThrow(/WATCHLIST/);
    // The fee collector may be switched on ahead of time. It is checked now and waits for the token, its pool and its position.
    const COLLECTOR = addr(0xc011);
    const collecting = { ...ready, COLLECTOR: 'on', COLLECTOR_ADDRESS: COLLECTOR, COLLECTOR_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(loadConfig(collecting)).toMatchObject({
      tokenAddress: null,
      collector: { enabled: true, collectorAddress: COLLECTOR, minClaimSol: 0.25, everyMinutes: 5, maxSlippagePct: 1, maxOrderUsd: 2000, retryBatch: null, closeBatch: null },
    });
    expect(() => loadConfig({ ...collecting, COLLECTOR_ADDRESS: undefined })).toThrow(/the fee collector needs COLLECTOR_ADDRESS/);
    expect(() => loadConfig({ ...collecting, COLLECTOR_PRIVATE_KEY: undefined })).toThrow(/COLLECTOR_PRIVATE_KEY/);
    // The API process and a dry run hold no key, and the key is never copied into the config.
    expect(loadConfig({ ...collecting, COLLECTOR_PRIVATE_KEY: undefined, PAYOUT_PRIVATE_KEY: undefined }, { role: 'api' }).collector.enabled).toBe(true);
    expect(JSON.stringify(loadConfig(collecting))).not.toContain('placeholder-not-a-key');
    // An address of another chain is refused outright, and an address is never changed in case.
    expect(() => loadConfig({ ...collecting, COLLECTOR_ADDRESS: evmAddr(0xde) })).toThrow(/must be a Solana address[\s\S]*COLLECTOR_ADDRESS/);
    expect(loadConfig(collecting).collector.collectorAddress).not.toBe(COLLECTOR.toLowerCase());
    // Two wallets, and neither is anything else: one sentence for each mistake.
    expect(() => loadConfig({ ...collecting, COLLECTOR_ADDRESS: PAYOUT })).toThrow(/COLLECTOR_ADDRESS and PAYOUT_ADDRESS must be different wallets/);
    const launched = { ...collecting, TOKEN_ADDRESS: TOKEN, POOL_ADDRESS: addr(0x9001), POSITION_ADDRESS: addr(0x9002) };
    expect(loadConfig(launched)).toMatchObject({ tokenAddress: TOKEN, poolAddress: addr(0x9001), positionAddress: addr(0x9002) });
    expect(() => loadConfig({ ...launched, POOL_ADDRESS: undefined })).toThrow(/the fee collector needs POOL_ADDRESS/);
    expect(() => loadConfig({ ...launched, POSITION_ADDRESS: undefined })).toThrow(/the fee collector needs POSITION_ADDRESS/);
    expect(() => loadConfig({ ...launched, COLLECTOR_ADDRESS: TOKEN })).toThrow(/COLLECTOR_ADDRESS must be a wallet: it is the same address as TOKEN_ADDRESS \(the mint\)/);
    expect(() => loadConfig({ ...launched, COLLECTOR_ADDRESS: addr(0x9001) })).toThrow(/COLLECTOR_ADDRESS must be a wallet: it is the same address as POOL_ADDRESS \(the pool\)/);
    expect(() => loadConfig({ ...launched, COLLECTOR_ADDRESS: addr(0x9002) })).toThrow(/COLLECTOR_ADDRESS must be a wallet: it is the same address as POSITION_ADDRESS \(the position\)/);
    expect(() => loadConfig({ ...launched, PAYOUT_ADDRESS: TOKEN })).toThrow(/PAYOUT_ADDRESS must be a wallet: it is the same address as TOKEN_ADDRESS \(the mint\)/);
    expect(() => loadConfig({ ...launched, PAYOUT_ADDRESS: addr(0x9001) })).toThrow(/PAYOUT_ADDRESS must be a wallet: it is the same address as POOL_ADDRESS \(the pool\)/);
    expect(() => loadConfig({ ...launched, PAYOUT_ADDRESS: addr(0x9002) })).toThrow(/PAYOUT_ADDRESS must be a wallet: it is the same address as POSITION_ADDRESS \(the position\)/);
    expect(() => loadConfig({ ...launched, POSITION_ADDRESS: addr(0x9001) })).toThrow(/POOL_ADDRESS and POSITION_ADDRESS/);
    // The collector wallet, the pool and the position hold or handle tokens and are never holders to cover.
    expect(loadConfig(launched).excludeAddresses).toEqual(expect.arrayContaining([TOKEN, PAYOUT, COLLECTOR, addr(0x9001), addr(0x9002)]));
    // A token launched on a bonding curve needs the curve alone: the keeper finds the pool and the position after graduation.
    const onCurve = { ...collecting, TOKEN_ADDRESS: TOKEN, CURVE_ADDRESS: addr(0x9003) };
    expect(loadConfig(onCurve)).toMatchObject({ tokenAddress: TOKEN, curveAddress: addr(0x9003), poolAddress: null, positionAddress: null });
    expect(loadConfig({ ...onCurve, POOL_ADDRESS: addr(0x9001), POSITION_ADDRESS: addr(0x9002) })).toMatchObject({ curveAddress: addr(0x9003), poolAddress: addr(0x9001) });
    expect(() => loadConfig({ ...collecting, TOKEN_ADDRESS: TOKEN })).toThrow(/the fee collector needs CURVE_ADDRESS/);
    expect(() => loadConfig({ ...onCurve, CURVE_ADDRESS: TOKEN })).toThrow(/CURVE_ADDRESS must be the curve itself/);
    expect(() => loadConfig({ ...onCurve, COLLECTOR_ADDRESS: addr(0x9003) })).toThrow(/COLLECTOR_ADDRESS must be a wallet: it is the same address as CURVE_ADDRESS \(the curve\)/);
    expect(loadConfig(onCurve).excludeAddresses).toEqual(expect.arrayContaining([TOKEN, PAYOUT, COLLECTOR, addr(0x9003)]));
    expect(loadConfig({ ...onCurve, KEEPER_MODE: 'demo' }).curveAddress).toBeNull();
    // Jupiter swaps on mainnet only.
    expect(() => loadConfig({ ...collecting, NETWORK: 'testnet' })).toThrow(/the fee collector needs NETWORK=mainnet/);
    // What the collector may do is bounded by settings with floors of their own.
    expect(() => loadConfig({ ...collecting, COLLECT_MIN_SOL: '0.001' })).toThrow(/COLLECT_MIN_SOL/);
    expect(() => loadConfig({ ...collecting, COLLECT_MAX_SLIPPAGE_PCT: '6' })).toThrow(/COLLECT_MAX_SLIPPAGE_PCT/);
    expect(loadConfig({ ...collecting, COLLECT_MIN_SOL: '1.5', COLLECTOR_RETRY: '4', COLLECTOR_CLOSE: '5' }).collector).toMatchObject({ minClaimSol: 1.5, retryBatch: 4, closeBatch: 5 });
    // A dry run is the same: nothing to watch yet.
    expect(loadConfig({ KEEPER_MODE: 'dry-run', BROKER_ID: BROKER })).toMatchObject({ mode: 'dry-run', tokenAddress: null, watchlist: [] });
  });

  it('live refuses to start without a payout address, a key, a broker id and an RPC of its own, and refuses a watchlist', () => {
    const full = { KEEPER_MODE: 'live', BROKER_ID: BROKER, SOLANA_RPC_URL: RPC, TOKEN_ADDRESS: TOKEN, PAYOUT_ADDRESS: PAYOUT, PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(loadConfig(full)).toMatchObject({ mode: 'live', brokerId: BROKER, solanaRpcUrl: RPC, tokenAddress: TOKEN, payoutAddress: PAYOUT });
    expect(() => loadConfig({ ...full, PAYOUT_ADDRESS: undefined })).toThrow(/PAYOUT_ADDRESS/);
    expect(() => loadConfig({ ...full, PAYOUT_PRIVATE_KEY: undefined })).toThrow(/PAYOUT_PRIVATE_KEY/);
    expect(() => loadConfig({ ...full, PAYOUT_PRIVATE_KEY: '   ' })).toThrow(/PAYOUT_PRIVATE_KEY/);
    expect(() => loadConfig({ ...full, WATCHLIST: addr(1) })).toThrow(/WATCHLIST/);
    // A guessed broker id would point every top-up at the wrong account, and the public RPC
    // nodes cannot carry a live keeper: neither has a default on mainnet.
    expect(() => loadConfig({ ...full, BROKER_ID: undefined })).toThrow(/NETWORK=mainnet needs BROKER_ID/);
    expect(() => loadConfig({ ...full, SOLANA_RPC_URL: undefined })).toThrow(/live mode needs SOLANA_RPC_URL/);
    // Everything that is missing is said at once.
    expect(() => loadConfig({ KEEPER_MODE: 'live' })).toThrow(/BROKER_ID[\s\S]*PAYOUT_ADDRESS[\s\S]*PAYOUT_PRIVATE_KEY[\s\S]*SOLANA_RPC_URL/);
    // The API process never needs the key or an RPC, and nothing copies the key into the config.
    const api = loadConfig({ ...full, PAYOUT_PRIVATE_KEY: undefined, SOLANA_RPC_URL: undefined }, { role: 'api' });
    expect(api).toMatchObject({ mode: 'live', solanaRpcUrl: 'https://api.mainnet-beta.solana.com' });
    expect(JSON.stringify(loadConfig(full))).not.toContain('placeholder-not-a-key');
    // The mint, the payout wallet and the burn addresses are never holders, nor is anything the owner names.
    expect(BURN_ADDRESSES).toEqual(['11111111111111111111111111111111', '1nc1nerator11111111111111111111111111111111']);
    expect(loadConfig(full).excludeAddresses.sort()).toEqual([TOKEN, PAYOUT, ...BURN_ADDRESSES].sort());
    expect(loadConfig({ ...full, EXCLUDE_ADDRESSES: `${addr(9)}, ${addr(10)}` }).excludeAddresses).toEqual(expect.arrayContaining([TOKEN, PAYOUT, addr(9), addr(10)]));
    // A setting of the old chain that an env file still carries is not read, and puts nothing on the list.
    expect(loadConfig({ ...full, HOOK_ADDRESS: evmAddr(0x77) }).excludeAddresses.sort()).toEqual([TOKEN, PAYOUT, ...BURN_ADDRESSES].sort());
  });

  it('a live keeper does not start on a key that is not a key, and leaves nothing behind', async () => {
    const cfg = loadConfig({
      KEEPER_MODE: 'live',
      BROKER_ID: BROKER,
      SOLANA_RPC_URL: RPC,
      TOKEN_ADDRESS: TOKEN,
      PAYOUT_ADDRESS: PAYOUT,
      PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key',
      DB_PATH: join(dir, 'live.sqlite'),
    });
    const saved = process.env['PAYOUT_PRIVATE_KEY'];
    process.env['PAYOUT_PRIVATE_KEY'] = 'placeholder-not-a-key';
    try {
      await expect(startKeeper(cfg, silentLogger)).rejects.toThrow(/PAYOUT_PRIVATE_KEY/);
      expect(process.env['PAYOUT_PRIVATE_KEY']).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env['PAYOUT_PRIVATE_KEY'];
      else process.env['PAYOUT_PRIVATE_KEY'] = saved;
    }
    const db = openDb(join(dir, 'live.sqlite'), 'live');
    expect(db.kvGet('lease')).toBeNull();
    expect(db.all('SELECT * FROM sends')).toHaveLength(0);
    db.close();
  });

  describe('outside demo the keeper reads Orderly and Solana before it starts', () => {
    interface OrderlyFixture {
      testnet: { broker: { body: unknown }; brokerUnknown: { status: number; body: unknown }; info: unknown; futures: unknown; positions: unknown; account: { owner: string; body: unknown }; accountMissing: { status: number; body: unknown } };
    }
    const ORDERLY_FIX = fixture<OrderlyFixture>('orderly.json').testnet;
    const DEVNET = fixture<{ owner: string; calls: Recorded[] }>('solana-settlement-devnet.json');
    const MINT = fixture<{ mint: string; calls: Recorded[] }>('solana-holders-devnet.json');
    /** A socket that never opens: the stream is not part of these tests. */
    class SilentSocket extends EventTarget {
      static readonly OPEN = 1;
      readyState = 0;
      send(): void {}
      close(): void {}
    }
    /** Orderly's test network, answering from what it really said. */
    const orderly = (broker: 'known' | 'unknown' | 'down' = 'known') =>
      http((req) => {
        if (broker === 'down') throw new Error('getaddrinfo ENOTFOUND testnet-api.orderly.org');
        if (req.url.includes('/v1/public/broker/name')) return broker === 'known' ? { body: ORDERLY_FIX.broker.body } : { status: ORDERLY_FIX.brokerUnknown.status, body: ORDERLY_FIX.brokerUnknown.body };
        if (req.url.endsWith('/v1/public/info')) return { body: ORDERLY_FIX.info };
        if (req.url.endsWith('/v1/public/futures')) return { body: ORDERLY_FIX.futures };
        if (req.body?.['type'] === 'platformPositions') return { body: ORDERLY_FIX.positions };
        if (req.body?.['type'] === 'accountState') return req.body['address'] === ORDERLY_FIX.account.owner ? { body: ORDERLY_FIX.account.body } : { status: 404, body: ORDERLY_FIX.accountMissing.body };
        if (req.body?.['type'] === 'liquidations') return { body: { success: true, data: { rows: [] }, ts: Date.now() } };
        throw new Error(`not recorded: ${req.url}`);
      });
    const dry = (name: string, extra: Record<string, string> = {}) => {
      const path = join(dir, `${name}.sqlite`);
      return { path, cfg: loadConfig({ KEEPER_MODE: 'dry-run', NETWORK: 'testnet', WATCHLIST: ORDERLY_FIX.account.owner, PAYOUT_ADDRESS: DEVNET.owner, DB_PATH: path, ...extra }) };
    };
    const start = (cfg: ReturnType<typeof loadConfig>, deps: KeeperDeps) =>
      startKeeper(cfg, silentLogger, {}, { wsImpl: SilentSocket as unknown as typeof WebSocket, firstReadRetryMs: 0, ...deps }).then(
        (handle) => handle,
        (e: unknown) => e as Error,
      );
    /** The database is free for the next start, and nothing was written about anyone. */
    const expectUntouched = (path: string): void => {
      const db = openDb(path, 'dry-run');
      try {
        expect(db.kvGet('lease')).toBeNull();
        for (const table of ['sends', 'wallets', 'positions', 'rescues', 'events']) expect(db.all(`SELECT * FROM ${table}`), table).toHaveLength(0);
      } finally {
        db.close();
      }
    };

    it('does not start while Orderly cannot be read, and says so in words a person can act on', async () => {
      const { path, cfg } = dry('no-venue');
      const net = orderly('down');
      const chain = replay(DEVNET.calls);
      const refusal = await start(cfg, { fetch: net.fetch, rpcFetch: chain.fetch });
      expect(refusal).toBeInstanceOf(StartError);
      expect(String(refusal)).toMatch(/^StartError: Orderly could not be read, so the keeper does not start: .*ENOTFOUND.*\. Check NETWORK and that this machine can reach Orderly\.$/);
      // Asked three times, because a restart must not fail on one lost request. The chain was never asked.
      expect(net.asked).toHaveLength(3);
      expect(chain.asked).toHaveLength(0);
      // It stopped before any job ran.
      expectUntouched(path);
      // And a second try fails the same way: not on a lease the first left behind.
      expect(await start(cfg, { fetch: net.fetch, rpcFetch: chain.fetch })).toBeInstanceOf(StartError);
    });

    it('does not start on a broker id the venue does not know: asked once, no second try', async () => {
      const { path, cfg } = dry('no-broker', { BROKER_ID: 'no_such_broker_x' });
      const net = orderly('unknown');
      const refusal = await start(cfg, { fetch: net.fetch, rpcFetch: replay(DEVNET.calls).fetch });
      expect(refusal).toBeInstanceOf(StartError);
      expect(String(refusal)).toBe('StartError: Orderly (testnet) has no broker with the id "no_such_broker_x": check BROKER_ID and NETWORK');
      expect(net.asked).toHaveLength(1);
      expectUntouched(path);
    });

    it('does not start while the Solana RPC cannot be read, or is of the wrong cluster', async () => {
      const down = dry('no-rpc');
      const refusal = await start(down.cfg, { fetch: orderly().fetch, rpcFetch: deadRpc });
      expect(refusal).toBeInstanceOf(StartError);
      expect(String(refusal)).toMatch(/^StartError: the Solana RPC could not be read, so the keeper does not start: .*ECONNREFUSED.*\. Check SOLANA_RPC_URL\.$/);
      expectUntouched(down.path);

      // An RPC that answers, for another cluster: mainnet's first block where devnet's is wanted.
      const wrong = dry('wrong-cluster');
      const chain = replay(DEVNET.calls, { edit: (c) => (c.method === 'getGenesisHash' ? { ...c, result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' } : c) });
      const e = await start(wrong.cfg, { fetch: orderly().fetch, rpcFetch: chain.fetch });
      expect(e).toBeInstanceOf(StartError);
      expect(String(e)).toBe('StartError: SOLANA_RPC_URL is not a Solana devnet RPC (its first block is 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d): check SOLANA_RPC_URL and NETWORK');
      // Said at once: asking again would not change the answer.
      expect(chain.count('getGenesisHash')).toBe(1);
      expectUntouched(wrong.path);
    });

    it('does not start on a token that is not a plain SPL token', async () => {
      const { path, cfg } = dry('token-2022', { TOKEN_ADDRESS: MINT.mint });
      const chain = replay([...DEVNET.calls, ...MINT.calls], {
        edit: (c, asked) => {
          if (c.method === 'getAccountInfo' && asked.params[0] === MINT.mint) (c.result as { value: { owner: string } }).value.owner = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
          return c;
        },
      });
      const refusal = await start(cfg, { fetch: orderly().fetch, rpcFetch: chain.fetch });
      expect(refusal).toBeInstanceOf(StartError);
      expect(String(refusal)).toMatch(/^StartError: the token mint could not be read, so the keeper does not start: TOKEN_ADDRESS \S+ is not a plain SPL token mint .*Token-2022 mints are not supported\. Check TOKEN_ADDRESS and SOLANA_RPC_URL\.$/);
      expectUntouched(path);
    });

    it('in dry-run it starts on real answers, signs and sends nothing, and stops cleanly', async () => {
      const { path, cfg } = dry('dry');
      const net = orderly();
      const chain = replay(DEVNET.calls);
      const handle = await start(cfg, { fetch: net.fetch, rpcFetch: chain.fetch });
      if (handle instanceof Error) throw handle;
      try {
        expect(handle.ctx.signer.dryRun).toBe(true);
        expect(handle.ctx.signer.address).toBe(DEVNET.owner);
        // The first reads, in order: the broker id, the market rules, then the chain.
        expect(net.asked.slice(0, 2).map((a) => a.url)).toEqual(['https://testnet-api.orderly.org/v1/public/broker/name?broker_id=demo', 'https://testnet-api.orderly.org/v1/public/info']);
        expect(chain.asked.slice(0, 2).map((a) => a.method)).toEqual(['getGenesisHash', 'getBalance']);
        // The first scan of the venue's positions ran before the start was called done.
        expect(net.asked.some((a) => a.body?.['type'] === 'platformPositions')).toBe(true);
        expect(handle.collector).toBeNull();
      } finally {
        await handle.stop();
      }
      // Nothing was ever handed to the network to send.
      expect(chain.count('sendTransaction')).toBe(0);
      expect(chain.count('simulateTransaction')).toBe(0);
      const db = openDb(path, 'dry-run');
      try {
        expect(db.kvGet('lease')).toBeNull();
        expect(db.all('SELECT * FROM sends')).toHaveLength(0);
      } finally {
        db.close();
      }
    });
  });

  it('rejects bad values with a readable message', () => {
    expect(() => loadConfig({ KEEPER_MODE: 'yolo' })).toThrow(ConfigError);
    expect(() => loadConfig({ API_PORT: '99999' })).toThrow(/API_PORT/);
    expect(() => loadConfig({ TOKEN_ADDRESS: 'not-an-address', KEEPER_MODE: 'dry-run' })).toThrow(/TOKEN_ADDRESS/);
    // An address of the old chain is not a Solana address, wherever it is given.
    expect(() => loadConfig({ TOKEN_ADDRESS: evmAddr(0x70) })).toThrow(/must be a Solana address \(base58, 32 bytes\)[\s\S]*TOKEN_ADDRESS/);
    expect(() => loadConfig({ PAYOUT_ADDRESS: evmAddr(0x71) })).toThrow(/must be a Solana address[\s\S]*PAYOUT_ADDRESS/);
    expect(() => loadConfig({ EXCLUDE_ADDRESSES: `${addr(9)},${evmAddr(9)}` })).toThrow(/EXCLUDE_ADDRESSES/);
    expect(() => loadConfig({ NETWORK: 'devnet' })).toThrow(/NETWORK/);
    expect(() => loadConfig({ BROKER_ID: 'woofi pro' })).toThrow(/must be a broker id such as woofi_pro[\s\S]*BROKER_ID/);
    expect(() => loadConfig({ SOLANA_RPC_URL: 'not a url' })).toThrow(/SOLANA_RPC_URL/);
    expect(() => loadConfig({ FEE_RESERVE_SOL: '-1' })).toThrow(/FEE_RESERVE_SOL/);
    expect(() => loadConfig({ KEEPER_RESOLVE_SEND: 'seven' })).toThrow(/KEEPER_RESOLVE_SEND/);
    expect(loadConfig({ KEEPER_RESOLVE_SEND: '42:rejected', KEEPER_RESUME: '1' })).toMatchObject({
      resolveSend: { id: 42, outcome: 'rejected' },
      resumeOnStart: true,
    });
    expect(loadConfig({ CORS_ORIGINS: 'https://parry.example/, http://localhost:3000' }).corsOrigins).toEqual(['https://parry.example', 'http://localhost:3000']);
    // Settings that went with Hyperliquid are not read any more, whatever an old env file still says.
    expect(loadConfig({ SIGNATURE_CHAIN_ID: '42161', UNIFIED_ACCOUNTS: 'maybe', HL_API_URL: 'nowhere', INDEX_FROM_BLOCK: 'x' }).mode).toBe('demo');
  });

  it('merges a rules file over the defaults and refuses one that is unsound', () => {
    const good = join(dir, 'rules.json');
    writeFileSync(good, JSON.stringify({ minHoldHours: 12, coveredCoins: ['BTC', 'ETH'], maxRescuePoolPct: 2 }));
    const cfg = loadConfig({ RULES_CONFIG: good });
    expect(cfg.rules).toEqual({ ...DEFAULT_CONFIG, minHoldHours: 12, coveredCoins: ['BTC', 'ETH'], maxRescuePoolPct: 2 });

    const unsound = join(dir, 'unsound.json');
    writeFileSync(unsound, JSON.stringify({ targetBufferPct: 0.1 }));
    expect(() => loadConfig({ RULES_CONFIG: unsound })).toThrow(/targetBufferPct/);

    const typo = join(dir, 'typo.json');
    writeFileSync(typo, JSON.stringify({ minHoldHour: 12 }));
    expect(() => loadConfig({ RULES_CONFIG: typo })).toThrow(/unknown rule "minHoldHour"/);

    writeFileSync(join(dir, 'broken.json'), '{ nope');
    expect(() => loadConfig({ RULES_CONFIG: join(dir, 'broken.json') })).toThrow(/RULES_CONFIG/);
    expect(() => loadConfig({ RULES_CONFIG: join(dir, 'missing.json') })).toThrow(/RULES_CONFIG/);
  });
});

describe('database files', () => {
  it('a database belongs to the mode that created it', () => {
    const path = join(dir, 'modes.sqlite');
    const db = openDb(path, 'demo');
    db.close();
    expect(() => openDb(path, 'dry-run')).toThrow(WrongModeError);
    expect(() => openDb(path, 'live')).toThrow(/created in "demo" mode/);
    expect(() => openReadOnly(path, 'live')).toThrow(WrongModeError);
    const again = openDb(path, 'demo');
    expect(again.kvGet('db_mode')).toBe('demo');
    again.close();
    expect(openReadOnly(join(dir, 'never-created.sqlite'), 'demo')).toBeNull();
  });

  it('a database from part of the way through the move is refused as well', () => {
    // Stage one's layout in miniature: Solana transfers, with the wallets and positions still named for Hyperliquid.
    const layouts: Record<string, string> = {
      'sends-balance.sqlite': 'CREATE TABLE sends (id INTEGER PRIMARY KEY, sig TEXT UNIQUE, venue_balance_before INTEGER)',
      'wallets.sqlite': 'CREATE TABLE wallets (address TEXT PRIMARY KEY, hl_exists INTEGER)',
      'positions.sqlite': 'CREATE TABLE positions (address TEXT NOT NULL, coin TEXT NOT NULL, szi REAL NOT NULL)',
      'liquidations.sqlite': 'CREATE TABLE liquidations (id INTEGER PRIMARY KEY, hl_hash TEXT NOT NULL UNIQUE)',
      // The fee collector's tables as they were on the old chains: wei, nonces, and requests to a bridge.
      'fee-batches.sqlite': 'CREATE TABLE fee_batches (id INTEGER PRIMARY KEY, claimed_wei TEXT)',
      'fee-txs.sqlite': 'CREATE TABLE fee_txs (id INTEGER PRIMARY KEY, tx_hash TEXT, nonce INTEGER NOT NULL)',
      'fee-transfers.sqlite': 'CREATE TABLE fee_transfers (id INTEGER PRIMARY KEY, request_id TEXT NOT NULL)',
    };
    for (const [file, ddl] of Object.entries(layouts)) {
      const path = join(dir, file);
      const old = new DatabaseSync(path);
      old.exec(ddl);
      old.close();
      expect(() => openDb(path, 'demo'), file).toThrow(OldDatabaseError);
      expect(() => openReadOnly(path, 'demo'), file).toThrow(OldDatabaseError);
      const after = new DatabaseSync(path);
      expect((after.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n, file).toBe(1);
      after.close();
    }
    // A table of today's layout by the same name is not mistaken for an old one.
    const fresh = join(dir, 'fresh.sqlite');
    openDb(fresh, 'demo').close();
    expect(() => openDb(fresh, 'demo').close()).not.toThrow();
  });

  it('a database made before the move to Solana is refused, and left exactly as it was', () => {
    // The old layout in miniature: transfers were told apart by the exchange's nonce.
    const path = join(dir, 'old.sqlite');
    const old = new DatabaseSync(path);
    old.exec('CREATE TABLE meta_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
    old.exec("INSERT INTO meta_kv (key, value) VALUES ('db_mode', 'demo')");
    old.exec(
      'CREATE TABLE sends (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, destination TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL, nonce INTEGER NOT NULL UNIQUE, ts_created INTEGER NOT NULL, hl_hash TEXT)',
    );
    old.exec(
      "INSERT INTO sends (kind, destination, amount, status, nonce, ts_created) VALUES ('rescue', '0x00000000000000000000000000000000000000aa', 5000000, 'confirmed', 1700000000000, 1)",
    );
    old.close();

    expect(() => openDb(path, 'demo')).toThrow(OldDatabaseError);
    expect(() => openDb(path, 'demo')).toThrow(/move it away and start with a fresh one/);
    expect(() => openReadOnly(path, 'demo')).toThrow(OldDatabaseError);

    // Nothing was created in it, and nothing about it was changed.
    const after = new DatabaseSync(path);
    const names = (sql: string): string[] => (after.prepare(sql).all() as { name: string }[]).map((r) => r.name);
    expect(names("SELECT name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name")).toEqual(['meta_kv', 'sends']);
    expect(names("SELECT name FROM pragma_table_info('sends')")).toContain('nonce');
    expect((after.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('delete');
    expect((after.prepare('SELECT COUNT(*) AS n FROM sends').get() as { n: number }).n).toBe(1);
    after.close();
  });

  it('runs in WAL mode and keeps the schema idempotent', () => {
    const path = join(dir, 'wal.sqlite');
    const db = openDb(path, 'demo');
    expect(db.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode).toBe('wal');
    db.kvSet('k', 'v');
    db.close();
    const reopened = openDb(path, 'demo');
    expect(reopened.kvGet('k')).toBe('v');
    const tables = reopened.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((t) => t.name);
    expect(tables).toEqual([
      'balance_checkpoints',
      'bucket_ledger',
      'events',
      'fee_batches',
      'fee_snapshots',
      'fee_swaps',
      'fee_txs',
      'holders',
      'liquidations',
      'meta_kv',
      'position_looks',
      'positions',
      'refund_offsets',
      'refund_queue',
      'rescues',
      'sends',
      'wallets',
    ]);
    reopened.close();
  });

  it('rolls a transaction back as a whole', () => {
    const w = makeWorld();
    expect(() =>
      w.db.tx(() => {
        w.db.kvSet('half', 'done');
        w.db.tx(() => w.db.kvSet('nested', 'too'));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(w.db.kvGet('half')).toBeNull();
    expect(w.db.kvGet('nested')).toBeNull();
    w.db.tx(() => w.db.kvSet('whole', 'yes'));
    expect(w.db.kvGet('whole')).toBe('yes');
  });
});

describe('single-instance lease', () => {
  it('refuses a second keeper on the same database while the first is alive', () => {
    const w = makeWorld();
    const first = new Housekeeping(w.ctx);
    const second = new Housekeeping(w.ctx);
    first.acquireLease();
    expect(() => second.acquireLease()).toThrow(LeaseError);
    expect(() => second.acquireLease()).toThrow(/another keeper/);

    // Still refused while the first keeps its heartbeat going.
    w.clock.advance(LEASE_TTL_MS - 1_000);
    first.heartbeat();
    w.clock.advance(LEASE_TTL_MS - 1_000);
    expect(() => second.acquireLease()).toThrow(LeaseError);
    expect(w.db.kvNum('keeper_heartbeat')).toBe(w.clock.now() - (LEASE_TTL_MS - 1_000));

    // A clean stop frees it at once.
    first.releaseLease();
    expect(() => second.acquireLease()).not.toThrow();
    second.releaseLease();
  });

  it('takes over from a keeper that stopped answering, and the old one then stands down', () => {
    const w = makeWorld();
    const first = new Housekeeping(w.ctx);
    const second = new Housekeeping(w.ctx);
    first.acquireLease();
    w.clock.advance(LEASE_TTL_MS + 1);
    expect(() => second.acquireLease()).not.toThrow();
    expect(() => first.heartbeat()).toThrow(/taken by another process/);
    // Having stood down, it no longer touches the lease.
    expect(() => first.heartbeat()).not.toThrow();
    first.releaseLease();
    expect(w.db.kvJson<{ owner: string }>('lease')?.owner).toBe(second.owner);
  });

  it('replaces at once a holder on this machine whose process is gone', () => {
    const w = makeWorld();
    w.db.kvSetJson('lease', { owner: 'ghost', pid: 2_147_483_646, host: hostname(), heartbeat: w.clock.now() });
    const hk = new Housekeeping(w.ctx);
    expect(() => hk.acquireLease()).not.toThrow();
    // A fresh lease from another machine is respected.
    w.db.kvSetJson('lease', { owner: 'elsewhere', pid: 1, host: 'some-other-host', heartbeat: w.clock.now() });
    expect(() => new Housekeeping(w.ctx).acquireLease()).toThrow(LeaseError);
  });
});
