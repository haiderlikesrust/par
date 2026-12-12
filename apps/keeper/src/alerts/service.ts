import { ALERT_THRESHOLD_PCT, dangerStep, queuePosition, type DangerLook, type QueueItem } from '@app/shared';
import type { KeeperConfig } from '../config';
import type { EventRow, PositionRow, QueueRow, Store } from '../db';
import type { Logger } from '../log';
import type { Clock } from '../ports';
import { errMsg, HOUR, MINUTE, sleep } from '../util';
import {
  BOT_COMMANDS,
  badAddressText,
  dangerText,
  distancePct,
  eventText,
  fullText,
  helpText,
  parseCommand,
  placesFor,
  statusText,
  stoppedText,
  thresholdText,
  watchingText,
  type Command,
  type EventFacts,
  type Places,
} from './messages';
import { flaggedOf, type AlertStore, type SubRow } from './store';
import { TelegramError, type Telegram, type TgUpdate } from './telegram';

/**
 * The alerts bot. It runs inside the API process and nowhere else: it holds
 * no wallet key, reads the keeper's database through the API's read-only
 * handle, and writes only to its own small database. Nothing it does can make
 * the keeper send money, and nothing that goes wrong here (Telegram down, a
 * bad token) touches the API's own answers: every failure is caught in this
 * file and at worst the bot goes quiet.
 *
 * Two loops:
 *   - `poll` waits on Telegram for messages people send the bot, and answers them;
 *   - `sweep`, on a timer, reads what the keeper wrote and tells whoever watches.
 */

export interface AlertsDeps {
  cfg: Pick<KeeperConfig, 'mode' | 'network'>;
  log: Logger;
  /** The keeper's database, read-only. Null while it does not exist yet. */
  db: () => Store | null;
  telegram: Telegram;
  store: AlertStore;
  clock?: Clock;
}

/** How often the keeper's database is read for news. The keeper itself looks at positions every five seconds. */
export const SWEEP_EVERY_MS = 5_000;
/** How long Telegram may hold a request for messages open. */
const LONG_POLL_SEC = 25;
/** With the keeper's last look older than this, its positions are not news and nobody is told anything about them. */
export const STALE_SCAN_MS = 2 * MINUTE;
/** A rescue or refund found this long after it happened (the bot was off) is passed over, not announced late. */
export const OLD_EVENT_MS = 6 * HOUR;
const EVENTS_PER_SWEEP = 500;
/** One chat may send this many messages a minute before the bot stops answering it for the rest of that minute. */
const COMMANDS_PER_MINUTE = 20;

type Delivery = 'sent' | 'retry' | 'gone';

const keyOf = (s: Pick<SubRow, 'chat_id' | 'address'>): string => `${s.chat_id}:${s.address}`;

export class AlertService {
  private readonly deps: AlertsDeps;
  private readonly clock: Clock;
  private readonly places: Places;
  private readonly abort = new AbortController();
  private username: string | null = null;
  private stopped = false;
  /** The token was refused. Nothing is tried again until the process is started with another. */
  private dead = false;
  /** Telegram asked for a wait, or is not answering: nothing is sent before this moment. */
  private holdUntil = 0;
  private sweeping = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling: Promise<void> | null = null;
  private readonly buckets = new Map<number, { count: number; resetAt: number }>();

  constructor(deps: AlertsDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? { now: () => Date.now() };
    this.places = placesFor(deps.cfg.network);
  }

  /** The bot's username once Telegram has confirmed it, for the site's link. Null until then, and when the token is bad. */
  bot(): string | null {
    return this.dead ? null : this.username;
  }

  start(): void {
    if (this.polling) return;
    this.polling = this.poll();
    const again = (): void => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        void this.sweep().finally(again);
      }, SWEEP_EVERY_MS);
      this.timer.unref?.();
    };
    again();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.abort.abort();
    await this.polling?.catch(() => undefined);
    // A sweep part of the way through a send finishes that send first: it writes to the store closed below.
    for (let i = 0; this.sweeping && i < 150; i++) await sleep(20);
    this.deps.store.close();
  }

  /* ------------------------------- messages in ------------------------------ */

  /** Asks Telegram who the bot is. True once it has answered. */
  async identify(): Promise<boolean> {
    if (this.username) return true;
    const { telegram, log } = this.deps;
    this.username = (await telegram.getMe()).username;
    log.info('Telegram alerts are on', { bot: this.username });
    // Only a convenience in the chat's menu: if it fails the commands still work.
    void telegram.setMyCommands(BOT_COMMANDS).catch(() => undefined);
    return true;
  }

  private async poll(): Promise<void> {
    const { telegram, store, log } = this.deps;
    let wait = 1_000;
    while (!this.stopped) {
      try {
        await this.identify();
        const updates = await telegram.getUpdates(store.offset(), LONG_POLL_SEC, this.abort.signal);
        wait = 1_000;
        for (const u of updates) {
          // Moved on before the message is read: one that cannot be handled must not be handed back forever.
          store.setOffset(u.update_id + 1);
          try {
            await this.handle(u);
          } catch (e) {
            log.warn('a message to the bot could not be answered', { error: errMsg(e) });
          }
        }
      } catch (e) {
        if (this.stopped) return;
        if (e instanceof TelegramError && e.badToken) {
          this.dead = true;
          log.error('Telegram refused the bot token. Alerts are off until the API starts with a working TELEGRAM_BOT_TOKEN.');
          return;
        }
        // 409: another copy of this process is still listening, as happens for a moment during an update.
        const ms =
          e instanceof TelegramError && e.retryAfter !== null ? e.retryAfter * 1_000 : e instanceof TelegramError && e.code === 409 ? 5_000 : wait;
        log.warn('Telegram is not answering; the bot will try again', { error: errMsg(e), inMs: ms });
        await this.pause(ms);
        wait = Math.min(MINUTE, wait * 2);
      }
    }
  }

  /** Sleeps, and wakes at once when the service is stopped. */
  private pause(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const signal = this.abort.signal;
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(id);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const id = setTimeout(done, ms);
      signal.addEventListener('abort', done);
    });
  }

  private allowed(chat: number): boolean {
    const now = this.clock.now();
    let b = this.buckets.get(chat);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + MINUTE };
      this.buckets.set(chat, b);
      if (this.buckets.size > 10_000) for (const [k, v] of this.buckets) if (v.resetAt <= now) this.buckets.delete(k);
    }
    return ++b.count <= COMMANDS_PER_MINUTE;
  }

  /** Reads one message sent to the bot and answers it. Only a person's own chat with the bot counts. */
  async handle(u: TgUpdate): Promise<void> {
    const m = u.message;
    if (!m || typeof m.text !== 'string' || m.chat.type !== 'private') return;
    if (!this.allowed(m.chat.id)) return;
    const cmd = parseCommand(m.text.slice(0, 200), this.username);
    if (!cmd) return;
    await this.deliver(m.chat.id, this.answer(m.chat.id, cmd));
  }

  private answer(chat: number, cmd: Command): string {
    const { store } = this.deps;
    switch (cmd.kind) {
      case 'hello':
      case 'help':
        return helpText(this.places);
      case 'bad-address':
        return badAddressText();
      case 'watch': {
        const db = this.deps.db();
        // Its place in the keeper's events is "now": nothing from before this moment is ever announced.
        // With the database not there yet the place is settled on the first sweep that finds it.
        const cursor = db ? maxEventId(db) : -1;
        const threshold = store.ofChat(chat)[0]?.threshold ?? ALERT_THRESHOLD_PCT;
        const added = store.add(chat, cmd.address, this.clock.now(), threshold, cursor);
        if (added === 'chat-full' || added === 'full') return fullText(added);
        return watchingText(this.places, cmd.address, threshold, added === 'already');
      }
      case 'stop':
        return stoppedText(store.remove(chat, cmd.address ?? undefined), cmd.address);
      case 'threshold':
        return thresholdText(cmd.pct, cmd.pct === null ? 0 : store.setThreshold(chat, cmd.pct));
      case 'status': {
        const subs = store.ofChat(chat);
        const db = this.deps.db();
        if (!db || !this.fresh(db)) return statusText(this.places, subs, null);
        const positions = new Map<string, PositionRow[]>();
        for (const s of subs) positions.set(s.address, db.all<PositionRow>('SELECT * FROM positions WHERE address = ? ORDER BY notional DESC', s.address));
        return statusText(this.places, subs, positions);
      }
    }
  }

  /* -------------------------------- alerts out ------------------------------ */

  private fresh(db: Store): boolean {
    const last = db.kvNum('last_scan_at');
    return last !== null && this.clock.now() - last < STALE_SCAN_MS;
  }

  /**
   * One look at what the keeper wrote since the last one. Public so a test can
   * run it by hand; in the process it runs on the timer `start` sets.
   */
  async sweep(): Promise<void> {
    if (this.sweeping || this.stopped || this.dead || !this.username) return;
    this.sweeping = true;
    try {
      const db = this.deps.db();
      if (!db || this.clock.now() < this.holdUntil) return;
      const subs = this.deps.store.all();
      if (subs.length === 0) return;
      const gone = new Set<number>();
      await this.announceEvents(db, subs, gone);
      if (this.fresh(db)) await this.announceDanger(db, subs, gone);
    } catch (e) {
      this.deps.log.warn('the alerts could not read the keeper’s database', { error: errMsg(e) });
    } finally {
      this.sweeping = false;
    }
  }

  private async announceEvents(db: Store, subs: SubRow[], gone: Set<number>): Promise<void> {
    const { store } = this.deps;
    const now = this.clock.now();
    const max = maxEventId(db);

    // A watch that has no place yet gets "now". So does one whose place is past the end:
    // the keeper started a new database, and its events are numbered from the beginning again.
    let floor = max;
    for (const s of subs) {
      if (s.cursor < 0 || s.cursor > max) {
        store.moveCursor(s, s.cursor, max);
        s.cursor = max;
      }
      floor = Math.min(floor, s.cursor);
    }
    if (floor >= max) return;

    const byAddress = new Map<string, SubRow[]>();
    for (const s of subs) {
      const list = byAddress.get(s.address);
      if (list) list.push(s);
      else byAddress.set(s.address, [s]);
    }

    const rows = db.all<EventRow>(
      "SELECT * FROM events WHERE id > ? AND address IS NOT NULL AND type IN ('rescue', 'refund', 'liquidation') ORDER BY id LIMIT ?",
      floor,
      EVENTS_PER_SWEEP,
    );
    /** Watches to leave alone for the rest of this sweep: a message did not go out, or another process has them. */
    const skip = new Set<string>();
    for (const e of rows) {
      // Telegram asked for a wait part of the way through: the rest keeps for the next sweep.
      if (this.clock.now() < this.holdUntil) return;
      const list = e.address ? byAddress.get(e.address) : undefined;
      if (!list) continue;
      let text: string | null | undefined;
      for (const s of list) {
        if (s.cursor >= e.id || gone.has(s.chat_id) || skip.has(keyOf(s))) continue;
        if (this.stopped) return;
        // Taken before it is sent: of two processes running side by side, only one gets to send it.
        const before = s.cursor;
        if (!store.moveCursor(s, before, e.id)) {
          skip.add(keyOf(s));
          continue;
        }
        s.cursor = e.id;
        if (now - e.ts > OLD_EVENT_MS) continue;
        if (text === undefined) text = eventText(this.places, e, this.factsOf(db, e));
        if (text === null) continue;
        const sent = await this.deliver(s.chat_id, text, gone);
        if (sent === 'retry') {
          // Put back, so the next sweep tries again.
          store.moveCursor(s, e.id, before);
          s.cursor = before;
          skip.add(keyOf(s));
        }
      }
    }

    // Everything up to `max` has been looked at. Watches whose wallet had no news are moved up too,
    // in one statement, so the next sweep does not read the same quiet rows again.
    if (rows.length < EVENTS_PER_SWEEP && skip.size === 0) store.catchUp(max);
  }

  /** What a message about an event needs beyond the event's own row. */
  private factsOf(db: Store, e: EventRow): EventFacts {
    const facts: EventFacts = { sig: null, owed: null, place: null };
    if (e.type === 'rescue' || e.type === 'refund') {
      // The event and the payment's confirmation are written in one transaction, at one moment.
      facts.sig =
        db.get<{ sig: string | null }>(
          "SELECT sig FROM sends WHERE kind = ? AND destination = ? AND amount = ? AND ts_confirmed = ? AND status = 'confirmed' ORDER BY id DESC LIMIT 1",
          e.type,
          e.address,
          e.amount,
          e.ts,
        )?.sig ?? null;
    } else if (e.type === 'liquidation') {
      const seq = /^queued #(\d+)$/.exec(e.note ?? '')?.[1];
      const row = seq ? db.get<QueueRow>('SELECT * FROM refund_queue WHERE seq = ?', Number(seq)) : undefined;
      if (row) {
        facts.owed = Math.max(0, row.owed - row.paid);
        const waiting = db
          .all<QueueRow>("SELECT * FROM refund_queue WHERE status IN ('open', 'paused') AND owed > paid ORDER BY seq")
          .map((r): QueueItem => ({ id: r.id, seq: r.seq, address: r.address, owedMicro: r.owed, paidMicro: r.paid, status: r.status }));
        facts.place = queuePosition(waiting, row.id);
      }
    }
    return facts;
  }

  private async announceDanger(db: Store, subs: SubRow[], gone: Set<number>): Promise<void> {
    const { store } = this.deps;
    const seen = new Map<string, PositionRow[]>();
    for (const s of subs) {
      if (this.stopped || this.clock.now() < this.holdUntil) return;
      if (gone.has(s.chat_id)) continue;
      let rows = seen.get(s.address);
      if (!rows) {
        rows = db.all<PositionRow>('SELECT * FROM positions WHERE address = ?', s.address);
        seen.set(s.address, rows);
      }
      const looks: DangerLook[] = rows.map((r) => ({ key: r.symbol, distancePct: distancePct(r) }));
      const step = dangerStep(flaggedOf(s), looks, s.threshold);
      const next = JSON.stringify(step.flagged);
      if (next === s.flagged) continue;
      // As with events: the list is changed first, and only the process whose change lands sends.
      if (!store.moveFlagged(s, s.flagged, next)) continue;
      s.flagged = next;

      const unsent: string[] = [];
      for (const look of step.fire) {
        const row = rows.find((r) => r.symbol === look.key);
        if (!row || look.distancePct === null) continue;
        const sent = await this.deliver(s.chat_id, dangerText(this.places, s.address, row, look.distancePct), gone);
        if (sent === 'gone') break;
        if (sent === 'retry') unsent.push(look.key);
      }
      if (unsent.length > 0) {
        // Not flagged after all: the next sweep finds it close again and tries once more.
        const back = JSON.stringify(step.flagged.filter((k) => !unsent.includes(k)));
        if (store.moveFlagged(s, next, back)) s.flagged = back;
      }
    }
  }

  /**
   * Sends one message. `retry` means it did not go out and may be tried
   * again; `gone` means the chat can no longer be written to and its watches
   * have been ended.
   */
  private async deliver(chat: number, html: string, gone?: Set<number>): Promise<Delivery> {
    const { telegram, store, log } = this.deps;
    if (this.clock.now() < this.holdUntil) return 'retry';
    try {
      await telegram.sendMessage(chat, html);
      return 'sent';
    } catch (e) {
      const now = this.clock.now();
      if (e instanceof TelegramError) {
        if (e.chatGone) {
          const ended = store.remove(chat);
          gone?.add(chat);
          log.info('a chat can no longer be written to; its alerts have ended', { watches: ended });
          return 'gone';
        }
        if (e.code === 429) {
          this.holdUntil = now + (e.retryAfter ?? 5) * 1_000;
          return 'retry';
        }
        if (e.badToken) {
          this.dead = true;
          log.error('Telegram refused the bot token. Alerts are off until the API starts with a working TELEGRAM_BOT_TOKEN.');
          return 'retry';
        }
        if (e.code === 400) {
          // Telegram will never take this message as it is: trying again would only repeat the refusal.
          log.error('Telegram refused a message; it was dropped', { error: e.message });
          return 'sent';
        }
      }
      // Telegram is down or unreachable. The rest of this sweep would fail the same way.
      this.holdUntil = now + 5_000;
      log.warn('an alert could not be sent; it will be tried again', { error: errMsg(e) });
      return 'retry';
    }
  }
}

function maxEventId(db: Store): number {
  return db.get<{ m: number }>('SELECT COALESCE(MAX(id), 0) AS m FROM events')?.m ?? 0;
}
