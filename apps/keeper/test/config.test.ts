import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '@parry/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config';
import { WrongModeError, openDb, openReadOnly } from '../src/db';
import { Housekeeping, LEASE_TTL_MS, LeaseError } from '../src/jobs/housekeeping';
import { silentLogger } from '../src/log';
import { startKeeper } from '../src/runtime';
import { addr, makeWorld } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'parry-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const TOKEN = addr(0x70);
const PAYOUT = addr(0x71);

describe('configuration', () => {
  it('defaults to demo, with a database of its own', () => {
    const cfg = loadConfig({});
    expect(cfg).toMatchObject({
      mode: 'demo',
      network: 'mainnet',
      apiPort: 8787,
      corsOrigins: ['http://localhost:3000'],
      tokenAddress: null,
      signatureChainId: '0xa4b1',
      unifiedAccounts: 'cover',
      watchlist: [],
      hlApiUrl: 'https://api.hyperliquid.xyz',
      hlWsUrl: 'wss://api.hyperliquid.xyz/ws',
      elysiumRpc: 'https://rpc.montramarkets.xyz',
      montraApi: 'https://api.montramarkets.xyz',
      resumeOnStart: false,
      resolveSend: null,
    });
    expect(cfg.dbPath).toMatch(/parry-demo\.sqlite$/);
    expect(cfg.limits).toEqual({ maxSendMicro: 1_000_000_000, maxDestDailyMicro: 3_000_000_000, maxGlobalDailyMicro: Number.POSITIVE_INFINITY });
    // The buy link follows from the token address unless one is given.
    expect(cfg.buyUrl).toBeNull();
    expect(loadConfig({ KEEPER_MODE: 'dry-run', TOKEN_ADDRESS: addr(0x70) }).buyUrl).toBe(`https://montramarkets.xyz/token/${addr(0x70)}`);
    expect(loadConfig({ KEEPER_MODE: 'dry-run', TOKEN_ADDRESS: addr(0x70), BUY_URL: 'https://example.com/buy' }).buyUrl).toBe('https://example.com/buy');
    // No overall daily limit unless one is set.
    expect(loadConfig({ MAX_GLOBAL_DAILY_USD: '2500' }).limits.maxGlobalDailyMicro).toBe(2_500_000_000);
    expect(loadConfig({ MAX_GLOBAL_DAILY_USD: '0' }).limits.maxGlobalDailyMicro).toBe(Number.POSITIVE_INFINITY);
    expect(cfg.rules).toEqual(DEFAULT_CONFIG);
    expect(cfg.killFile).toMatch(/KILL$/);
    // Each mode keeps its own file, so demo rows can never sit next to real ones.
    expect(loadConfig({ KEEPER_MODE: 'dry-run', WATCHLIST: addr(1) }).dbPath).toMatch(/parry-dry-run\.sqlite$/);
    expect(loadConfig({ NETWORK: 'testnet' })).toMatchObject({ hlApiUrl: 'https://api.hyperliquid-testnet.xyz', hlWsUrl: 'wss://api.hyperliquid-testnet.xyz/ws' });
    // Blank values in an env file are the same as leaving them out.
    expect(loadConfig({ KEEPER_MODE: '', TOKEN_ADDRESS: '  ', API_PORT: '' })).toMatchObject({ mode: 'demo', apiPort: 8787 });
  });

  it('dry-run works with only a watchlist', () => {
    const cfg = loadConfig({ KEEPER_MODE: 'dry-run', WATCHLIST: ` ${addr(1).toUpperCase().replace('0X', '0x')}, ${addr(2)} ,`, WATCHLIST_TIER: 'gold' });
    expect(cfg).toMatchObject({ mode: 'dry-run', tokenAddress: null, payoutAddress: null, watchlist: [addr(1), addr(2)], watchlistTier: 'gold' });
    expect(() => loadConfig({ KEEPER_MODE: 'dry-run', WATCHLIST: '0x123' })).toThrow(ConfigError);
  });

  it('runs before the token launches: no TOKEN_ADDRESS is a state, not a mistake', () => {
    // Everything for live mode except the token. The keeper and the API both start.
    const ready = { KEEPER_MODE: 'live', PAYOUT_ADDRESS: PAYOUT, PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key' };
    const cfg = loadConfig(ready);
    expect(cfg).toMatchObject({ mode: 'live', tokenAddress: null, poolId: null, hookAddress: null, buyUrl: null, payoutAddress: PAYOUT, watchlist: [] });
    expect(cfg.dbPath).toMatch(/parry-live\.sqlite$/);
    expect(loadConfig({ ...ready, PAYOUT_PRIVATE_KEY: undefined }, { role: 'api' })).toMatchObject({ mode: 'live', tokenAddress: null });
    // The rest of live mode is still checked, so launch day is one setting.
    expect(() => loadConfig({ ...ready, PAYOUT_ADDRESS: undefined })).toThrow(/PAYOUT_ADDRESS/);
    expect(() => loadConfig({ ...ready, PAYOUT_PRIVATE_KEY: undefined })).toThrow(/PAYOUT_PRIVATE_KEY/);
    expect(() => loadConfig({ ...ready, WATCHLIST: addr(1) })).toThrow(/WATCHLIST/);
    // The fee collector may be switched on ahead of time. It is checked now and waits for the token.
    const collecting = { ...ready, COLLECTOR: 'on', DEV_ADDRESS: addr(0xde), DEV_PRIVATE_KEY: 'placeholder-not-a-key', RELAY_API_KEY: 'placeholder-not-a-key' };
    expect(loadConfig(collecting)).toMatchObject({ tokenAddress: null, collector: { enabled: true, devAddress: addr(0xde) } });
    expect(() => loadConfig({ ...collecting, DEV_ADDRESS: undefined })).toThrow(/DEV_ADDRESS/);
    expect(() => loadConfig({ ...collecting, DEV_PRIVATE_KEY: undefined })).toThrow(/DEV_PRIVATE_KEY/);
    expect(() => loadConfig({ ...collecting, RELAY_API_KEY: undefined })).toThrow(/RELAY_API_KEY/);
    expect(() => loadConfig({ ...collecting, DEV_ADDRESS: PAYOUT })).toThrow(/different wallets/);
    // A dry run is the same: nothing to watch yet.
    expect(loadConfig({ KEEPER_MODE: 'dry-run' })).toMatchObject({ mode: 'dry-run', tokenAddress: null, watchlist: [] });
  });

  it('live refuses to start without a payout address and a key, and refuses a watchlist', () => {
    const full = { KEEPER_MODE: 'live', TOKEN_ADDRESS: TOKEN, PAYOUT_ADDRESS: PAYOUT, PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key' };
    expect(loadConfig(full)).toMatchObject({ mode: 'live', tokenAddress: TOKEN, payoutAddress: PAYOUT });
    expect(() => loadConfig({ ...full, PAYOUT_ADDRESS: undefined })).toThrow(/PAYOUT_ADDRESS/);
    expect(() => loadConfig({ ...full, PAYOUT_PRIVATE_KEY: undefined })).toThrow(/PAYOUT_PRIVATE_KEY/);
    expect(() => loadConfig({ ...full, PAYOUT_PRIVATE_KEY: '   ' })).toThrow(/PAYOUT_PRIVATE_KEY/);
    expect(() => loadConfig({ ...full, WATCHLIST: addr(1) })).toThrow(/WATCHLIST/);
    // The API process never needs the key, and nothing copies it into the config.
    const api = loadConfig({ ...full, PAYOUT_PRIVATE_KEY: undefined }, { role: 'api' });
    expect(api.mode).toBe('live');
    expect(JSON.stringify(loadConfig(full))).not.toContain('placeholder-not-a-key');
    // The token, the payout wallet and the burn addresses are never holders.
    expect(loadConfig(full).excludeAddresses).toEqual(
      expect.arrayContaining([TOKEN, PAYOUT, '0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead', '0x0000000000000000000000000000000000000001']),
    );
  });

  it('a live keeper does not start on a key that is not a key, and leaves nothing behind', async () => {
    const cfg = loadConfig({
      KEEPER_MODE: 'live',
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

  it('rejects bad values with a readable message', () => {
    expect(() => loadConfig({ KEEPER_MODE: 'yolo' })).toThrow(ConfigError);
    expect(() => loadConfig({ API_PORT: '99999' })).toThrow(/API_PORT/);
    expect(() => loadConfig({ TOKEN_ADDRESS: 'not-an-address', KEEPER_MODE: 'dry-run' })).toThrow(/TOKEN_ADDRESS/);
    expect(() => loadConfig({ SIGNATURE_CHAIN_ID: '42161' })).toThrow(/SIGNATURE_CHAIN_ID/);
    expect(() => loadConfig({ UNIFIED_ACCOUNTS: 'maybe' })).toThrow(/UNIFIED_ACCOUNTS/);
    expect(() => loadConfig({ KEEPER_RESOLVE_SEND: 'seven' })).toThrow(/KEEPER_RESOLVE_SEND/);
    expect(loadConfig({ KEEPER_RESOLVE_SEND: '42:rejected', KEEPER_RESUME: '1' })).toMatchObject({
      resolveSend: { id: 42, outcome: 'rejected' },
      resumeOnStart: true,
    });
    expect(loadConfig({ CORS_ORIGINS: 'https://parry.example/, http://localhost:3000' }).corsOrigins).toEqual(['https://parry.example', 'http://localhost:3000']);
  });

  it('merges a rules file over the defaults and refuses one that is unsound', () => {
    const good = join(dir, 'rules.json');
    writeFileSync(good, JSON.stringify({ minHoldHours: 12, coveredCoins: ['BTC', 'ETH'], maxRescuePoolPct: 2 }));
    const cfg = loadConfig({ PARRY_CONFIG: good });
    expect(cfg.rules).toEqual({ ...DEFAULT_CONFIG, minHoldHours: 12, coveredCoins: ['BTC', 'ETH'], maxRescuePoolPct: 2 });

    const unsound = join(dir, 'unsound.json');
    writeFileSync(unsound, JSON.stringify({ targetBufferPct: 0.1 }));
    expect(() => loadConfig({ PARRY_CONFIG: unsound })).toThrow(/targetBufferPct/);

    const typo = join(dir, 'typo.json');
    writeFileSync(typo, JSON.stringify({ minHoldHour: 12 }));
    expect(() => loadConfig({ PARRY_CONFIG: typo })).toThrow(/unknown rule "minHoldHour"/);

    writeFileSync(join(dir, 'broken.json'), '{ nope');
    expect(() => loadConfig({ PARRY_CONFIG: join(dir, 'broken.json') })).toThrow(/PARRY_CONFIG/);
    expect(() => loadConfig({ PARRY_CONFIG: join(dir, 'missing.json') })).toThrow(/PARRY_CONFIG/);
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
      'fee_transfers',
      'fee_txs',
      'holders',
      'liquidations',
      'meta_kv',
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
