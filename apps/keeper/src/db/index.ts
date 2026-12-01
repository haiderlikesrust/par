import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync, type SQLInputValue } from 'node:sqlite';
import type { ActivityType, CapReason, KeeperMode, QueueStatus, TierId } from '@parry/shared';

/* --------------------------------- rows ---------------------------------- */

export type Bucket = 'protection' | 'refund';
export type LedgerReason = 'deposit' | 'rescue' | 'refund' | 'adjust';
export type SendKind = 'rescue' | 'refund';
export type SendStatus = 'intent' | 'submitted' | 'confirmed' | 'rejected' | 'unknown' | 'dry';
export type RescueStatus = 'sent' | 'pending' | 'would-send' | 'skipped' | 'failed';
export type WalletClass = 'C0' | 'C1' | 'C2' | 'C3' | 'C4';

export const OPEN_SEND_STATUSES = "('intent','submitted','unknown')";

export interface HolderRow {
  address: string;
  balance: string;
  updated_block: number;
}

export interface CheckpointRow {
  address: string;
  block: number;
  log_index: number;
  ts: number;
  balance: string;
}

export interface WalletRow {
  address: string;
  hl_exists: number | null;
  account_mode: string | null;
  mode_checked_at: number | null;
  class: WalletClass;
  next_poll_at: number;
  last_poll_at: number | null;
  av: number | null;
  mm: number | null;
  ntl: number | null;
  isolated_margin: number | null;
  ratio: number | null;
  buffer: number | null;
  cross_positions: number;
  isolated_positions: number;
  mids_ref_json: string | null;
  ledger_cursor_ms: number | null;
  suspended_until: number | null;
  reason_code: string | null;
}

export interface PositionRow {
  address: string;
  coin: string;
  szi: number;
  entry_px: number | null;
  lev_type: 'cross' | 'isolated';
  leverage: number | null;
  liq_px: number | null;
  position_value: number;
  first_seen_ts: number;
  seen_count: number;
  last_increase_ts: number;
  updated_ts: number;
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
}

export interface SendRow {
  id: number;
  kind: SendKind;
  ref_id: number;
  destination: string;
  amount: number;
  nonce: number;
  status: SendStatus;
  ts_created: number;
  ts_confirmed: number | null;
  hl_hash: string | null;
  error: string | null;
}

export interface LiquidationRow {
  id: number;
  address: string;
  hl_hash: string;
  ts: number;
  lev_type: 'cross' | 'isolated';
  coin: string | null;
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
  claimable_wei: string | null;
  hype_usd: number | null;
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

/** Opens (and creates) the keeper's read-write database. */
export function openDb(path: string, mode: KeeperMode): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA synchronous = FULL');
  raw.exec('PRAGMA busy_timeout = 5000');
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
    const found = store.kvGet('db_mode');
    if (found !== null && found !== mode) throw new WrongModeError(path, found, mode);
  } catch (e) {
    store.close();
    if (e instanceof WrongModeError) throw e;
    return null; // schema not there yet
  }
  return store;
}

/**
 * The one write the API is allowed: leaving a "poll this holder sooner"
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

export function hasOpenSend(db: Store, destination: string): boolean {
  return (
    db.get<{ x: number }>(
      `SELECT 1 AS x FROM sends WHERE destination = ? AND status IN ${OPEN_SEND_STATUSES} LIMIT 1`,
      destination,
    ) !== undefined
  );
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
