import { ALERT_THRESHOLD_PCT, dangerStep, telegramLink, toMicro, type AlertsResponse } from '@app/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { TELEGRAM_TOKEN_ENV, alertRoutes, startAlerts, takeTelegramToken } from '../src/alerts';
import { parseCommand } from '../src/alerts/messages';
import { AlertService, OLD_EVENT_MS, STALE_SCAN_MS } from '../src/alerts/service';
import { AlertStore, MAX_PER_CHAT, alertsPath } from '../src/alerts/store';
import { Telegram, TelegramError, type Fetch } from '../src/alerts/telegram';
import { createApp } from '../src/api/app';
import { testConfig } from '../src/config';
import { emitEvent, openDb, type Store } from '../src/db';
import type { Logger } from '../src/log';
import { T0, addr } from './helpers';

/* A token in the right shape that is nobody's: made up for these tests, and no bot answers to it. */
const TOKEN = '1234567890:TEST_token_made_up_for_the_tests_0000';
const BOT = 'mayday_test_bot';

const WALLET = addr(1);
const OTHER = addr(2);
const CHAT = 5001;

interface Sent {
  chat: number;
  text: string;
}

/** Telegram, faked: what it was asked, and one failure to hand out on the next message. */
function fakeTelegram() {
  const sent: Sent[] = [];
  const calls: string[] = [];
  const state: { fail: { code: number; description: string; retryAfter?: number } | 'network' | null } = { fail: null };
  const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn: Fetch = (input, init) => {
    const url = String(input);
    const method = url.slice(url.lastIndexOf('/') + 1);
    calls.push(method);
    const body = JSON.parse(String(init?.body ?? '{}')) as { chat_id?: number; text?: string };
    if (method === 'getMe') return Promise.resolve(answer({ ok: true, result: { username: BOT } }));
    if (method === 'sendMessage') {
      const fail = state.fail;
      state.fail = null;
      // The way a real failure looks: the address, token and all, in the error's text.
      if (fail === 'network') return Promise.reject(new TypeError(`fetch failed: ${url}`));
      if (fail) {
        return Promise.resolve(
          answer({ ok: false, error_code: fail.code, description: fail.description, parameters: fail.retryAfter ? { retry_after: fail.retryAfter } : undefined }, fail.code),
        );
      }
      sent.push({ chat: body.chat_id ?? 0, text: body.text ?? '' });
      return Promise.resolve(answer({ ok: true, result: { message_id: sent.length } }));
    }
    if (method === 'getUpdates') {
      // As the real one does: it holds the request open for a while, and lets go when it is aborted.
      return new Promise<Response>((resolve, reject) => {
        const id = setTimeout(() => resolve(answer({ ok: true, result: [] })), 20);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(id);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    return Promise.resolve(answer({ ok: true, result: true }));
  };
  return { sent, calls, state, fetchFn };
}

function capture(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const write = (m: string, f?: Record<string, unknown>): void => void lines.push(`${m} ${JSON.stringify(f ?? {})}`);
  const log: Logger & { lines: string[] } = { lines, debug: write, info: write, warn: write, error: write, child: () => log };
  return log;
}

interface Rig {
  db: Store;
  store: AlertStore;
  service: AlertService;
  tg: ReturnType<typeof fakeTelegram>;
  log: ReturnType<typeof capture>;
  clock: { t: number; now(): number };
  say(text: string, chat?: number): Promise<void>;
}

const rigs: Rig[] = [];

async function rig(mode: 'dry-run' | 'live' = 'live', withDb = true): Promise<Rig> {
  const db = openDb(':memory:', mode);
  const store = new AlertStore(':memory:');
  const tg = fakeTelegram();
  const log = capture();
  const clock = { t: T0, now: () => clock.t };
  db.kvSet('last_scan_at', clock.t);
  const service = new AlertService({
    cfg: { mode, network: 'mainnet' },
    log,
    db: () => (withDb ? db : null),
    telegram: new Telegram(TOKEN, tg.fetchFn),
    store,
    clock,
  });
  await service.identify();
  let n = 0;
  const say = (text: string, chat = CHAT): Promise<void> =>
    service.handle({ update_id: ++n, message: { message_id: n, text, chat: { id: chat, type: 'private' } } });
  const r: Rig = { db, store, service, tg, log, clock, say };
  rigs.push(r);
  return r;
}

afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.service.stop();
    r.db.close();
  }
});

/** A payment that landed, with the event the keeper writes for it in the same moment. */
function landed(r: Rig, kind: 'rescue' | 'refund', address: string, usd: number, opts: { sig?: string; note?: string | null; coin?: string } = {}): void {
  const now = r.clock.now();
  const dry = opts.note === 'dry-run: not sent';
  r.db.run(
    'INSERT INTO sends (kind, ref_id, destination, amount, status, ts_created, ts_confirmed, sig) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
    kind,
    address,
    toMicro(usd),
    dry ? 'dry' : 'confirmed',
    now,
    now,
    dry ? null : (opts.sig ?? `sig${Math.random().toString(36).slice(2)}`),
  );
  emitEvent(r.db, { ts: now, type: kind, address, amount: toMicro(usd), coin: opts.coin ?? 'SOL', note: opts.note ?? (kind === 'refund' ? 'partial' : null) });
}

function position(r: Rig, address: string, symbol: string, mark: number, liq: number | null, qty = 1): void {
  const now = r.clock.now();
  r.db.run(
    `INSERT INTO positions (address, symbol, qty, entry_px, mark_px, margin_mode, leverage, liq_px, notional, first_seen_ts, seen_count, last_increase_ts, updated_ts)
     VALUES (?, ?, ?, ?, ?, 'cross', 20, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (address, symbol) DO UPDATE SET mark_px = excluded.mark_px, liq_px = excluded.liq_px, updated_ts = excluded.updated_ts`,
    address,
    symbol,
    qty,
    mark,
    mark,
    liq,
    toMicro(Math.abs(qty) * mark),
    now,
    now,
    now,
  );
  r.db.kvSet('last_scan_at', now);
}

describe('the rule for "close to liquidation"', () => {
  const look = (distancePct: number | null) => [{ key: 'PERP_SOL_USDC', distancePct }];

  it('fires once on the way down and not again while it stays there', () => {
    const first = dangerStep([], look(4.9), 5);
    expect(first.fire.map((l) => l.key)).toEqual(['PERP_SOL_USDC']);
    expect(first.flagged).toEqual(['PERP_SOL_USDC']);
    const second = dangerStep(first.flagged, look(3), 5);
    expect(second.fire).toEqual([]);
    expect(second.flagged).toEqual(['PERP_SOL_USDC']);
  });

  it('is armed again only past the threshold plus two points', () => {
    // Back over the line, but inside the gap: still flagged, so a price sitting on the line says nothing.
    expect(dangerStep(['PERP_SOL_USDC'], look(6.9), 5)).toEqual({ flagged: ['PERP_SOL_USDC'], fire: [] });
    expect(dangerStep(['PERP_SOL_USDC'], look(7), 5)).toEqual({ flagged: [], fire: [] });
    // And from there it can fire again.
    expect(dangerStep([], look(4), 5).fire).toHaveLength(1);
  });

  it('says nothing at or above the threshold, and forgets a position that is gone', () => {
    expect(dangerStep([], look(5), 5)).toEqual({ flagged: [], fire: [] });
    expect(dangerStep(['PERP_SOL_USDC'], [], 5)).toEqual({ flagged: [], fire: [] });
  });

  it('leaves a position with no liquidation price as it was', () => {
    expect(dangerStep([], look(null), 5)).toEqual({ flagged: [], fire: [] });
    expect(dangerStep(['PERP_SOL_USDC'], look(null), 5)).toEqual({ flagged: ['PERP_SOL_USDC'], fire: [] });
  });

  it('builds the link the site opens, with the address as it is', () => {
    expect(telegramLink(BOT, WALLET)).toBe(`https://t.me/${BOT}?start=${WALLET}`);
  });
});

describe('what people type to the bot', () => {
  it('takes the site’s link, a typed command and a bare address the same way', () => {
    for (const text of [`/start ${WALLET}`, `/watch ${WALLET}`, `  ${WALLET}  `, `/watch@${BOT} ${WALLET}`]) {
      expect(parseCommand(text, BOT)).toEqual({ kind: 'watch', address: WALLET });
    }
  });

  it('keeps the capitals of an address: another case is another wallet', () => {
    const cmd = parseCommand(`/watch ${WALLET}`, BOT);
    expect(cmd).toEqual({ kind: 'watch', address: WALLET });
    expect(parseCommand(`/watch ${WALLET.toLowerCase()}x`, BOT)).toEqual({ kind: 'bad-address', typed: `${WALLET.toLowerCase()}x` });
  });

  it('greets a bare /start, and says so when what follows is no address', () => {
    expect(parseCommand('/start', BOT)).toEqual({ kind: 'hello' });
    expect(parseCommand('/start hello', BOT)).toEqual({ kind: 'bad-address', typed: 'hello' });
    expect(parseCommand('/watch', BOT)).toEqual({ kind: 'bad-address', typed: '' });
  });

  it('reads stop, status and threshold', () => {
    expect(parseCommand('/stop', BOT)).toEqual({ kind: 'stop', address: null });
    expect(parseCommand(`/stop ${WALLET}`, BOT)).toEqual({ kind: 'stop', address: WALLET });
    expect(parseCommand('/status', BOT)).toEqual({ kind: 'status' });
    expect(parseCommand('/threshold 3', BOT)).toEqual({ kind: 'threshold', pct: 3 });
    expect(parseCommand('/threshold 7.5%', BOT)).toEqual({ kind: 'threshold', pct: 7.5 });
    for (const bad of ['/threshold', '/threshold 0', '/threshold 80', '/threshold lots']) {
      expect(parseCommand(bad, BOT)).toEqual({ kind: 'threshold', pct: null });
    }
  });

  it('answers anything else with help, and a command for another bot with nothing', () => {
    expect(parseCommand('hello there', BOT)).toEqual({ kind: 'help' });
    expect(parseCommand('/whatever', BOT)).toEqual({ kind: 'help' });
    expect(parseCommand(`/watch@some_other_bot ${WALLET}`, BOT)).toBeNull();
  });
});

describe('the bot', () => {
  it('starts watching from the site’s link, and says what it will send', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    expect(r.store.ofChat(CHAT).map((s) => s.address)).toEqual([WALLET]);
    expect(r.store.ofChat(CHAT)[0]?.threshold).toBe(ALERT_THRESHOLD_PCT);
    expect(r.tg.sent).toHaveLength(1);
    expect(r.tg.sent[0]?.text).toMatch(/^<b>Watching/);
    expect(r.tg.sent[0]?.text).toContain('within 5% of its liquidation price');
    expect(r.tg.sent[0]?.text).toContain('never a guarantee');

    await r.say(`/watch ${WALLET}`);
    expect(r.tg.sent[1]?.text).toMatch(/^<b>Already watching/);
    expect(r.store.count()).toBe(1);
  });

  it('never announces what happened before the watch began', async () => {
    const r = await rig();
    landed(r, 'rescue', WALLET, 50);
    landed(r, 'refund', WALLET, 20);
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;
    await r.service.sweep();
    expect(r.tg.sent).toEqual([]);
  });

  it('announces a rescue once, with its transaction, and never twice', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;

    landed(r, 'rescue', WALLET, 120, { sig: 'RescueSig111' });
    landed(r, 'rescue', OTHER, 999); // somebody else's: nobody here watches it
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);
    const text = r.tg.sent[0]?.text ?? '';
    expect(text).toContain('<b>Rescue sent: $120.00</b>');
    expect(text).toContain('https://solscan.io/tx/RescueSig111');
    expect(text).toContain(`/me?address=${WALLET}`);

    await r.service.sweep();
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);
  });

  it('tells every chat that watches the wallet, and only those', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`, 1);
    await r.say(`/start ${WALLET}`, 2);
    await r.say(`/start ${OTHER}`, 3);
    r.tg.sent.length = 0;
    landed(r, 'refund', WALLET, 40, { note: 'paid in full' });
    await r.service.sweep();
    expect(r.tg.sent.map((s) => s.chat).sort()).toEqual([1, 2]);
    expect(r.tg.sent[0]?.text).toContain('<b>Refund paid: $40.00</b>');
    expect(r.tg.sent[0]?.text).toContain('paid in full');
  });

  it('calls a rehearsal a rehearsal', async () => {
    const r = await rig('dry-run');
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;
    landed(r, 'rescue', WALLET, 75, { note: 'dry-run: not sent' });
    await r.service.sweep();
    expect(r.tg.sent[0]?.text).toContain('Rehearsal: a rescue of $75.00 would have been sent');
    expect(r.tg.sent[0]?.text).toContain('No money moved');
    expect(r.tg.sent[0]?.text).not.toContain('solscan');
  });

  it('says where a liquidation stands in the refund queue', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;
    const now = r.clock.now();
    r.db.run("INSERT INTO refund_queue (seq, address, coin, loss, owed, paid, status, ts) VALUES (1, ?, 'BTC', ?, ?, 0, 'open', ?)", OTHER, toMicro(10), toMicro(10), now);
    r.db.run("INSERT INTO refund_queue (seq, address, coin, loss, owed, paid, status, ts) VALUES (2, ?, 'SOL', ?, ?, 0, 'open', ?)", WALLET, toMicro(300), toMicro(240), now);
    emitEvent(r.db, { ts: now, type: 'liquidation', address: WALLET, amount: toMicro(300), coin: 'SOL', note: 'queued #2' });
    emitEvent(r.db, { ts: now, type: 'liquidation', address: WALLET, amount: toMicro(80), coin: 'ETH', note: 'UNCOVERED_MARKETS' });
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(2);
    expect(r.tg.sent[0]?.text).toContain('Loss counted: $300.00. It joined the refund queue: $240.00 owed, place 2 in line.');
    expect(r.tg.sent[0]?.text).toContain('best effort, never a guarantee');
    expect(r.tg.sent[1]?.text).toContain('It did not join the refund queue: that market is not covered.');
  });

  it('warns once when a position comes close, and again only after it has recovered', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;

    position(r, WALLET, 'PERP_SOL_USDC', 100, 90); // 10% away
    await r.service.sweep();
    expect(r.tg.sent).toEqual([]);

    position(r, WALLET, 'PERP_SOL_USDC', 100, 97); // 3%
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);
    expect(r.tg.sent[0]?.text).toContain('<b>SOL long is 3% from liquidation</b>');
    expect(r.tg.sent[0]?.text).toContain('Best effort, never a guarantee');

    await r.service.sweep();
    position(r, WALLET, 'PERP_SOL_USDC', 100, 94); // 6%: over the line, inside the gap
    await r.service.sweep();
    position(r, WALLET, 'PERP_SOL_USDC', 100, 96); // 4% again
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);

    position(r, WALLET, 'PERP_SOL_USDC', 100, 92); // 8%: recovered
    await r.service.sweep();
    position(r, WALLET, 'PERP_SOL_USDC', 100, 96);
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(2);
  });

  it('uses the threshold the chat chose', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    await r.say('/threshold 2');
    r.tg.sent.length = 0;
    position(r, WALLET, 'PERP_SOL_USDC', 100, 97);
    await r.service.sweep();
    expect(r.tg.sent).toEqual([]);
    position(r, WALLET, 'PERP_SOL_USDC', 100, 98.5);
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);
  });

  it('says nothing about positions when the keeper has stopped looking', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;
    position(r, WALLET, 'PERP_SOL_USDC', 100, 99);
    r.clock.t += STALE_SCAN_MS + 1;
    await r.service.sweep();
    expect(r.tg.sent).toEqual([]);
    // The keeper looks again: now it is news.
    position(r, WALLET, 'PERP_SOL_USDC', 100, 99);
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);
  });

  it('waits as long as Telegram asks, then sends what it held back, once', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;
    landed(r, 'rescue', WALLET, 60);

    r.tg.state.fail = { code: 429, description: 'Too Many Requests: retry after 30', retryAfter: 30 };
    await r.service.sweep();
    expect(r.tg.sent).toEqual([]);
    const tries = r.tg.calls.filter((c) => c === 'sendMessage').length;

    // Inside the wait nothing is even tried.
    r.clock.t += 10_000;
    await r.service.sweep();
    expect(r.tg.calls.filter((c) => c === 'sendMessage')).toHaveLength(tries);

    r.clock.t += 21_000;
    await r.service.sweep();
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);
    expect(r.tg.sent[0]?.text).toContain('Rescue sent: $60.00');
  });

  it('tries again after a network failure, and never puts the token in a log', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;
    landed(r, 'refund', WALLET, 15);
    r.tg.state.fail = 'network';
    await r.service.sweep();
    expect(r.tg.sent).toEqual([]);
    expect(r.log.lines.join('\n')).toContain('will be tried again');
    expect(r.log.lines.join('\n')).not.toContain(TOKEN);
    expect(r.log.lines.join('\n')).not.toContain(TOKEN.split(':')[1]);

    r.clock.t += 6_000;
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);
  });

  it('ends the watches of a chat that blocked the bot', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    await r.say(`/start ${OTHER}`);
    await r.say(`/start ${WALLET}`, 9007);
    r.tg.sent.length = 0;
    landed(r, 'rescue', WALLET, 10);
    // Chats are told in order of their number, so the refusal meets this one first.
    r.tg.state.fail = { code: 403, description: 'Forbidden: bot was blocked by the user' };
    await r.service.sweep();
    expect(r.store.ofChat(CHAT)).toEqual([]);
    // The other chat watching the same wallet is told as usual.
    expect(r.tg.sent.map((s) => s.chat)).toEqual([9007]);
    expect(r.store.count()).toBe(1);
  });

  it('lets one chat watch five wallets and no more', async () => {
    const r = await rig();
    for (let i = 0; i < MAX_PER_CHAT; i++) await r.say(`/watch ${addr(100 + i)}`);
    expect(r.store.ofChat(CHAT)).toHaveLength(MAX_PER_CHAT);
    await r.say(`/watch ${addr(200)}`);
    expect(r.store.ofChat(CHAT)).toHaveLength(MAX_PER_CHAT);
    expect(r.tg.sent.at(-1)?.text).toContain('already watches 5 wallets');
  });

  it('stops one wallet or all of them, and lists what is watched', async () => {
    const r = await rig();
    await r.say(`/watch ${WALLET}`);
    await r.say(`/watch ${OTHER}`);
    position(r, WALLET, 'PERP_BTC_USDC', 60_000, 57_000, -0.5);
    await r.say('/status');
    const status = r.tg.sent.at(-1)?.text ?? '';
    expect(status).toContain('BTC short: 5% from liquidation');
    expect(status).toContain('No open position.');

    await r.say(`/stop ${OTHER}`);
    expect(r.store.ofChat(CHAT).map((s) => s.address)).toEqual([WALLET]);
    await r.say('/stop');
    expect(r.store.count()).toBe(0);
    expect(r.tg.sent.at(-1)?.text).toContain('no more alerts');
  });

  it('ignores groups, and a chat that sends too much', async () => {
    const r = await rig();
    await r.service.handle({ update_id: 1, message: { message_id: 1, text: `/start ${WALLET}`, chat: { id: -100, type: 'group' } } });
    expect(r.store.count()).toBe(0);
    expect(r.tg.sent).toEqual([]);
    for (let i = 0; i < 30; i++) await r.say('/help');
    expect(r.tg.sent).toHaveLength(20);
  });

  it('passes over news that is hours old instead of announcing it late', async () => {
    const r = await rig();
    await r.say(`/start ${WALLET}`);
    r.tg.sent.length = 0;
    landed(r, 'rescue', WALLET, 33);
    r.clock.t += OLD_EVENT_MS + 1;
    r.db.kvSet('last_scan_at', r.clock.t);
    await r.service.sweep();
    expect(r.tg.sent).toEqual([]);
    // And it stays passed over.
    landed(r, 'rescue', WALLET, 44);
    await r.service.sweep();
    expect(r.tg.sent.map((s) => s.text.includes('$44.00'))).toEqual([true]);
  });

  it('starts over quietly when the keeper’s database is a new one', async () => {
    const r = await rig();
    for (let i = 0; i < 5; i++) landed(r, 'rescue', OTHER, 1);
    await r.say(`/start ${WALLET}`);
    expect(r.store.ofChat(CHAT)[0]?.cursor).toBe(5);
    r.tg.sent.length = 0;
    // A fresh database numbers its events from 1 again: the old place is past its end.
    r.db.raw.exec('DELETE FROM events');
    landed(r, 'rescue', WALLET, 9);
    await r.service.sweep();
    expect(r.tg.sent).toEqual([]);
    expect(r.store.ofChat(CHAT)[0]?.cursor).toBe(1);
    landed(r, 'rescue', WALLET, 12);
    await r.service.sweep();
    expect(r.tg.sent).toHaveLength(1);
  });

  it('settles a watch made before the keeper’s database existed on the first sweep, with no replay', async () => {
    let ready = false;
    const db = openDb(':memory:', 'live');
    const store = new AlertStore(':memory:');
    const tg = fakeTelegram();
    const clock = { t: T0, now: () => clock.t };
    const service = new AlertService({ cfg: { mode: 'live', network: 'mainnet' }, log: capture(), db: () => (ready ? db : null), telegram: new Telegram(TOKEN, tg.fetchFn), store, clock });
    await service.identify();
    await service.handle({ update_id: 1, message: { message_id: 1, text: `/start ${WALLET}`, chat: { id: CHAT, type: 'private' } } });
    expect(store.ofChat(CHAT)[0]?.cursor).toBe(-1);
    emitEvent(db, { ts: clock.t, type: 'rescue', address: WALLET, amount: toMicro(5) });
    ready = true;
    tg.sent.length = 0;
    await service.sweep();
    expect(tg.sent).toEqual([]);
    expect(store.ofChat(CHAT)[0]?.cursor).toBe(1);
    await service.stop();
    db.close();
  });

  it('never names the exchange in what it sends', async () => {
    const r = await rig();
    await r.say('/help');
    await r.say(`/start ${WALLET}`);
    position(r, WALLET, 'PERP_SOL_USDC', 100, 98);
    landed(r, 'rescue', WALLET, 10);
    landed(r, 'refund', WALLET, 10);
    emitEvent(r.db, { ts: r.clock.now(), type: 'liquidation', address: WALLET, amount: toMicro(1), coin: 'SOL', note: 'SUSPENDED' });
    await r.service.sweep();
    await r.say('/status');
    expect(r.tg.sent.length).toBeGreaterThanOrEqual(7);
    for (const m of r.tg.sent) expect(m.text).not.toMatch(/orderly/i);
  });
});

describe('the Telegram client', () => {
  it('reports Telegram’s refusal with its code, and a wait when it asks for one', async () => {
    const tg = fakeTelegram();
    const client = new Telegram(TOKEN, tg.fetchFn);
    tg.state.fail = { code: 429, description: 'Too Many Requests', retryAfter: 7 };
    const e = await client.sendMessage(1, 'x').catch((err: unknown) => err);
    expect(e).toBeInstanceOf(TelegramError);
    expect((e as TelegramError).code).toBe(429);
    expect((e as TelegramError).retryAfter).toBe(7);
  });

  it('knows a blocked chat and a bad token from other failures', () => {
    expect(new TelegramError(403, 'Forbidden: bot was blocked by the user').chatGone).toBe(true);
    expect(new TelegramError(400, 'Bad Request: chat not found').chatGone).toBe(true);
    expect(new TelegramError(400, "Bad Request: can't parse entities").chatGone).toBe(false);
    expect(new TelegramError(401, 'Unauthorized').badToken).toBe(true);
    expect(new TelegramError(500, 'Internal').badToken).toBe(false);
  });

  it('keeps the token out of the error when the network fails', async () => {
    const tg = fakeTelegram();
    const client = new Telegram(TOKEN, tg.fetchFn);
    tg.state.fail = 'network';
    const e = (await client.sendMessage(1, 'x').catch((err: unknown) => err)) as Error;
    expect(e).toBeInstanceOf(TelegramError);
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain('api.telegram.org');
  });
});

describe('alerts in the API', () => {
  it('are off without a token, and the token never stays in the environment', async () => {
    const cfg = testConfig({ mode: 'dry-run' });
    const none = startAlerts({ cfg, log: capture(), db: () => null, env: {} });
    expect(none.bot()).toBeNull();
    await none.stop();

    // A token in the wrong shape is refused before anything is called, and is not echoed.
    const log = capture();
    const env: NodeJS.ProcessEnv = { [TELEGRAM_TOKEN_ENV]: 'not-a-token-at-all' };
    const bad = startAlerts({ cfg, log, db: () => null, env, fetch: () => Promise.reject(new Error('must not be called')) });
    expect(bad.bot()).toBeNull();
    expect(env[TELEGRAM_TOKEN_ENV]).toBeUndefined();
    expect(log.lines.join('\n')).toContain('does not look like a bot token');
    expect(log.lines.join('\n')).not.toContain('not-a-token-at-all');

    const taken: NodeJS.ProcessEnv = { [TELEGRAM_TOKEN_ENV]: ` ${TOKEN} `, OTHER: 'kept' };
    expect(takeTelegramToken(taken)).toBe(TOKEN);
    expect(taken).toEqual({ OTHER: 'kept' });
  });

  it('send nothing in the demo, whose wallets are made up', async () => {
    const env: NodeJS.ProcessEnv = { [TELEGRAM_TOKEN_ENV]: TOKEN };
    const demo = startAlerts({ cfg: testConfig(), log: capture(), db: () => null, env, fetch: () => Promise.reject(new Error('must not be called')) });
    expect(demo.bot()).toBeNull();
    expect(env[TELEGRAM_TOKEN_ENV]).toBeUndefined();
    await demo.stop();
  });

  it('start with a token, learn the bot’s name and stop cleanly', async () => {
    const tg = fakeTelegram();
    const handle = startAlerts({ cfg: testConfig({ mode: 'dry-run' }), log: capture(), db: () => null, env: { [TELEGRAM_TOKEN_ENV]: TOKEN }, fetch: tg.fetchFn });
    for (let i = 0; i < 100 && handle.bot() === null; i++) await new Promise((r) => setTimeout(r, 5));
    expect(handle.bot()).toBe(BOT);
    await handle.stop();
  });

  it('keep their database beside the keeper’s, one per mode', () => {
    expect(alertsPath({ dbPath: ':memory:', mode: 'live' })).toBe(':memory:');
    expect(alertsPath({ dbPath: '/data/keeper-live.sqlite', mode: 'live' }).replace(/\\/g, '/')).toBe('/data/alerts-live.sqlite');
  });

  it('tell the site which bot to link to, and nothing else', async () => {
    let bot: string | null = null;
    const cfg = testConfig({ mode: 'dry-run' });
    const app = createApp({ cfg, db: () => null, hint: () => undefined, clock: { now: () => T0 } });
    alertRoutes(app, { cfg, bot: () => bot, clock: { now: () => T0 } });

    const off = (await (await app.request('/v1/alerts')).json()) as AlertsResponse;
    expect(off).toEqual({ mode: 'dry-run', asOf: T0, telegram: null });

    bot = BOT;
    const res = await app.request('/v1/alerts');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mode: 'dry-run', asOf: T0, telegram: { bot: BOT } });

    // The demo never offers a bot, whatever is set.
    const demo = createApp({ cfg: testConfig(), db: () => null, hint: () => undefined });
    alertRoutes(demo, { cfg: testConfig(), bot: () => BOT, clock: { now: () => T0 } });
    expect(((await (await demo.request('/v1/alerts')).json()) as AlertsResponse).telegram).toBeNull();
  });
});
