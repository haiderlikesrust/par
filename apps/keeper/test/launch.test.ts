import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchMessage, type LaunchResponse } from '@app/shared';
import bs58 from 'bs58';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/api/app';
import { buyLinkFor, loadConfig, type KeeperConfig } from '../src/config';
import { LaunchNoteWriter, openDb, openReadOnly, type Store } from '../src/db';
import { LAUNCH_KV, LaunchWatcher, launchFileOf, readLaunch, signedBy, withLaunch, writeLaunch, type LaunchRecord } from '../src/launch';
import { createLogger } from '../src/log';
import { addr } from './helpers';

/** A wallet with a real key, so its signatures are real ones. */
function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { address: bs58.encode(raw), sign: (message: string): string => sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64') };
}

const dir = mkdtempSync(join(tmpdir(), 'mayday-launch-'));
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
const TOKEN = addr(0x71);
const CURVE = addr(0x72);
const log = createLogger('silent', 'test');

function config(over: Record<string, string> = {}): KeeperConfig {
  return loadConfig({ KEEPER_MODE: 'dry-run', NETWORK: 'testnet', DB_PATH: join(dir, `db-${++n}`, 'keeper.sqlite'), COLLECTOR_ADDRESS: collector.address, ...over });
}

describe('a signature of the launch message', () => {
  const message = launchMessage('mainnet', TOKEN, CURVE);

  it('counts when it is the wallet’s, over exactly that message', () => {
    expect(signedBy(collector.address, message, collector.sign(message))).toBe(true);
  });

  it('does not count for another wallet, another message or another network', () => {
    const other = wallet();
    expect(signedBy(collector.address, message, other.sign(message))).toBe(false);
    expect(signedBy(collector.address, launchMessage('mainnet', TOKEN, addr(0x73)), collector.sign(message))).toBe(false);
    expect(signedBy(collector.address, launchMessage('testnet', TOKEN, CURVE), collector.sign(message))).toBe(false);
  });

  it('is simply false for anything that is not a signature', () => {
    for (const bad of [undefined, null, 42, '', 'AAAA', 'x'.repeat(88), collector.sign(message).slice(2)]) expect(signedBy(collector.address, message, bad)).toBe(false);
    expect(signedBy('not a wallet', message, collector.sign(message))).toBe(false);
  });
});

describe('a saved launch', () => {
  const record = (cfg: KeeperConfig): LaunchRecord => ({ network: cfg.network, token: TOKEN, curve: CURVE, savedAt: 5 });

  it('is kept in a file beside the database, one per network', () => {
    const cfg = config();
    expect(launchFileOf(cfg)).toMatch(/launch-testnet\.json$/);
    expect(launchFileOf({ dbPath: ':memory:', network: 'mainnet' })).toBeNull();
    expect(readLaunch(cfg)).toBeNull();
    openDb(cfg.dbPath, cfg.mode).close();
    writeLaunch(cfg, record(cfg));
    expect(readLaunch(cfg)).toEqual(record(cfg));
    // The same folder on the other network has its own file, and sees nothing.
    expect(readLaunch({ dbPath: cfg.dbPath, network: 'mainnet' })).toBeNull();
  });

  it('is ignored when the file is not one', () => {
    const cfg = config();
    openDb(cfg.dbPath, cfg.mode).close();
    const file = launchFileOf(cfg)!;
    for (const text of ['', 'nonsense', '{}', JSON.stringify({ network: 'testnet', token: 'x', curve: CURVE }), JSON.stringify({ network: 'testnet', token: TOKEN, curve: TOKEN }), JSON.stringify({ network: 'mainnet', token: TOKEN, curve: CURVE })]) {
      writeFileSync(file, text);
      expect(readLaunch(cfg)).toBeNull();
    }
  });

  it('fills in the token, the curve and the Buy link, and keeps both out of the holders', () => {
    const cfg = config();
    const got = withLaunch(cfg, record(cfg));
    expect(got.tokenAddress).toBe(TOKEN);
    expect(got.curveAddress).toBe(CURVE);
    expect(got.buyUrl).toBe(buyLinkFor(TOKEN));
    expect(got.excludeAddresses).toEqual(expect.arrayContaining([TOKEN, CURVE, ...cfg.excludeAddresses]));
    expect(withLaunch(cfg, null)).toBe(cfg);
  });

  it('never overrides the settings, the demo or another network', () => {
    const set = config({ TOKEN_ADDRESS: addr(0x80), CURVE_ADDRESS: addr(0x81) });
    expect(withLaunch(set, record(set))).toBe(set);
    const demo = loadConfig({ KEEPER_MODE: 'demo', DB_PATH: join(dir, 'demo.sqlite') });
    expect(withLaunch(demo, { network: demo.network, token: TOKEN, curve: CURVE, savedAt: 1 })).toBe(demo);
    const cfg = config();
    expect(withLaunch(cfg, { network: 'mainnet', token: TOKEN, curve: CURVE, savedAt: 1 })).toBe(cfg);
    // A launch that names one of our own wallets as the token is not a launch.
    expect(withLaunch(cfg, { network: 'testnet', token: collector.address, curve: CURVE, savedAt: 1 })).toBe(cfg);
  });
});

describe('the keeper taking a launch from the page', () => {
  let cfg: KeeperConfig;
  let db: Store;
  let now: number;
  let chain: (token: string, curve: string) => Promise<string | null>;
  let asked: string[];
  const watcher = (): LaunchWatcher =>
    new LaunchWatcher({
      cfg,
      db,
      clock: { now: () => now },
      log,
      check: (token, curve) => {
        asked.push(curve);
        return chain(token, curve);
      },
    });
  const leave = (curve: string, value: unknown): void => db.kvSet(`${LAUNCH_KV.tryPrefix}${curve}`, typeof value === 'string' ? value : JSON.stringify(value));
  const signed = (token = TOKEN, curve = CURVE, by = collector) => ({ token, signature: by.sign(launchMessage(cfg.network, token, curve)), at: now });
  const waiting = (): number => db.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${LAUNCH_KV.tryPrefix}%`)?.n ?? 0;

  beforeEach(() => {
    cfg = config();
    db = keep(openDb(cfg.dbPath, cfg.mode));
    now = 1_800_000_000_000;
    asked = [];
    chain = () => Promise.resolve(null);
  });

  it('takes one that the collector wallet signed and the chain confirms', async () => {
    const w = watcher();
    w.announce();
    expect(db.kvGet(LAUNCH_KV.listening)).toBe('yes');
    leave(CURVE, signed());
    leave(addr(0x90), { token: addr(0x91), signature: 'A'.repeat(86) + '==', at: now });
    const taken = await w.tick();
    expect(taken).toEqual({ network: 'testnet', token: TOKEN, curve: CURVE, savedAt: now });
    expect(readLaunch(cfg)).toEqual(taken);
    // Everything else that was waiting goes with it, and the keeper stops listening.
    expect(waiting()).toBe(0);
    expect(db.kvGet(LAUNCH_KV.refused)).toBeNull();
    expect(db.kvGet(LAUNCH_KV.listening)).not.toBe('yes');
  });

  it('does not take one signed by anybody else, and does not even ask the chain', async () => {
    leave(CURVE, signed(TOKEN, CURVE, wallet()));
    expect(await watcher().tick()).toBeNull();
    expect(asked).toEqual([]);
    expect(readLaunch(cfg)).toBeNull();
    expect(waiting()).toBe(0);
    expect(db.kvJson<{ curve: string; reason: string }>(LAUNCH_KV.refused)).toMatchObject({ curve: CURVE, reason: 'The request was not signed by the collector wallet.' });
  });

  it('does not take a signature made for another token, curve or network', async () => {
    const forOther = collector.sign(launchMessage(cfg.network, TOKEN, addr(0x73)));
    leave(CURVE, { token: TOKEN, signature: forOther, at: now });
    expect(await watcher().tick()).toBeNull();
    const forMainnet = collector.sign(launchMessage('mainnet', TOKEN, CURVE));
    leave(CURVE, { token: TOKEN, signature: forMainnet, at: now });
    expect(await watcher().tick()).toBeNull();
    expect(asked).toEqual([]);
    expect(existsSync(launchFileOf(cfg)!)).toBe(false);
  });

  it('does not take a signed one the chain does not confirm, and says why', async () => {
    chain = () => Promise.resolve('the curve is for another token');
    leave(CURVE, signed());
    expect(await watcher().tick()).toBeNull();
    expect(asked).toEqual([CURVE]);
    expect(readLaunch(cfg)).toBeNull();
    expect(db.kvJson<{ reason: string }>(LAUNCH_KV.refused)?.reason).toBe('the curve is for another token');
    expect(waiting()).toBe(0);
  });

  it('asks again while the chain cannot answer, for two minutes and no longer', async () => {
    chain = () => Promise.reject(new Error('the curve is not on the chain yet'));
    leave(CURVE, signed());
    const w = watcher();
    expect(await w.tick()).toBeNull();
    expect(waiting()).toBe(1);
    expect(db.kvGet(LAUNCH_KV.refused)).toBeNull();
    // The chain shows it a little later: taken on that look.
    now += 20_000;
    chain = () => Promise.resolve(null);
    expect(await w.tick()).toMatchObject({ token: TOKEN, curve: CURVE });

    // A second keeper, whose chain never answers.
    cfg = config();
    db = keep(openDb(cfg.dbPath, cfg.mode));
    chain = () => Promise.reject(new Error('rpc down'));
    leave(CURVE, signed());
    now += 121_000;
    expect(await watcher().tick()).toBeNull();
    expect(waiting()).toBe(0);
    expect(db.kvJson<{ reason: string }>(LAUNCH_KV.refused)?.reason).toMatch(/could not be checked.*rpc down/);
  });

  it('is not held up by requests nobody signed, however many stand in front', async () => {
    // Thirty made-up curves that sort before the real one, none of them signed by the collector wallet.
    for (let i = 0; i < 30; i++) leave(addr(0x200 + i), { token: addr(0x300 + i), signature: wallet().sign('x'), at: now });
    leave(CURVE, signed());
    const taken = await watcher().tick();
    expect(taken).toMatchObject({ token: TOKEN, curve: CURVE });
    // The chain was asked about the signed one only.
    expect(asked).toEqual([CURVE]);
    expect(waiting()).toBe(0);
  });

  it('takes a launch the keeper before it already saved, without being asked', async () => {
    // The old keeper took the launch while this one was waiting to start, so this one was started without it.
    writeLaunch(cfg, { network: cfg.network, token: TOKEN, curve: CURVE, savedAt: 5 });
    const w = watcher();
    w.announce();
    expect(await w.tick()).toEqual({ network: cfg.network, token: TOKEN, curve: CURVE, savedAt: 5 });
    expect(asked).toEqual([]);
    expect(db.kvGet(LAUNCH_KV.listening)).not.toBe('yes');
  });

  it('says so when the launch cannot be written down', async () => {
    // The place for the file is taken by a folder, as a volume that cannot be written would behave.
    mkdirSync(launchFileOf(cfg)!);
    leave(CURVE, signed());
    expect(await watcher().tick()).toBeNull();
    expect(db.kvJson<{ reason: string }>(LAUNCH_KV.refused)?.reason).toMatch(/could not save the launch/);
  });

  it('writes down whose signature counts, for the API', () => {
    watcher().announce();
    expect(db.kvGet(LAUNCH_KV.signer)).toBe(collector.address);
  });

  it('drops what is not a request at all without a word', async () => {
    leave(CURVE, 'not json');
    leave('not-an-address', signed());
    leave(addr(0x74), { token: addr(0x74), signature: 'x', at: now });
    expect(await watcher().tick()).toBeNull();
    expect(waiting()).toBe(0);
    expect(db.kvGet(LAUNCH_KV.refused)).toBeNull();
  });

  it('does not listen without a collector wallet, with a token already set, or in the demo', async () => {
    const cases: [KeeperConfig, RegExp][] = [
      [loadConfig({ KEEPER_MODE: 'dry-run', NETWORK: 'testnet', DB_PATH: cfg.dbPath }), /COLLECTOR_ADDRESS is not set/],
      [config({ TOKEN_ADDRESS: addr(0x80), CURVE_ADDRESS: addr(0x81) }), /already has its token/],
      [loadConfig({ KEEPER_MODE: 'demo', DB_PATH: cfg.dbPath }), /running the demo/],
    ];
    for (const [c, why] of cases) {
      expect(LaunchWatcher.notListening(c)).toMatch(why);
      cfg = { ...c, dbPath: cfg.dbPath };
      leave(CURVE, signed());
      const w = watcher();
      w.announce();
      expect(db.kvGet(LAUNCH_KV.listening)).toMatch(why);
      expect(await w.tick()).toBeNull();
      expect(asked).toEqual([]);
    }
  });
});

describe('the API passing a launch on', () => {
  const ORIGIN = 'http://localhost:3000';
  function world(over: Record<string, string> = {}) {
    const cfg = config(over);
    const writer = keep(openDb(cfg.dbPath, cfg.mode));
    const db = keep(openReadOnly(cfg.dbPath, cfg.mode)!);
    const notes = keep(new LaunchNoteWriter(cfg.dbPath));
    let now = 1_800_000_000_000;
    const app = createApp({ cfg, db: () => db, hint: () => undefined, launch: () => readLaunch(cfg), launchTry: (curve, value) => notes.write(curve, value), clock: { now: () => now } });
    const post = (body: unknown, ip = '10.0.0.1') =>
      app.request('/v1/launch', { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': ip }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const view = async (): Promise<LaunchResponse> => {
      now += 2_000;
      return (await (await app.request('/v1/launch')).json()) as LaunchResponse;
    };
    const good = () => ({ token: TOKEN, curve: CURVE, signature: collector.sign(launchMessage(cfg.network, TOKEN, CURVE)) });
    return { cfg, writer, app, post, view, good };
  }

  it('says the keeper is not ready until the keeper says it is', async () => {
    const w = world();
    expect(await w.view()).toMatchObject({ configured: false, tokenAddress: null, source: null, listening: false, notListening: expect.stringMatching(/not said it is ready/) });
    const res = await w.post(w.good());
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_listening');
  });

  it('leaves a well-formed request for the keeper and decides nothing itself', async () => {
    const w = world();
    w.writer.kvSet(LAUNCH_KV.listening, 'yes');
    expect(await w.view()).toMatchObject({ listening: true, notListening: null });
    const res = await w.post(w.good());
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'checking' });
    const left = w.writer.kvJson<{ token: string; signature: string; at: number }>(`${LAUNCH_KV.tryPrefix}${CURVE}`);
    expect(left).toMatchObject({ token: TOKEN, signature: w.good().signature });
    // Still no token: only the keeper can take it.
    expect(await w.view()).toMatchObject({ configured: false });
  });

  it('shows the token everywhere once the keeper has saved the launch', async () => {
    const w = world();
    w.writer.kvSet(LAUNCH_KV.listening, 'yes');
    writeLaunch(w.cfg, { network: w.cfg.network, token: TOKEN, curve: CURVE, savedAt: 1 });
    expect(await w.view()).toMatchObject({ configured: true, tokenAddress: TOKEN, curveAddress: CURVE, source: 'saved', listening: false, notListening: null, refused: null });
    const token = (await (await w.app.request('/v1/token')).json()) as { configured: boolean; address: string; buyUrl: string };
    expect(token).toMatchObject({ configured: true, address: TOKEN, buyUrl: buyLinkFor(TOKEN) });
    // Sending the same launch again is fine; another one is refused.
    expect((await w.post(w.good())).status).toBe(200);
    const other = await w.post({ ...w.good(), curve: addr(0x75) });
    expect(other.status).toBe(409);
    expect(((await other.json()) as { error: { code: string } }).error.code).toBe('already_set');
  });

  it('turns away what the collector wallet did not sign, once the keeper has said whose signature counts', async () => {
    const w = world();
    w.writer.kvSet(LAUNCH_KV.listening, 'yes');
    w.writer.kvSet(LAUNCH_KV.signer, collector.address);
    const forged = await w.post({ ...w.good(), signature: wallet().sign(launchMessage(w.cfg.network, TOKEN, CURVE)) });
    expect(forged.status).toBe(400);
    expect(((await forged.json()) as { error: { code: string } }).error.code).toBe('not_signed');
    // The real signature, sent with another curve, is not a signature for that curve.
    expect((await w.post({ ...w.good(), curve: addr(0x76) }, '10.0.0.5')).status).toBe(400);
    // Nothing was stored: nobody else can write over the owner's request or fill the list.
    expect(w.writer.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${LAUNCH_KV.tryPrefix}%`)?.n).toBe(0);
    expect((await w.post(w.good(), '10.0.0.6')).status).toBe(202);
  });

  it('passes on why the keeper did not take the last one', async () => {
    const w = world();
    w.writer.kvSet(LAUNCH_KV.listening, 'yes');
    w.writer.kvSetJson(LAUNCH_KV.refused, { curve: CURVE, reason: 'The request was not signed by the collector wallet.', at: 7 });
    expect((await w.view()).refused).toEqual({ curve: CURVE, reason: 'The request was not signed by the collector wallet.', at: 7 });
  });

  it('refuses what is not a request, the demo, and a flood', async () => {
    const w = world();
    w.writer.kvSet(LAUNCH_KV.listening, 'yes');
    expect((await w.post('not json')).status).toBe(400);
    expect((await w.post({ ...w.good(), token: 'nope' }, '10.0.0.2')).status).toBe(400);
    expect((await w.post({ ...w.good(), curve: TOKEN }, '10.0.0.2')).status).toBe(400);
    expect((await w.post({ ...w.good(), signature: 'short' }, '10.0.0.2')).status).toBe(400);
    // Six a minute from one address.
    for (let i = 0; i < 6; i++) await w.post(w.good(), '10.0.0.3');
    expect((await w.post(w.good(), '10.0.0.3')).status).toBe(429);
    // And no more once twenty are waiting, whoever sends them.
    for (let i = 0; i < 20; i++) w.writer.kvSet(`${LAUNCH_KV.tryPrefix}${addr(0x100 + i)}`, '{}');
    const busy = await w.post(w.good(), '10.0.0.4');
    expect(busy.status).toBe(429);
    expect(((await busy.json()) as { error: { code: string } }).error.code).toBe('busy');

    const demo = loadConfig({ KEEPER_MODE: 'demo', DB_PATH: join(dir, `db-${++n}`, 'keeper.sqlite') });
    openDb(demo.dbPath, demo.mode).close();
    const db = keep(openReadOnly(demo.dbPath, demo.mode)!);
    const app = createApp({ cfg: demo, db: () => db, hint: () => undefined, launch: () => null, launchTry: () => undefined });
    const res = await app.request('/v1/launch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(w.good()) });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('demo_mode');
    expect((await (await app.request('/v1/launch')).json()) as LaunchResponse).toMatchObject({ listening: false, notListening: expect.stringMatching(/running the demo/) });
  });
});
