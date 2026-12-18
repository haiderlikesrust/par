import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  profileMessage,
  type ProfileDetails,
  type ProfileResponse,
  type ProfilesResponse,
  type SearchResponse,
  type TradesResponse,
} from '@app/shared';
import bs58 from 'bs58';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/api/app';
import { loadConfig, type KeeperConfig } from '../src/config';
import { tradesBetween, type Leg } from '../src/core/trades';
import { NoteWriter, openDb, openReadOnly } from '../src/db';
import { createLogger } from '../src/log';
import { MAX_PROFILE_WAITING, PROFILE_KV, PROFILE_MAX_AGE_MS, ProfileWatcher } from '../src/profile';
import { cross, makeWorld, openAccount, poll, setMarks } from './helpers';

/** A wallet with a real key, so its signatures are real ones. */
function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { address: bs58.encode(raw), sign: (message: string): string => sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64') };
}

const dir = mkdtempSync(join(tmpdir(), 'mayday-explorer-'));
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
const log = createLogger('silent', 'test');
const T0 = 1_800_000_000_000;
const config = (): KeeperConfig => loadConfig({ KEEPER_MODE: 'dry-run', NETWORK: 'testnet', DB_PATH: join(dir, `db-${++n}`, 'keeper.sqlite') });

const leg = (qty: number, entryPx: number | null, markPx: number, leverage = 10): Leg => ({ qty, entryPx, markPx, leverage, margin: 'cross' });

describe('what changed in a position between two looks', () => {
  it('a position seen for the first time is an open, at its average entry price', () => {
    expect(tradesBetween(null, leg(2, 100, 101))).toEqual([
      { kind: 'open', side: 'long', qty: 2, px: 100, pxExact: true, qtyAfter: 2, pnl: null, leverage: 10, margin: 'cross' },
    ]);
    expect(tradesBetween(null, leg(-3, 50, 49))[0]).toMatchObject({ kind: 'open', side: 'short', qty: 3, px: 50, pxExact: true });
    // With no entry price the mark stands in, and the row says so.
    expect(tradesBetween(null, leg(2, null, 101))[0]).toMatchObject({ px: 101, pxExact: false });
  });

  it('an increase is priced from how far it moved the average entry', () => {
    // 2 at 100, then 3 at an average of 104: the third was bought at 112.
    const [t] = tradesBetween(leg(2, 100, 110), leg(3, 104, 111));
    expect(t).toMatchObject({ kind: 'increase', side: 'long', qty: 1, qtyAfter: 3, pxExact: true, pnl: null });
    expect(t!.px).toBeCloseTo(112, 9);
    // An average that gives no usable price falls back to the mark.
    expect(tradesBetween(leg(2, 100, 110), leg(3, 1_000, 111))[0]).toMatchObject({ px: 111, pxExact: false });
    expect(tradesBetween(leg(2, null, 110), leg(3, 104, 111))[0]).toMatchObject({ px: 111, pxExact: false });
  });

  it('a reduction and a close are valued at the mark, with the profit on the part closed', () => {
    expect(tradesBetween(leg(4, 100, 105), leg(1, 100, 106))).toEqual([
      { kind: 'reduce', side: 'long', qty: 3, px: 106, pxExact: false, qtyAfter: 1, pnl: 18, leverage: 10, margin: 'cross' },
    ]);
    // A short gains when the price falls.
    expect(tradesBetween(leg(-4, 100, 95), leg(-1, 100, 94))[0]).toMatchObject({ kind: 'reduce', side: 'short', qty: 3, pnl: 18 });
    // Gone: valued at the last mark seen for it.
    expect(tradesBetween(leg(2, 100, 90), null)).toEqual([
      { kind: 'close', side: 'long', qty: 2, px: 90, pxExact: false, qtyAfter: 0, pnl: -20, leverage: 10, margin: 'cross' },
    ]);
    expect(tradesBetween(leg(2, null, 90), null)[0]).toMatchObject({ kind: 'close', pnl: null });
  });

  it('a flip is a close of the old side and an open of the new one', () => {
    const out = tradesBetween(leg(2, 100, 104), leg(-1, 103, 103));
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ kind: 'close', side: 'long', qty: 2, px: 103, qtyAfter: 0, pnl: 6 });
    expect(out[1]).toMatchObject({ kind: 'open', side: 'short', qty: 1, px: 103, pxExact: true });
  });

  it('nothing changed, or nothing usable, is no trade', () => {
    expect(tradesBetween(leg(2, 100, 104), leg(2, 100, 109))).toEqual([]);
    expect(tradesBetween(leg(2, 100, 104), { ...leg(2, 100, 104, 50), margin: 'isolated' })).toEqual([]);
    expect(tradesBetween(null, null)).toEqual([]);
    expect(tradesBetween(null, leg(0, 100, 104))).toEqual([]);
    expect(tradesBetween(leg(2, 100, 104), leg(3, 100, Number.NaN))).toEqual([]);
    expect(tradesBetween(null, leg(Number.NaN, 100, 104))).toEqual([]);
  });
});

describe('the scan recording trades for the explorer', () => {
  const H = wallet().address;
  const rows = (w: ReturnType<typeof makeWorld>) =>
    w.ctx.db.all<{ address: string; symbol: string; kind: string; side: string; qty: number; px: number; px_exact: number; qty_after: number; pnl: number | null }>(
      'SELECT address, symbol, kind, side, qty, px, px_exact, qty_after, pnl FROM trades ORDER BY id',
    );

  it('writes an open, an increase, a reduction and a close as the position changes, for a wallet that holds nothing', async () => {
    const w = makeWorld();
    openAccount(w, H, 5_000, [cross('SOL', 10, 100)]);
    await poll(w, H);
    expect(rows(w)).toEqual([{ address: H, symbol: 'PERP_SOL_USDC', kind: 'open', side: 'long', qty: 10, px: 100, px_exact: 1, qty_after: 10, pnl: null }]);

    // The same position again is no trade.
    w.clock.advance(5_000);
    await poll(w, H);
    expect(rows(w)).toHaveLength(1);

    w.clock.advance(5_000);
    openAccount(w, H, 5_000, [cross('SOL', 15, 102)]);
    await poll(w, H);
    expect(rows(w)[1]).toMatchObject({ kind: 'increase', qty: 5, qty_after: 15, px_exact: 1 });
    expect(rows(w)[1]!.px).toBeCloseTo(106, 6);

    w.clock.advance(5_000);
    setMarks(w, { SOL: 110 });
    openAccount(w, H, 5_000, [cross('SOL', 6, 102)]);
    await poll(w, H);
    expect(rows(w)[2]).toMatchObject({ kind: 'reduce', qty: 9, qty_after: 6, px: 110, px_exact: 0, pnl: 72 });

    // Gone from two scans in a row: closed, at the last mark seen.
    w.venue.setPositions(H, []);
    w.clock.advance(5_000);
    await w.jobs.monitor.scan();
    expect(rows(w)).toHaveLength(3);
    w.clock.advance(5_000);
    await w.jobs.monitor.scan();
    expect(rows(w)[3]).toMatchObject({ kind: 'close', qty: 6, qty_after: 0, px: 110, px_exact: 0, pnl: 48 });
    expect(rows(w)).toHaveLength(4);
  });

  it('goes on scanning when the history cannot be written', async () => {
    const w = makeWorld();
    w.ctx.db.run('DROP TABLE trades');
    openAccount(w, H, 5_000, [cross('SOL', 10, 100)]);
    await expect(poll(w, H)).resolves.toBeDefined();
    expect(w.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM positions')?.n).toBe(1);
  });
});

describe('the keeper keeping profiles', () => {
  const DETAILS: ProfileDetails = { username: 'Tide_Runner', bio: 'Longs only.', x: 'tiderunner' };

  function world() {
    const cfg = config();
    const db = keep(openDb(cfg.dbPath, cfg.mode));
    const state = { now: T0 };
    const watcher = new ProfileWatcher({ cfg, db, clock: { now: () => state.now }, log });
    const leave = (address: string, value: unknown): void => db.kvSet(`${PROFILE_KV.tryPrefix}${address}`, typeof value === 'string' ? value : JSON.stringify(value));
    const signed = (by: ReturnType<typeof wallet>, details: ProfileDetails = DETAILS, at = state.now, as = by.address) => ({
      details,
      at,
      signature: by.sign(profileMessage(cfg.network, as, details, at)),
    });
    const kept = (address: string) => db.get<{ username: string; name_key: string; bio: string; x: string; signed_at: number }>('SELECT username, name_key, bio, x, signed_at FROM profiles WHERE address = ?', address);
    const refusal = (address: string): string | undefined => db.kvJson<{ reason: string }>(`${PROFILE_KV.refusedPrefix}${address}`)?.reason;
    return { cfg, db, state, watcher, leave, signed, kept, refusal };
  }

  it('keeps a profile the wallet itself signed', () => {
    const w = world();
    const a = wallet();
    w.leave(a.address, w.signed(a));
    expect(w.watcher.tick()).toBe(1);
    expect(w.kept(a.address)).toEqual({ username: 'Tide_Runner', name_key: 'tide_runner', bio: 'Longs only.', x: 'tiderunner', signed_at: T0 });
    expect(w.refusal(a.address)).toBeUndefined();
    expect(w.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${PROFILE_KV.tryPrefix}%`)?.n).toBe(0);
  });

  it('does not keep one another wallet signed, and notes nothing against the wallet named', () => {
    const w = world();
    const a = wallet();
    const thief = wallet();
    // Signed by the thief, for the thief's own address, left under the victim's.
    w.leave(a.address, w.signed(thief));
    // Signed by the thief over a message naming the victim.
    w.leave(thief.address, w.signed(thief, DETAILS, w.state.now, a.address));
    expect(w.watcher.tick()).toBe(0);
    expect(w.kept(a.address)).toBeUndefined();
    expect(w.kept(thief.address)).toBeUndefined();
    expect(w.refusal(a.address)).toBeUndefined();
  });

  it('does not keep one signed for the other network, or one that is not a profile', () => {
    const w = world();
    const a = wallet();
    w.leave(a.address, { details: DETAILS, at: T0, signature: a.sign(profileMessage('mainnet', a.address, DETAILS, T0)) });
    expect(w.watcher.tick()).toBe(0);
    for (const bad of ['junk', { details: { ...DETAILS, username: 'ab' }, at: T0, signature: 'x' }, { details: { ...DETAILS, username: 'admin' }, at: T0 }, { details: DETAILS }]) {
      w.leave(a.address, bad);
      expect(w.watcher.tick()).toBe(0);
    }
    expect(w.kept(a.address)).toBeUndefined();
  });

  it('gives a name to the first wallet that saved it, whatever the capitals', () => {
    const w = world();
    const a = wallet();
    const b = wallet();
    w.leave(a.address, w.signed(a));
    expect(w.watcher.tick()).toBe(1);
    w.leave(b.address, w.signed(b, { ...DETAILS, username: 'TIDE_runner' }));
    expect(w.watcher.tick()).toBe(0);
    expect(w.kept(b.address)).toBeUndefined();
    expect(w.refusal(b.address)).toBe('That name is taken.');
    // Another name is fine, and clears the note.
    w.state.now += 1_000;
    w.leave(b.address, w.signed(b, { username: 'Other_One', bio: '', x: '' }));
    expect(w.watcher.tick()).toBe(1);
    expect(w.refusal(b.address)).toBeUndefined();
  });

  it('lets a wallet change its name, which frees the old one', () => {
    const w = world();
    const a = wallet();
    const b = wallet();
    w.leave(a.address, w.signed(a));
    w.watcher.tick();
    w.state.now += 60_000;
    w.leave(a.address, w.signed(a, { username: 'New_Name', bio: 'Changed.', x: '' }));
    expect(w.watcher.tick()).toBe(1);
    expect(w.kept(a.address)).toMatchObject({ username: 'New_Name', bio: 'Changed.', signed_at: T0 + 60_000 });
    w.leave(b.address, w.signed(b));
    expect(w.watcher.tick()).toBe(1);
    expect(w.kept(b.address)).toMatchObject({ username: 'Tide_Runner' });
  });

  it('never takes an older save over a newer one, or one signed too long ago', () => {
    const w = world();
    const a = wallet();
    const old = w.signed(a, { username: 'Old_Name', bio: '', x: '' }, T0);
    w.state.now = T0 + 60_000;
    w.leave(a.address, w.signed(a));
    w.watcher.tick();
    // The earlier signature, sent again.
    w.leave(a.address, old);
    expect(w.watcher.tick()).toBe(0);
    expect(w.kept(a.address)).toMatchObject({ username: 'Tide_Runner' });

    const b = wallet();
    const stale = w.signed(b, DETAILS, T0);
    w.state.now = T0 + PROFILE_MAX_AGE_MS + 61_000;
    w.leave(b.address, stale);
    expect(w.watcher.tick()).toBe(0);
    expect(w.refusal(b.address)).toMatch(/signed too long ago/);
  });
});

describe('the explorer over the API', () => {
  const ORIGIN = 'http://localhost:3000';
  const code = async (res: Response): Promise<string> => ((await res.json()) as { error: { code: string } }).error.code;

  function world() {
    const cfg = config();
    const writer = keep(openDb(cfg.dbPath, cfg.mode));
    const db = keep(openReadOnly(cfg.dbPath, cfg.mode)!);
    const notes = keep(new NoteWriter(cfg.dbPath, 'profiletry:'));
    const state = { now: T0 };
    const app = createApp({ cfg, db: () => db, hint: () => undefined, profileTry: (address, value) => notes.write(address, value), clock: { now: () => state.now } });
    const keeper = new ProfileWatcher({ cfg, db: writer, clock: { now: () => state.now }, log });
    const post = (body: unknown, ip = '10.0.0.1') =>
      app.request('/v1/profile', { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': ip }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const get = async <T>(path: string): Promise<T> => {
      state.now += 6_000;
      return (await (await app.request(path)).json()) as T;
    };
    const good = (by: ReturnType<typeof wallet>, details: ProfileDetails, at = state.now) => ({
      address: by.address,
      details,
      at,
      signature: by.sign(profileMessage(cfg.network, by.address, details, at)),
    });
    const save = async (by: ReturnType<typeof wallet>, details: ProfileDetails): Promise<void> => {
      state.now += 1_000;
      const res = await post(good(by, details), `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`);
      expect(res.status).toBe(202);
      keeper.tick();
    };
    const trade = (address: string, kind: string, qty: number, px: number, pnl: number | null, ts = state.now, symbol = 'PERP_SOL_USDC'): void => {
      writer.run(
        `INSERT INTO trades (address, symbol, ts, kind, side, qty, px, px_exact, qty_after, pnl, leverage, margin_mode) VALUES (?, ?, ?, ?, 'long', ?, ?, 1, ?, ?, 20, 'cross')`,
        address,
        symbol,
        ts,
        kind,
        qty,
        px,
        kind === 'close' ? 0 : qty,
        pnl,
      );
    };
    return { cfg, writer, app, keeper, state, post, get, good, save, trade };
  }

  it('answers "not started" until a keeper that keeps profiles has run', async () => {
    const w = world();
    const res = await w.app.request('/v1/search?q=tide');
    expect(res.status).toBe(503);
    expect((await w.post(w.good(wallet(), { username: 'Tide_Runner', bio: '', x: '' }))).status).toBe(503);
  });

  it('leaves a signed profile for the keeper, and shows it once the keeper kept it', async () => {
    const w = world();
    w.keeper.announce();
    const a = wallet();
    const before = await w.get<ProfileResponse>(`/v1/profile/${a.address}`);
    expect(before.profile).toEqual({ address: a.address, username: null, bio: '', x: '', createdAt: null, updatedAt: null });
    expect(before).toMatchObject({ canSave: true, refused: null, tier: null, stats: { trades: 0, volumeUsd: 0, pnlUsd: 0 }, payments: [] });

    const res = await w.post(w.good(a, { username: 'Tide_Runner', bio: 'Longs only.', x: 'tiderunner' }));
    expect(res.status).toBe(202);
    // The API decided nothing: the profile is not there until the keeper has looked.
    expect((await w.get<ProfileResponse>(`/v1/profile/${a.address}`)).profile.username).toBeNull();
    expect(w.keeper.tick()).toBe(1);

    const after = await w.get<ProfileResponse>(`/v1/profile/${a.address}`);
    expect(after.profile).toMatchObject({ address: a.address, username: 'Tide_Runner', bio: 'Longs only.', x: 'tiderunner' });
    // By name too, whatever the capitals.
    expect((await w.get<ProfileResponse>('/v1/profile/tide_RUNNER')).profile.address).toBe(a.address);
    const none = await w.app.request('/v1/profile/nobody_here');
    expect(none.status).toBe(404);
  });

  it('turns away what the wallet did not sign, what is malformed, and a name already taken', async () => {
    const w = world();
    w.keeper.announce();
    const a = wallet();
    const b = wallet();
    const details = { username: 'Tide_Runner', bio: '', x: '' };

    const forged = { ...w.good(b, details), address: a.address };
    const r1 = await w.post(forged);
    expect([r1.status, await code(r1)]).toEqual([400, 'not_signed']);

    const r2 = await w.post({ ...w.good(a, details), details: { ...details, username: 'no spaces' } });
    expect([r2.status, await code(r2)]).toEqual([400, 'bad_details']);
    const r3 = await w.post({ ...w.good(a, details), details: { ...details, username: 'admin' } });
    expect(await ((await r3.json()) as { error: { message: string } }).error.message).toBe('That name is reserved.');
    const r4 = await w.post({ ...w.good(a, details, T0 - PROFILE_MAX_AGE_MS - 1) });
    expect([r4.status, await code(r4)]).toEqual([400, 'bad_time']);
    const r5 = await w.post({ ...w.good(a, details), signature: 'short' });
    expect([r5.status, await code(r5)]).toEqual([400, 'bad_signature']);
    const r6 = await w.post({ ...w.good(a, details), address: 'not-an-address' });
    expect([r6.status, await code(r6)]).toEqual([400, 'bad_address']);
    expect(w.writer.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${PROFILE_KV.tryPrefix}%`)?.n).toBe(0);

    await w.save(a, details);
    const taken = await w.post(w.good(b, { ...details, username: 'TIDE_RUNNER' }), '10.0.0.9');
    expect([taken.status, await code(taken)]).toEqual([409, 'taken']);
  });

  it('limits saves from one address, and stops taking them while many wait', async () => {
    const w = world();
    w.keeper.announce();
    const a = wallet();
    const details = { username: 'Tide_Runner', bio: '', x: '' };
    for (let i = 0; i < 6; i++) expect((await w.post(w.good(a, details), '10.9.9.9')).status).toBe(202);
    const seventh = await w.post(w.good(a, details), '10.9.9.9');
    expect([seventh.status, await code(seventh)]).toEqual([429, 'rate_limited']);
    // One wallet has one save waiting, however often it presses.
    expect(w.writer.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${PROFILE_KV.tryPrefix}%`)?.n).toBe(1);

    for (let i = 0; i < MAX_PROFILE_WAITING; i++) w.writer.kvSet(`${PROFILE_KV.tryPrefix}filler${i}`, '{}');
    const busy = await w.post(w.good(wallet(), { username: 'Someone_Else', bio: '', x: '' }), '10.9.9.10');
    expect([busy.status, await code(busy)]).toEqual([429, 'busy']);
  });

  it('finds people by name, by part of a name, and by address', async () => {
    const w = world();
    w.keeper.announce();
    const a = wallet();
    const b = wallet();
    const c = wallet();
    await w.save(a, { username: 'tide', bio: 'First.', x: '' });
    await w.save(b, { username: 'Tide_Runner', bio: '', x: '' });
    await w.save(c, { username: 'low_tide', bio: '', x: '' });

    const names = (r: SearchResponse): (string | null)[] => r.items.map((i) => i.username);
    // Names that start with it first, shortest first; then names that contain it.
    expect(names(await w.get<SearchResponse>('/v1/search?q=TIDE'))).toEqual(['tide', 'Tide_Runner', 'low_tide']);
    expect(names(await w.get<SearchResponse>('/v1/search?q=%40runner'))).toEqual(['Tide_Runner']);
    // An underscore is a character of the name, not a wildcard.
    expect(names(await w.get<SearchResponse>('/v1/search?q=e_r'))).toEqual(['Tide_Runner']);
    expect(names(await w.get<SearchResponse>('/v1/search?q=exr'))).toEqual([]);
    expect((await w.get<SearchResponse>('/v1/search?q=t')).items).toEqual([]);

    // A whole address is always an answer, with the name when it has one.
    expect((await w.get<SearchResponse>(`/v1/search?q=${a.address}`)).items[0]).toMatchObject({ address: a.address, username: 'tide', bio: 'First.' });
    const stranger = wallet().address;
    expect((await w.get<SearchResponse>(`/v1/search?q=${stranger}`)).items).toEqual([{ address: stranger, username: null, bio: '', tier: null }]);
    // The start of an address finds a wallet that has traded, capitals kept apart.
    w.trade(stranger, 'open', 1, 100, null);
    expect((await w.get<SearchResponse>(`/v1/search?q=${stranger.slice(0, 6)}`)).items.map((i) => i.address)).toContain(stranger);

    const list = await w.get<ProfilesResponse>('/v1/profiles?limit=2');
    expect(list.total).toBe(3);
    expect(list.items.map((p) => p.username)).toEqual(['low_tide', 'Tide_Runner']);
  });

  it('lists the trades of one wallet and of everyone, newest first, in pages, with the names', async () => {
    const w = world();
    w.keeper.announce();
    const a = wallet();
    const b = wallet();
    await w.save(a, { username: 'tide', bio: '', x: '' });
    w.trade(a.address, 'open', 2, 100, null, T0 + 1_000);
    w.trade(b.address, 'open', 1, 50, null, T0 + 2_000, 'PERP_BTC_USDC');
    w.trade(a.address, 'close', 2, 110, 20, T0 + 3_000);
    // The exchange reported a liquidation of that wallet in that market at that moment.
    w.writer.run(
      `INSERT INTO liquidations (address, venue_key, ts, symbol, coin, qty, mark_px, loss, eligible, reason_code) VALUES (?, 'k1', ?, 'PERP_SOL_USDC', 'SOL', 2, 110, 0, 0, 'NOT_HOLDER')`,
      a.address,
      T0 + 2_500,
    );

    const all = await w.get<TradesResponse>('/v1/trades');
    expect(all.items.map((t) => [t.username, t.coin, t.kind])).toEqual([
      ['tide', 'SOL', 'close'],
      [null, 'BTC', 'open'],
      ['tide', 'SOL', 'open'],
    ]);
    expect(all.items[0]).toMatchObject({ address: a.address, side: 'long', size: 2, px: 110, pxExact: true, valueUsd: 220, sizeAfter: 0, pnlUsd: 20, leverage: 20, margin: 'cross', liquidated: true });
    expect(all.items[2]).toMatchObject({ liquidated: false, pnlUsd: null });

    const mine = await w.get<TradesResponse>(`/v1/trades?address=${a.address}&limit=1`);
    expect(mine.items.map((t) => t.kind)).toEqual(['close']);
    expect(mine.nextCursor).toBe(mine.items[0]!.id);
    const next = await w.get<TradesResponse>(`/v1/trades?address=${a.address}&limit=1&cursor=${mine.nextCursor}`);
    expect(next.items.map((t) => t.kind)).toEqual(['open']);
    expect(next.nextCursor).toBeNull();
    expect((await w.app.request('/v1/trades?address=nope')).status).toBe(400);

    const p = await w.get<ProfileResponse>(`/v1/profile/${a.address}`);
    expect(p.stats).toMatchObject({ trades: 2, volumeUsd: 420, pnlUsd: 20, firstTradeAt: T0 + 1_000, lastTradeAt: T0 + 3_000, liquidations: 1, rescues: 0, rescuedUsd: 0, refundedUsd: 0 });
  });
});
