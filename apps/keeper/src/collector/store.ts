import type { Store } from '../db';
import type { BatchStatus, EvmChain, PreparedTx, Stage } from './types';

export interface BatchRow {
  id: number;
  status: BatchStatus;
  stage: Stage;
  error: string | null;
  ts_created: number;
  ts_updated: number;
  ts_stage: number;
  claimed_wei: string | null;
  withdraw_wei: string | null;
  withdrawal: string | null;
  core_wei: string | null;
  ts_core: number | null;
  usdc_micro: number | null;
  perp_nonce: number | null;
  send_nonce: number | null;
  sent_micro: number | null;
}

export type TxStatus = 'signed' | 'sent' | 'mined' | 'reverted' | 'dropped';

export interface TxRow {
  id: number;
  batch_id: number;
  step: string;
  chain: EvmChain;
  nonce: number;
  hash: string;
  raw: string;
  status: TxStatus;
  gas_wei: string | null;
  ts_created: number;
  ts_broadcast: number | null;
  ts_updated: number;
}

export type OrderStatus = 'placing' | 'filled' | 'empty';

export interface OrderRow {
  id: number;
  batch_id: number;
  cloid: string;
  nonce: number;
  sz: string;
  limit_px: string;
  status: OrderStatus;
  filled_sz: string;
  usdc_micro: number;
  note: string | null;
  ts_created: number;
  ts_updated: number;
}

/** Columns a batch may have changed after it is created. */
type BatchPatch = Partial<
  Pick<BatchRow, 'claimed_wei' | 'withdraw_wei' | 'withdrawal' | 'core_wei' | 'ts_core' | 'usdc_micro' | 'perp_nonce' | 'send_nonce' | 'sent_micro'>
>;

const PATCHABLE = new Set(['claimed_wei', 'withdraw_wei', 'withdrawal', 'core_wei', 'ts_core', 'usdc_micro', 'perp_nonce', 'send_nonce', 'sent_micro']);
const NONCE_KEY = 'collector_hl_nonce';

/** Everything the collector remembers. Each write is one statement or one transaction. */
export class CollectorStore {
  private readonly db: Store;

  constructor(db: Store) {
    this.db = db;
  }

  /* -------------------------------- batches ------------------------------- */

  get(id: number): BatchRow | undefined {
    return this.db.get<BatchRow>('SELECT * FROM collections WHERE id = ?', id);
  }

  withStatus(status: BatchStatus): BatchRow[] {
    return this.db.all<BatchRow>('SELECT * FROM collections WHERE status = ? ORDER BY id', status);
  }

  /** The newest batch that actually claimed something or is still trying to. */
  last(): BatchRow | undefined {
    return this.db.get<BatchRow>("SELECT * FROM collections WHERE status != 'empty' ORDER BY id DESC LIMIT 1");
  }

  create(now: number): number {
    return this.db.run(
      "INSERT INTO collections (status, stage, ts_created, ts_updated, ts_stage) VALUES ('active', 'claim', ?, ?, ?)",
      now,
      now,
      now,
    ).lastId;
  }

  patch(id: number, now: number, fields: BatchPatch): void {
    const keys = Object.keys(fields).filter((k) => PATCHABLE.has(k));
    if (keys.length === 0) return;
    const values = keys.map((k) => (fields as Record<string, string | number | null>)[k] ?? null);
    this.db.run(`UPDATE collections SET ${keys.map((k) => `${k} = ?`).join(', ')}, ts_updated = ? WHERE id = ?`, ...values, now, id);
  }

  /** Moves a batch to its next stage, with whatever that stage learned, in one write. */
  setStage(id: number, now: number, stage: Stage, fields: BatchPatch = {}): void {
    this.db.tx(() => {
      this.patch(id, now, fields);
      this.db.run('UPDATE collections SET stage = ?, ts_stage = ?, ts_updated = ?, error = NULL WHERE id = ?', stage, now, now, id);
    });
  }

  finish(id: number, now: number, status: 'done' | 'empty', fields: BatchPatch = {}): void {
    this.db.tx(() => {
      this.patch(id, now, fields);
      this.db.run("UPDATE collections SET status = ?, stage = 'done', ts_stage = ?, ts_updated = ?, error = NULL WHERE id = ?", status, now, now, id);
    });
  }

  stick(id: number, now: number, error: string): void {
    this.db.run("UPDATE collections SET status = 'stuck', error = ?, ts_updated = ? WHERE id = ?", error.slice(0, 500), now, id);
  }

  /** Puts a stuck batch back to work at the stage it stopped in. Returns false if it was not stuck. */
  unstick(id: number, now: number): boolean {
    return this.db.run("UPDATE collections SET status = 'active', error = NULL, ts_updated = ? WHERE id = ? AND status = 'stuck'", now, id).changes > 0;
  }

  /* ------------------------------ transactions ---------------------------- */

  txs(batchId: number, step: string): TxRow[] {
    return this.db.all<TxRow>('SELECT * FROM collection_txs WHERE batch_id = ? AND step = ? ORDER BY id', batchId, step);
  }

  addTx(batchId: number, step: string, chain: EvmChain, tx: PreparedTx, now: number): number {
    return this.db.run(
      `INSERT INTO collection_txs (batch_id, step, chain, nonce, hash, raw, status, ts_created, ts_updated)
       VALUES (?, ?, ?, ?, ?, ?, 'signed', ?, ?)`,
      batchId,
      step,
      chain,
      tx.nonce,
      tx.hash,
      tx.raw,
      now,
      now,
    ).lastId;
  }

  markTx(id: number, now: number, status: TxStatus, gasWei?: bigint): void {
    this.db.run(
      'UPDATE collection_txs SET status = ?, gas_wei = COALESCE(?, gas_wei), ts_updated = ? WHERE id = ?',
      status,
      gasWei === undefined ? null : gasWei.toString(),
      now,
      id,
    );
  }

  markBroadcast(id: number, now: number): void {
    this.db.run("UPDATE collection_txs SET status = 'sent', ts_broadcast = ?, ts_updated = ? WHERE id = ?", now, now, id);
  }

  /** Gas a batch has paid on one chain, over every transaction of its that reached a block. */
  gasSpent(batchId: number, chain: EvmChain): bigint {
    const rows = this.db.all<{ gas_wei: string | null }>(
      "SELECT gas_wei FROM collection_txs WHERE batch_id = ? AND chain = ? AND status IN ('mined', 'reverted')",
      batchId,
      chain,
    );
    return rows.reduce((sum, r) => sum + (r.gas_wei ? BigInt(r.gas_wei) : 0n), 0n);
  }

  /* --------------------------------- orders ------------------------------- */

  orders(batchId: number): OrderRow[] {
    return this.db.all<OrderRow>('SELECT * FROM collection_orders WHERE batch_id = ? ORDER BY id', batchId);
  }

  addOrder(batchId: number, order: { cloid: string; nonce: number; sz: string; limitPx: string }, now: number): number {
    return this.db.run(
      "INSERT INTO collection_orders (batch_id, cloid, nonce, sz, limit_px, status, ts_created, ts_updated) VALUES (?, ?, ?, ?, ?, 'placing', ?, ?)",
      batchId,
      order.cloid,
      order.nonce,
      order.sz,
      order.limitPx,
      now,
      now,
    ).lastId;
  }

  settleOrder(id: number, now: number, status: OrderStatus, filledSz: string, usdcMicro: number, note: string | null): void {
    this.db.run(
      'UPDATE collection_orders SET status = ?, filled_sz = ?, usdc_micro = ?, note = ?, ts_updated = ? WHERE id = ?',
      status,
      filledSz,
      usdcMicro,
      note === null ? null : note.slice(0, 300),
      now,
      id,
    );
  }

  /* ---------------------------------- nonce ------------------------------- */

  /**
   * A fresh Hyperliquid nonce: the time in milliseconds, and always above the
   * last one handed out, so two actions never share one even across restarts.
   */
  nextNonce(now: number): number {
    return this.db.tx(() => {
      const last = this.db.kvNum(NONCE_KEY) ?? 0;
      const next = Math.max(now, last + 1);
      this.db.kvSet(NONCE_KEY, next);
      return next;
    });
  }
}
