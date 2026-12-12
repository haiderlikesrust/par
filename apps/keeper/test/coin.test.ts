import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coinMessage, type CoinDetails, type CoinResponse } from '@app/shared';
import bs58 from 'bs58';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/api/app';
import { COIN_KV, COIN_MAX_AGE_MS, CoinWatcher, MAX_COIN_WAITING, readCoin } from '../src/coin';
import { loadConfig, type KeeperConfig } from '../src/config';
import { LaunchNoteWriter, openDb, openReadOnly, type Store } from '../src/db';
import { createLogger } from '../src/log';

/** A wallet with a real key, so its signatures are real ones. */
function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { address: bs58.encode(raw), sign: (message: string): string => sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64') };
}

const dir = mkdtempSync(join(tmpdir(), 'mayday-coin-'));
/** Every database handle a test opens, closed at the end: Windows will not delete a file that is still open. */
const handles: { close(): void }[] = [];
const keep = <T extends { close(): void }>(h: T): T => {
  handles.push(h);
  return h;
};
afterAll(() => {
  for (const h of handles) h.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // A temp folder the system clears later is no failure.
  }
});
let n = 0;
const collector = wallet();
const log = createLogger('silent', 'test');
const T0 = 1_800_000_000_000;
const DETAILS: CoinDetails = { description: 'Perps with a pool behind you.', website: 'https://mayday.fast', x: 'https://x.com/maydayfast', telegram: '' };

function config(over: Record<string, string> = {}): KeeperConfig {
  return loadConfig({ KEEPER_MODE: 'dry-run', NETWORK: 'testnet', DB_PATH: join(dir, `db-${++n}`, 'keeper.sqlite'), COLLECTOR_ADDRESS: collector.address, ...over });
}

describe('the keeper keeping the coin’s description', () => {
  let cfg: KeeperConfig;
  let db: Store;
  let now: number;
  let id: number;
  const watcher = (): CoinWatcher => new CoinWatcher({ cfg, db, clock: { now: () => now }, log });
  const leave = (value: unknown): void => db.kvSet(`${COIN_KV.tryPrefix}${String(++id).padStart(4, '0')}`, typeof value === 'string' ? value : JSON.stringify(value));
  const signed = (details: CoinDetails = DETAILS, at = now, by = collector, network: 'mainnet' | 'testnet' = cfg.network) => ({ details, at, signature: by.sign(coinMessage(network, details, at)) });
  const waiting = (): number => db.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${COIN_KV.tryPrefix}%`)?.n ?? 0;
  const refusal = (): string | undefined => db.kvJson<{ reason: string }>(COIN_KV.refused)?.reason;

  beforeEach(() => {
    cfg = config();
    db = keep(openDb(cfg.dbPath, cfg.mode));
    now = T0;
    id = 0;
  });

  it('keeps one the collector wallet signed', () => {
    leave(signed());
    expect(watcher().tick()).toEqual({ details: DETAILS, at: T0 });
    expect(readCoin(db)).toEqual({ details: DETAILS, at: T0 });
    expect(waiting()).toBe(0);
    expect(refusal()).toBeUndefined();
  });

  it('does not keep one signed by anybody else, and says why', () => {
    leave(signed(DETAILS, now, wallet()));
    expect(watcher().tick()).toBeNull();
    expect(readCoin(db)).toBeNull();
    expect(refusal()).toMatch(/not signed by the collector wallet/);
    expect(waiting()).toBe(0);
  });

  it('does not keep a signature made for other words, another time or another network', () => {
    const real = signed();
    leave({ ...real, details: { ...DETAILS, website: 'https://evil.example' } });
    leave({ ...real, details: { ...DETAILS, x: 'https://x.com/someoneelse' } });
    leave({ ...real, at: real.at + 1 });
    leave(signed(DETAILS, now, collector, 'mainnet'));
    expect(watcher().tick()).toBeNull();
    expect(readCoin(db)).toBeNull();
    expect(refusal()).toMatch(/not signed by the collector wallet/);
  });

  it('does not keep one signed long ago or far in the future', () => {
    leave(signed(DETAILS, now - COIN_MAX_AGE_MS - 1));
    expect(watcher().tick()).toBeNull();
    expect(refusal()).toMatch(/signed too long ago/);
    leave(signed(DETAILS, now + COIN_MAX_AGE_MS + 1));
    expect(watcher().tick()).toBeNull();
    expect(readCoin(db)).toBeNull();
  });

  it('keeps the newest, and an older signature sent again cannot bring the old words back', () => {
    const first = signed({ ...DETAILS, description: 'First words.' }, now);
    leave(first);
    watcher().tick();
    now += 60_000;
    const second = signed({ ...DETAILS, description: 'Second words.' }, now);
    leave(second);
    expect(watcher().tick()?.details.description).toBe('Second words.');
    // The first one again, signature and all.
    leave(first);
    expect(watcher().tick()).toBeNull();
    expect(readCoin(db)?.details.description).toBe('Second words.');
    expect(refusal()).toBeUndefined();
  });

  it('takes the newest of several left at once, whatever their order', () => {
    const newer = signed({ ...DETAILS, description: 'Newer.' }, now);
    const older = signed({ ...DETAILS, description: 'Older.' }, now - 5_000);
    leave(newer);
    leave(older);
    watcher().tick();
    expect(readCoin(db)?.details.description).toBe('Newer.');
  });

  it('drops what is not a save at all without a word', () => {
    leave('not json');
    leave({});
    leave({ details: DETAILS, at: 'yesterday', signature: 'x' });
    leave({ ...signed(), details: { ...DETAILS, description: 'two\nlines' } });
    leave({ ...signed(), details: { ...DETAILS, x: '@maydayfast' } });
    expect(watcher().tick()).toBeNull();
    expect(waiting()).toBe(0);
    expect(refusal()).toBeUndefined();
    expect(readCoin(db)).toBeNull();
  });

  it('clears an old refusal once a good save is kept', () => {
    leave(signed(DETAILS, now, wallet()));
    watcher().tick();
    expect(refusal()).toBeDefined();
    now += 1_000;
    leave(signed());
    watcher().tick();
    expect(refusal()).toBeUndefined();
  });

  it('does not listen without a collector wallet or in the demo, and says so', () => {
    expect(CoinWatcher.notListening(cfg)).toBeNull();
    watcher().announce();
    expect(db.kvGet(COIN_KV.listening)).toBe('yes');

    const noWallet = config({ COLLECTOR_ADDRESS: '' });
    expect(CoinWatcher.notListening(noWallet)).toMatch(/COLLECTOR_ADDRESS is not set/);
    const demo = loadConfig({ KEEPER_MODE: 'demo', DB_PATH: join(dir, `db-${++n}`, 'keeper.sqlite') });
    expect(CoinWatcher.notListening(demo)).toMatch(/running the demo/);

    cfg = noWallet;
    db = keep(openDb(cfg.dbPath, cfg.mode));
    leave(signed());
    expect(watcher().tick()).toBeNull();
    expect(waiting()).toBe(1);
    watcher().announce();
    expect(db.kvGet(COIN_KV.listening)).toMatch(/COLLECTOR_ADDRESS is not set/);
  });

  it('still listens once the token is launched: the description can change later', () => {
    cfg = config({ TOKEN_ADDRESS: 'So11111111111111111111111111111111111111112' });
    db = keep(openDb(cfg.dbPath, cfg.mode));
    expect(CoinWatcher.notListening(cfg)).toBeNull();
    leave(signed());
    expect(watcher().tick()).toEqual({ details: DETAILS, at: T0 });
  });

  it('reads a row that is not details as nothing kept', () => {
    db.kvSet(COIN_KV.saved, 'junk');
    expect(readCoin(db)).toBeNull();
    db.kvSetJson(COIN_KV.saved, { details: { ...DETAILS, website: 'javascript:alert(1)' }, at: 5 });
    expect(readCoin(db)).toBeNull();
    db.kvSetJson(COIN_KV.saved, { details: DETAILS });
    expect(readCoin(db)).toBeNull();
  });
});

describe('the API passing the coin’s description on', () => {
  const ORIGIN = 'http://localhost:3000';
  function world(over: Record<string, string> = {}) {
    const cfg = config(over);
    const writer = keep(openDb(cfg.dbPath, cfg.mode));
    const db = keep(openReadOnly(cfg.dbPath, cfg.mode)!);
    const notes = keep(new LaunchNoteWriter(cfg.dbPath, 'cointry:'));
    let now = T0;
    const app = createApp({ cfg, db: () => db, hint: () => undefined, coinTry: (id, value) => notes.write(id, value), clock: { now: () => now } });
    const post = (body: unknown, ip = '10.0.0.1') =>
      app.request('/v1/coin', { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': ip }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const view = async (): Promise<CoinResponse> => {
      now += 2_000;
      return (await (await app.request('/v1/coin')).json()) as CoinResponse;
    };
    const good = (details: CoinDetails = DETAILS, at = now) => ({ details, at, signature: collector.sign(coinMessage(cfg.network, details, at)) });
    const keeper = (): CoinWatcher => new CoinWatcher({ cfg, db: writer, clock: { now: () => now }, log });
    const waiting = (): number => writer.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${COIN_KV.tryPrefix}%`)?.n ?? 0;
    return { cfg, writer, app, post, view, good, keeper, waiting };
  }
  const code = async (res: Response): Promise<string> => ((await res.json()) as { error: { code: string } }).error.code;

  it('says the keeper is not ready until the keeper says it is', async () => {
    const w = world();
    expect(await w.view()).toMatchObject({ details: null, savedAt: null, canSave: false, cannotSave: expect.stringMatching(/not said it is ready/) });
    const res = await w.post(w.good());
    expect(res.status).toBe(409);
    expect(await code(res)).toBe('not_listening');
  });

  it('leaves a well-formed save for the keeper and decides nothing itself', async () => {
    const w = world();
    w.keeper().announce();
    expect(await w.view()).toMatchObject({ canSave: true, cannotSave: null, details: null });
    const body = w.good();
    const res = await w.post(body);
    expect(res.status).toBe(202);
    expect(w.waiting()).toBe(1);
    // Nothing is kept until the keeper has looked.
    expect(await w.view()).toMatchObject({ details: null });
    w.keeper().tick();
    expect(await w.view()).toMatchObject({ details: DETAILS, savedAt: body.at, refused: null });
  });

  it('turns a wrongly signed one away at the door once the keeper has said whose signature counts', async () => {
    const w = world();
    w.keeper().announce();
    const forged = { ...w.good(), signature: wallet().sign('anything') };
    const res = await w.post(forged);
    expect(res.status).toBe(400);
    expect(await code(res)).toBe('not_signed');
    // Nothing was stored, so nobody but the collector wallet can fill the keeper's reading list.
    expect(w.waiting()).toBe(0);
    // A real save signed for other words is no better.
    const other = await w.post({ ...w.good(), details: { ...DETAILS, description: 'Something else.' } });
    expect(other.status).toBe(400);
    expect(w.waiting()).toBe(0);
    expect((await w.post(w.good())).status).toBe(202);
  });

  it('passes on why the keeper did not keep one that reached it', async () => {
    // One that got past the door, as from an API that did not know the wallet yet. The keeper still decides.
    const w = world();
    w.keeper().announce();
    const forged = { ...w.good(), signature: wallet().sign('anything') };
    w.writer.kvSet(`${COIN_KV.tryPrefix}forged`, JSON.stringify(forged));
    w.keeper().tick();
    const v = await w.view();
    expect(v.details).toBeNull();
    expect(v.refused?.reason).toMatch(/not signed by the collector wallet/);
  });

  it('one press sent twice is one row', async () => {
    const w = world();
    w.keeper().announce();
    const body = w.good();
    await w.post(body);
    await w.post(body);
    expect(w.waiting()).toBe(1);
  });

  it('refuses what is not a save', async () => {
    const w = world();
    w.keeper().announce();
    const g = w.good();
    expect(await code(await w.post('{'))).toBe('bad_request');
    expect(await code(await w.post({ ...g, details: { ...DETAILS, description: '' } }))).toBe('bad_details');
    expect(await code(await w.post({ ...g, details: { ...DETAILS, x: 'https://example.com/x' } }))).toBe('bad_details');
    expect(await code(await w.post({ ...g, details: { ...DETAILS, website: 'mayday.fast' } }))).toBe('bad_details');
    expect(await code(await w.post({ ...g, signature: 'short' }))).toBe('bad_signature');
    expect(w.waiting()).toBe(0);
  });

  it('refuses a time that is not now', async () => {
    const w = world();
    w.keeper().announce();
    expect(await code(await w.post(w.good(DETAILS, T0 - COIN_MAX_AGE_MS - 1), '10.0.0.2'))).toBe('bad_time');
    expect(await code(await w.post(w.good(DETAILS, T0 + COIN_MAX_AGE_MS + 1), '10.0.0.2'))).toBe('bad_time');
    expect(await code(await w.post({ ...w.good(), at: 1.5 }, '10.0.0.2'))).toBe('bad_time');
    expect(w.waiting()).toBe(0);
  });

  it('refuses the demo, a flood from one address and a full queue', async () => {
    const demo = world({ KEEPER_MODE: 'demo', COLLECTOR_ADDRESS: '' });
    const res = await demo.post(demo.good());
    expect(res.status).toBe(409);
    expect(await code(res)).toBe('demo_mode');
    expect(await demo.view()).toMatchObject({ canSave: false, cannotSave: expect.stringMatching(/running the demo/) });

    const w = world();
    w.keeper().announce();
    let last = 0;
    for (let i = 0; i < 8; i++) last = (await w.post(w.good({ ...DETAILS, description: `Try ${i}.` }), '10.0.0.9')).status;
    expect(last).toBe(429);

    const full = world();
    full.keeper().announce();
    for (let i = 0; i < MAX_COIN_WAITING; i++) full.writer.kvSet(`${COIN_KV.tryPrefix}fill-${i}`, '{}');
    const busy = await full.post(full.good());
    expect(busy.status).toBe(429);
    expect(await code(busy)).toBe('busy');
  });
});
