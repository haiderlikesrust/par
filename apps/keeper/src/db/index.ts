import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync, type SQLInputValue } from 'node:sqlite';
import type { ActivityType, CapReason, KeeperMode, QueueStatus, TierId } from '@app/shared';

/* --------------------------------- rows ---------------------------------- */

export type Bucket = 'protection' | 'refund';
export type LedgerReason = 'deposit' | 'rescue' | 'refund' | 'adjust';
export type SendKind = 'rescue' | 'refund';
export type SendStatus = 'intent' | 'submitted' | 'confirmed' | 'rejected' | 'unknown' | 'dry';
export type RescueStatus = 'sent' | 'pending' | 'would-send' | 'skipped' | 'failed';
export type MarginMode = 'cross' | 'isolated';

export const OPEN_SEND_STATUSES = "('intent','submitted','unknown')";

export interface HolderRow {
  address: string;
  balance: string;
  updated_slot: number;
}

export interface CheckpointRow {
  address: string;
  /** The slot of the scan that saw the balance change. */
  slot: number;
  ts: number;
  balance: string;
}

export interface WalletRow {
  address: string;
  /** 1 while cover applies to the wallet: only these accounts are read one by one. */
  watched: number;
  /** Whether the wallet has a trading account under our broker. Null until the keeper has looked. */
  has_account: number | null;
  /** When the figures below were last brought up to date, by a scan or by a read. */
  checked_at: number | null;
  /** The last read of the account itself. */
  read_at: number | null;
  /** 1 when the figures are from a read of the account, 0 when they are a scan's estimate. */
  exact: number;
  av: number | null;
  mm: number | null;
  im: number | null;
  ntl: number | null;
  ratio: number | null;
  buffer: number | null;
  /** The most room a top-up could restore, as a fraction of notional. */
  restorable: number | null;
  cross_positions: number;
  isolated_positions: number;
  suspended_until: number | null;
  reason_code: string | null;
}

export interface PositionRow {
  address: string;
  /** The venue's name for the market, for example PERP_BTC_USDC. */
  symbol: string;
  /** Signed size in the coin: positive long, negative short. */
  qty: number;
  entry_px: number | null;
  mark_px: number;
  margin_mode: MarginMode;
  leverage: number;
  liq_px: number | null;
  /** Micro USD at the mark. */
  notional: number;
  /** Margin rates the keeper works out for the position; null while the market's rules are not known. */
  imr: number | null;
  mmr: number | null;
  opened_ts: number | null;
  first_seen_ts: number;
  seen_count: number;
  last_increase_ts: number;
  updated_ts: number;
}

/** What the keeper saw of a position at one moment. A size of 0 means it was gone. */
export interface PositionLookRow {
  id: number;
  address: string;
  symbol: string;
  ts: number;
  qty: number;
  entry_px: number | null;
  margin_mode: MarginMode;
  leverage: number;
}

export interface RescueRow {
  id: number;
  address: string;
  ts: number;
  tier: TierId | null;
  coin: string | null;
  av: number;
  mm: number;
  ntl: number;
  ratio: number;
  buffer: number;
  wanted: number;
  granted: number;
  cap_reason: CapReason;
  status: RescueStatus;
  skip_reason: string | null;
  send_id: number | null;
  /** The leverage setting of each cross position when the rescue was decided, JSON by market. */
  leverage: string | null;
}

export interface SendRow {
  id: number;
  kind: SendKind;
  ref_id: number;
  /** The holder's wallet. */
  destination: string;
  /** Rescue only: the holder's account at the venue. */
  account_id: string | null;
  amount: number;
  status: SendStatus;
  ts_created: number;
  ts_confirmed: number | null;
  /** The transaction's signature. Null until signed; one per row for life. */
  sig: string | null;
  /** The signed bytes, base64, kept so the identical transaction can be sent again. */
  raw: string | null;
  last_valid_height: number | null;
  /** Rescue only: the nonce the venue's vault gave this deposit, once it has been read from the transaction. */
  deposit_nonce: string | null;
  /** Rescue only: when the venue credited that deposit. */
  credited_at: number | null;
  error: string | null;
}

export interface LiquidationRow {
  id: number;
  address: string;
  /** The venue's own id for the liquidation. */
  venue_key: string;
  ts: number;
  symbol: string;
  coin: string | null;
  /** Null when the keeper never saw the position. */
  margin_mode: MarginMode | null;
  qty: number;
  mark_px: number;
  entry_px: number | null;
  fee: number;
  loss: number;
  tier_at_event: TierId | null;
  eligible: number;
  reason_code: string;
  queue_id: number | null;
}

export interface QueueRow {
  id: number;
  seq: number;
  address: string;
  tier: TierId | null;
  coin: string | null;
  loss: number;
  owed: number;
  paid: number;
  status: QueueStatus;
  paused_since: number | null;
  ts: number;
}

export interface LedgerRow {
  id: number;
  ts: number;
  bucket: Bucket;
  delta: number;
  reason: LedgerReason;
  ref: string;
}

export interface EventRow {
  id: number;
  ts: number;
  type: ActivityType;
  address: string | null;
  amount: number | null;
  coin: string | null;
  note: string | null;
}

export interface FeeSnapshotRow {
  ts: number;
  unclaimed_sol: number | null;
  sol_usd: number | null;
  token_usd: number | null;
  mcap_usd: number | null;
  holders: number | null;
}

/* --------------------------------- store --------------------------------- */

type Param = SQLInputValue | boolean | undefined;

const bind = (params: Param[]): SQLInputValue[] =>
  params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));

/**
 * Thin typed wrapper over `node:sqlite`. Statements are prepared once and
 * reused; every multi-statement change goes through `tx`.
 */
export class Store {
  readonly raw: DatabaseSync;
  readonly readOnly: boolean;
  private readonly stmts = new Map<string, StatementSync>();
  private depth = 0;

  constructor(raw: DatabaseSync, readOnly: boolean) {
    this.raw = raw;
    this.readOnly = readOnly;
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  get<T>(sql: string, ...params: Param[]): T | undefined {
    return this.stmt(sql).get(...bind(params)) as T | undefined;
  }

  all<T>(sql: string, ...params: Param[]): T[] {
    return this.stmt(sql).all(...bind(params)) as T[];
  }

  run(sql: string, ...params: Param[]): { changes: number; lastId: number } {
    const r = this.stmt(sql).run(...bind(params));
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }

  /** Runs `fn` atomically. Nested calls join the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (e) {
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        // The original error matters more than a failed rollback.
      }
      throw e;
    } finally {
      this.depth = 0;
    }
  }

  /* ------------------------------- meta_kv ------------------------------- */

  kvGet(key: string): string | null {
    const row = this.get<{ value: string }>('SELECT value FROM meta_kv WHERE key = ?', key);
    return row ? row.value : null;
  }

  kvSet(key: string, value: string | number): void {
    this.run(
      'INSERT INTO meta_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      String(value),
    );
  }

  kvDel(key: string): void {
    this.run('DELETE FROM meta_kv WHERE key = ?', key);
  }

  kvNum(key: string): number | null {
    const v = this.kvGet(key);
    if (v === null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  kvJson<T>(key: string): T | null {
    const v = this.kvGet(key);
    if (v === null) return null;
    try {
      return JSON.parse(v) as T;
    } catch {
      return null;
    }
  }

  kvSetJson(key: string, value: unknown): void {
    this.kvSet(key, JSON.stringify(value));
  }

  close(): void {
    this.stmts.clear();
    try {
      this.raw.close();
    } catch {
      // Already closed.
    }
  }
}

const SCHEMA = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

/** Thrown when a database file belongs to another mode. Demo data must never mix with real data. */
export class WrongModeError extends Error {
  constructor(path: string, found: string, wanted: string) {
    super(`database ${path} was created in "${found}" mode and cannot be opened in "${wanted}" mode`);
    this.name = 'WrongModeError';
  }
}

/**
 * Thrown for a database file made by an earlier version of the keeper: for
 * Hyperliquid, or part of the way through the move to Orderly and Solana. Its
 * addresses, cursors and records are laid out differently and nothing in it
 * can be carried over, so it is refused instead of being half understood.
 */
export class OldDatabaseError extends Error {
  constructor(path: string) {
    super(`database ${path} was made by an earlier version of the keeper; move it away and start with a fresh one`);
    this.name = 'OldDatabaseError';
  }
}

/** Columns that only an earlier layout has. One is enough to know the file. */
const OLD_COLUMNS: readonly [table: string, column: string][] = [
  ['sends', 'nonce'], // the Hyperliquid keeper
  ['sends', 'venue_balance_before'], // part of the way through the move
  ['wallets', 'hl_exists'],
  ['positions', 'szi'],
  ['liquidations', 'hl_hash'],
  ['fee_batches', 'claimed_wei'], // the fee collector on the old chains
  ['fee_txs', 'nonce'],
  ['fee_transfers', 'request_id'],
];

/** True for a file laid out by an earlier version of the keeper. */
function isOldLayout(raw: DatabaseSync): boolean {
  const columns = raw.prepare('SELECT name FROM pragma_table_info(?)');
  return OLD_COLUMNS.some(([table, column]) => (columns.all(table) as { name: string }[]).some((c) => c.name === column));
}

/** Opens (and creates) the keeper's read-write database. */
export function openDb(path: string, mode: KeeperMode): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA busy_timeout = 5000');
  // Looked at before anything is set or created, so a refused file is left exactly as it was.
  if (isOldLayout(raw)) {
    raw.close();
    throw new OldDatabaseError(path);
  }
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA synchronous = FULL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec(SCHEMA);
  const store = new Store(raw, false);
  const found = store.kvGet('db_mode');
  if (found === null) store.kvSet('db_mode', mode);
  else if (found !== mode) {
    store.close();
    throw new WrongModeError(path, found, mode);
  }
  return store;
}

/**
 * Opens an existing database read-only, for the API process. Returns null
 * when the keeper has not created it yet.
 */
export function openReadOnly(path: string, mode: KeeperMode): Store | null {
  if (!existsSync(path)) return null;
  const raw = new DatabaseSync(path, { readOnly: true });
  raw.exec('PRAGMA busy_timeout = 2000');
  raw.exec('PRAGMA query_only = ON');
  const store = new Store(raw, true);
  try {
    // The API's queries name columns an old file does not have: refused here, not failed one query at a time.
    if (isOldLayout(raw)) throw new OldDatabaseError(path);
    const found = store.kvGet('db_mode');
    if (found !== null && found !== mode) throw new WrongModeError(path, found, mode);
  } catch (e) {
    store.close();
    if (e instanceof WrongModeError || e instanceof OldDatabaseError) throw e;
    return null; // schema not there yet
  }
  return store;
}

/**
 * The one write the API is allowed: leaving a "look at this holder sooner"
 * note for the keeper. It is a separate handle that can run exactly one
 * statement, so the read handle stays read-only.
 */
export class HintWriter {
  private readonly raw: DatabaseSync;
  private readonly stmt: StatementSync;

  constructor(path: string) {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA busy_timeout = 1000');
    this.stmt = this.raw.prepare(
      "INSERT INTO meta_kv (key, value) VALUES ('hint:' || ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
  }

  write(address: string, ts: number): void {
    this.stmt.run(address, String(ts));
  }

  close(): void {
    try {
      this.raw.close();
    } catch {
      // Already closed.
    }
  }
}

/**
 * The API's other write: a request from the launch page, left for the keeper
 * to check. Like a hint it is one statement on a handle of its own, and it
 * decides nothing: the keeper takes a launch only on a signature and on what
 * the chain says, and the coin's description only on a signature. Each handle
 * writes under one fixed prefix and nowhere else.
 */
export class LaunchNoteWriter {
  private readonly raw: DatabaseSync;
  private readonly stmt: StatementSync;

  constructor(path: string, prefix: 'launchtry:' | 'cointry:' = 'launchtry:') {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA busy_timeout = 1000');
    this.stmt = this.raw.prepare(
      `INSERT INTO meta_kv (key, value) VALUES ('${prefix}' || ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
  }

  /** `name` is what follows the prefix in the key: the curve of a launch, or an id of a description save. */
  write(name: string, value: string): void {
    this.stmt.run(name, value);
  }

  close(): void {
    try {
      this.raw.close();
    } catch {
      // Already closed.
    }
  }
}

/* ------------------------------ shared queries ---------------------------- */

export function poolBalance(db: Store, bucket: Bucket): number {
  const row = db.get<{ s: number }>('SELECT COALESCE(SUM(delta), 0) AS s FROM bucket_ledger WHERE bucket = ?', bucket);
  return row?.s ?? 0;
}

export function poolsTotal(db: Store): number {
  const row = db.get<{ s: number }>('SELECT COALESCE(SUM(delta), 0) AS s FROM bucket_ledger');
  return row?.s ?? 0;
}

/**
 * Net spend of a pool since `since`: transfers out, less the ones that were
 * rejected and credited back, plus any transfer fees.
 */
export function poolSpentSince(db: Store, bucket: Bucket, since: number): number {
  const row = db.get<{ s: number }>(
    `SELECT COALESCE(SUM(-delta), 0) AS s FROM bucket_ledger
     WHERE bucket = ? AND ts >= ?
       AND (reason IN ('rescue', 'refund')
            OR (reason = 'adjust' AND (ref LIKE 'revert:%' OR ref LIKE 'fee:%' OR ref LIKE 'late:%')))`,
    bucket,
    since,
  );
  return Math.max(0, row?.s ?? 0);
}

/** Inserts a ledger row; returns false if that (bucket, reason, ref) is already booked. */
export function ledgerAdd(
  db: Store,
  row: { ts: number; bucket: Bucket; delta: number; reason: LedgerReason; ref: string },
): boolean {
  if (!Number.isInteger(row.delta)) throw new Error(`ledger delta must be an integer: ${row.delta}`);
  const r = db.run(
    'INSERT OR IGNORE INTO bucket_ledger (ts, bucket, delta, reason, ref) VALUES (?, ?, ?, ?, ?)',
    row.ts,
    row.bucket,
    row.delta,
    row.reason,
    row.ref,
  );
  return r.changes > 0;
}

export function openSendsTotal(db: Store): number {
  const row = db.get<{ s: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS s FROM sends WHERE status IN ${OPEN_SEND_STATUSES}`,
  );
  return row?.s ?? 0;
}

/** True while a payment to the wallet is in flight: written down, and not yet known to have landed or to be dead. */
export function hasOpenSend(db: Store, destination: string): boolean {
  return (
    db.get<{ x: number }>(
      `SELECT 1 AS x FROM sends WHERE destination = ? AND status IN ${OPEN_SEND_STATUSES} LIMIT 1`,
      destination,
    ) !== undefined
  );
}

/** True when a refund to the wallet was turned down where it is signed (nothing moved) after `since`. */
export function refundRejectedSince(db: Store, destination: string, since: number): boolean {
  return (
    db.get<{ x: number }>(
      "SELECT 1 AS x FROM sends WHERE destination = ? AND kind = 'refund' AND status = 'rejected' AND ts_created > ? LIMIT 1",
      destination,
      since,
    ) !== undefined
  );
}

/** True when a rescue to the wallet has landed and the venue has not credited it yet. */
export function awaitingCredit(db: Store, destination: string): boolean {
  return (
    db.get<{ x: number }>(
      "SELECT 1 AS x FROM sends WHERE destination = ? AND kind = 'rescue' AND status = 'confirmed' AND credited_at IS NULL LIMIT 1",
      destination,
    ) !== undefined
  );
}

/**
 * True while the wallet can get no rescue: a payment to it is in flight, or
 * its last rescue has landed and the venue has not credited it yet. Either
 * way a rescue now would be sized on figures that are about to change.
 *
 * This is about rescues only. A refund goes to the holder's own wallet and
 * never waits on the venue, so the refund queue asks `hasOpenSend`.
 */
export function rescueBusy(db: Store, destination: string): boolean {
  return hasOpenSend(db, destination) || awaitingCredit(db, destination);
}

export function emitEvent(
  db: Store,
  e: { ts: number; type: ActivityType; address?: string | null; amount?: number | null; coin?: string | null; note?: string | null },
): number {
  return db.run(
    'INSERT INTO events (ts, type, address, amount, coin, note) VALUES (?, ?, ?, ?, ?, ?)',
    e.ts,
    e.type,
    e.address ?? null,
    e.amount ?? null,
    e.coin ?? null,
    e.note ?? null,
  ).lastId;
}

/* ---------------------------------- pause --------------------------------- */

export function isPaused(db: Store): boolean {
  return db.kvGet('paused') === '1';
}

export function pauseInfo(db: Store): { paused: boolean; reason: string | null; source: string | null } {
  const paused = isPaused(db);
  return {
    paused,
    reason: paused ? db.kvGet('pause_reason') : null,
    source: paused ? db.kvGet('pause_source') : null,
  };
}

/**
 * Stops all sending. `source` names what raised it, so the same check can
 * lift it again once it passes. Returns true if this call changed the state.
 */
export function setPaused(db: Store, now: number, source: string, reason: string): boolean {
  if (isPaused(db)) return false;
  db.tx(() => {
    db.kvSet('paused', '1');
    db.kvSet('pause_source', source);
    db.kvSet('pause_reason', reason);
    db.kvSet('paused_at', now);
    emitEvent(db, { ts: now, type: 'pause', note: reason });
  });
  return true;
}

/** Lifts a pause. With `source`, only if that source raised it. */
export function clearPaused(db: Store, now: number, note: string, source?: string): boolean {
  if (!isPaused(db)) return false;
  if (source !== undefined && db.kvGet('pause_source') !== source) return false;
  db.tx(() => {
    db.kvSet('paused', '0');
    db.kvDel('pause_source');
    db.kvDel('pause_reason');
    db.kvDel('paused_at');
    emitEvent(db, { ts: now, type: 'resume', note });
  });
  return true;
}

/* ------------------------------- rescue hold ------------------------------ */

/**
 * A stop for rescues only. Refunds go on: they are paid to the holder's own
 * wallet and do not pass through the venue. It is kept apart from the pause,
 * so that neither can hide the other and lifting one never lifts the other.
 */
export function rescueHold(db: Store): { held: boolean; reason: string | null } {
  const reason = db.kvGet('rescue_hold_reason');
  return { held: reason !== null, reason };
}

/**
 * Puts rescues on hold, or brings the reason of a standing hold up to date.
 * Returns true if this call started the hold.
 */
export function setRescueHold(db: Store, now: number, reason: string): boolean {
  const standing = rescueHold(db);
  if (standing.held) {
    if (standing.reason !== reason) db.kvSet('rescue_hold_reason', reason);
    return false;
  }
  db.tx(() => {
    db.kvSet('rescue_hold_reason', reason);
    db.kvSet('rescue_hold_at', now);
    emitEvent(db, { ts: now, type: 'pause', note: reason });
  });
  return true;
}

/** Ends the hold on rescues. Returns true if there was one. */
export function clearRescueHold(db: Store, now: number, note: string): boolean {
  if (!rescueHold(db).held) return false;
  db.tx(() => {
    db.kvDel('rescue_hold_reason');
    db.kvDel('rescue_hold_at');
    emitEvent(db, { ts: now, type: 'resume', note });
  });
  return true;
}
