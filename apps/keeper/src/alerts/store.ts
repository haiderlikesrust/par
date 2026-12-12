import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { KeeperConfig } from '../config';
import { Store } from '../db';

/**
 * Who asked for alerts, and what each has already been told. A database of
 * its own, beside the keeper's: only the API process opens it, and the keeper
 * never does. The keeper's own database stays read-only to the alerts.
 */

/** One chat watching one wallet. */
export interface SubRow {
  chat_id: number;
  address: string;
  created: number;
  /** Percent from the liquidation price under which a position is "close". */
  threshold: number;
  /** The last row of the keeper's `events` this chat has been told about. -1: not placed yet. */
  cursor: number;
  /** The positions currently flagged as close, as a JSON list of markets. */
  flagged: string;
}

/** One chat may watch this many wallets. */
export const MAX_PER_CHAT = 5;
/** And the bot this many in all, so nobody can fill the disk or the send queue. */
export const MAX_SUBS = 5_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS subs (
  chat_id   INTEGER NOT NULL,
  address   TEXT    NOT NULL,           -- base58, kept exactly as it is
  created   INTEGER NOT NULL,
  threshold REAL    NOT NULL,
  cursor    INTEGER NOT NULL,
  flagged   TEXT    NOT NULL DEFAULT '[]',
  PRIMARY KEY (chat_id, address)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS subs_by_address ON subs (address);
`;

/** Where the alerts' database lives: beside the keeper's, one per mode like the keeper's own. */
export function alertsPath(cfg: Pick<KeeperConfig, 'dbPath' | 'mode'>): string {
  return cfg.dbPath === ':memory:' ? ':memory:' : join(dirname(cfg.dbPath), `alerts-${cfg.mode}.sqlite`);
}

export type AddResult = 'added' | 'already' | 'chat-full' | 'full';

export class AlertStore {
  private readonly db: Store;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const raw = new DatabaseSync(path);
    raw.exec('PRAGMA busy_timeout = 2000');
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec(SCHEMA);
    this.db = new Store(raw, false);
  }

  all(): SubRow[] {
    return this.db.all<SubRow>('SELECT * FROM subs ORDER BY address, chat_id');
  }

  ofChat(chat: number): SubRow[] {
    return this.db.all<SubRow>('SELECT * FROM subs WHERE chat_id = ? ORDER BY created, address', chat);
  }

  count(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM subs')?.n ?? 0;
  }

  add(chat: number, address: string, now: number, threshold: number, cursor: number): AddResult {
    return this.db.tx(() => {
      const mine = this.ofChat(chat);
      if (mine.some((s) => s.address === address)) return 'already';
      if (mine.length >= MAX_PER_CHAT) return 'chat-full';
      if (this.count() >= MAX_SUBS) return 'full';
      this.db.run('INSERT INTO subs (chat_id, address, created, threshold, cursor) VALUES (?, ?, ?, ?, ?)', chat, address, now, threshold, cursor);
      return 'added';
    });
  }

  /** Ends one watch, or every watch of the chat. Returns how many ended. */
  remove(chat: number, address?: string): number {
    return address === undefined
      ? this.db.run('DELETE FROM subs WHERE chat_id = ?', chat).changes
      : this.db.run('DELETE FROM subs WHERE chat_id = ? AND address = ?', chat, address).changes;
  }

  setThreshold(chat: number, threshold: number): number {
    return this.db.run('UPDATE subs SET threshold = ? WHERE chat_id = ?', threshold, chat).changes;
  }

  /**
   * Moves a chat's place in the keeper's events, but only from where it was
   * believed to be. False means somebody else moved it first: during an update
   * two API processes run side by side for a moment, and only the one whose
   * move lands may send the message.
   */
  moveCursor(s: Pick<SubRow, 'chat_id' | 'address'>, from: number, to: number): boolean {
    return this.db.run('UPDATE subs SET cursor = ? WHERE chat_id = ? AND address = ? AND cursor = ?', to, s.chat_id, s.address, from).changes === 1;
  }

  /** Moves every watch that is behind `to` up to it: their wallets had no news in between. */
  catchUp(to: number): void {
    this.db.run('UPDATE subs SET cursor = ? WHERE cursor >= 0 AND cursor < ?', to, to);
  }

  /** The same for the list of flagged positions. */
  moveFlagged(s: Pick<SubRow, 'chat_id' | 'address'>, from: string, to: string): boolean {
    return this.db.run('UPDATE subs SET flagged = ? WHERE chat_id = ? AND address = ? AND flagged = ?', to, s.chat_id, s.address, from).changes === 1;
  }

  /** Where the bot is in Telegram's list of messages sent to it. */
  offset(): number {
    return this.db.kvNum('tg_offset') ?? 0;
  }

  setOffset(offset: number): void {
    this.db.kvSet('tg_offset', offset);
  }

  close(): void {
    this.db.close();
  }
}

export function flaggedOf(s: Pick<SubRow, 'flagged'>): string[] {
  try {
    const v: unknown = JSON.parse(s.flagged);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
