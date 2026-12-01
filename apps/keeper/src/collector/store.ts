import type { Store } from '../db';
import type { BatchStatus, PreparedTx, RelayQuote, Stage } from './types';

export interface BatchRow {
  id: number;
  status: BatchStatus;
  stage: Stage;
  error: string | null;
  ts_created: number;
  ts_updated: number;
  ts_stage: number;
  /** HYPE the claim paid, in wei. */
  claimed_wei: string | null;
  /** USDC that reached the payout wallet, in micro. */
  usdc_micro: number | null;
}

export type TxStatus = 'signed' | 'sent' | 'mined' | 'reverted' | 'dropped';

export interface TxRow {
  id: number;
  batch_id: number;
  step: string;
  nonce: number;
  hash: string;
  raw: string;
  status: TxStatus;
  gas_wei: string | null;
  ts_created: number;
  ts_broadcast: number | null;
  ts_updated: number;
}

/**
 * quoted: Relay's order is on file and its transaction may or may not be signed yet.
 * sent: the transaction is in a block and Relay is delivering.
 * filled: the payout wallet's own ledger shows the USDC.
 * refunded: Relay sent the deposit back. void: the transaction never happened or reverted.
 */
export type TransferStatus = 'quoted' | 'sent' | 'filled' | 'refunded' | 'void';

export interface TransferRow {
  id: number;
  batch_id: number;
  seq: number;
  request_id: string;
  amount_wei: string;
  tx_to: string;
  tx_data: string;
  expected_micro: number;
  minimum_micro: number;
  status: TransferStatus;
  out_micro: number;
  out_hash: string | null;
  note: string | null;
  ts_created: number;
  ts_sent: number | null;
  ts_updated: number;
}

/** Columns a batch may have changed after it is created. */
type BatchPatch = Partial<Pick<BatchRow, 'claimed_wei' | 'usdc_micro'>>;

const PATCHABLE = new Set(['claimed_wei', 'usdc_micro']);

/** How the note of a transfer whose deposit reverted on chain begins. Such transfers are counted by it. */
export const REVERTED_NOTE = 'reverted on chain';

/** Everything the collector remembers. Each write is one statement or one transaction. */
export class CollectorStore {
  private readonly db: Store;

  constructor(db: Store) {
    this.db = db;
  }

  /* -------------------------------- batches ------------------------------- */

  get(id: number): BatchRow | undefined {
    return this.db.get<BatchRow>('SELECT * FROM fee_batches WHERE id = ?', id);
  }

  withStatus(status: BatchStatus): BatchRow[] {
    return this.db.all<BatchRow>('SELECT * FROM fee_batches WHERE status = ? ORDER BY id', status);
  }

  /** The newest batch that actually claimed something or is still trying to. */
  last(): BatchRow | undefined {
    return this.db.get<BatchRow>("SELECT * FROM fee_batches WHERE status != 'empty' ORDER BY id DESC LIMIT 1");
  }

  create(now: number): number {
    return this.db.run(
      "INSERT INTO fee_batches (status, stage, ts_created, ts_updated, ts_stage) VALUES ('active', 'claim', ?, ?, ?)",
      now,
      now,
      now,
    ).lastId;
  }

  patch(id: number, now: number, fields: BatchPatch): void {
    const keys = Object.keys(fields).filter((k) => PATCHABLE.has(k));
    if (keys.length === 0) return;
    const values = keys.map((k) => (fields as Record<string, string | number | null>)[k] ?? null);
    this.db.run(`UPDATE fee_batches SET ${keys.map((k) => `${k} = ?`).join(', ')}, ts_updated = ? WHERE id = ?`, ...values, now, id);
  }

  /** Moves a batch to its next stage, with whatever that stage learned, in one write. */
  setStage(id: number, now: number, stage: Stage, fields: BatchPatch = {}): void {
    this.db.tx(() => {
      this.patch(id, now, fields);
      this.db.run('UPDATE fee_batches SET stage = ?, ts_stage = ?, ts_updated = ?, error = NULL WHERE id = ?', stage, now, now, id);
    });
  }

  finish(id: number, now: number, status: 'done' | 'empty', fields: BatchPatch = {}): void {
    this.db.tx(() => {
      this.patch(id, now, fields);
      this.db.run("UPDATE fee_batches SET status = ?, stage = 'done', ts_stage = ?, ts_updated = ?, error = NULL WHERE id = ?", status, now, now, id);
    });
  }

  stick(id: number, now: number, error: string): void {
    this.db.run("UPDATE fee_batches SET status = 'stuck', error = ?, ts_updated = ? WHERE id = ?", error.slice(0, 500), now, id);
  }

  /**
   * Puts a stuck batch back to work at the stage it stopped in, with what
   * failed on chain no longer held against it. Returns false if it was not stuck.
   *
   * A reverted claim otherwise stays the claim of its batch for good (a
   * transaction that reached a block is read again, never made again), and
   * reverted deposits stay counted towards the limit, so the batch would be
   * set aside again on the very next pass. Both are put to one side here:
   * still on file, their gas still on the batch's bill, no longer in the way.
   */
  retry(id: number, now: number): boolean {
    return this.db.tx(() => {
      const changed = this.db.run("UPDATE fee_batches SET status = 'active', error = NULL, ts_updated = ? WHERE id = ? AND status = 'stuck'", now, id).changes > 0;
      if (!changed) return false;
      this.db.run("UPDATE fee_txs SET step = 'claim:retired', ts_updated = ? WHERE batch_id = ? AND step = 'claim' AND status = 'reverted'", now, id);
      this.db.run(
        `UPDATE fee_transfers SET note = 'before a retry: ' || note, ts_updated = ?
         WHERE batch_id = ? AND status = 'void' AND note LIKE '${REVERTED_NOTE}%'`,
        now,
        id,
      );
      return true;
    });
  }

  /**
   * Ends a batch that will go no further, so the next one can start. Returns
   * false unless the batch was stuck or still in flight.
   *
   * Nothing is moved and nothing is undone. Whatever the batch had not
   * finished stays where it is: HYPE in the dev wallet, or a deposit with
   * Relay. An order never funded is voided; one that was funded keeps its
   * status, with a note that it was no longer followed.
   */
  close(id: number, now: number): boolean {
    return this.db.tx(() => {
      const batch = this.get(id);
      if (!batch || (batch.status !== 'stuck' && batch.status !== 'active')) return false;
      this.db.run("UPDATE fee_transfers SET status = 'void', note = ?, ts_updated = ? WHERE batch_id = ? AND status = 'quoted'", 'the batch was closed by hand before this was funded', now, id);
      this.db.run("UPDATE fee_transfers SET note = ?, ts_updated = ? WHERE batch_id = ? AND status = 'sent'", 'the batch was closed by hand: this deposit was no longer followed', now, id);
      const delivered = this.transfers(id).reduce((sum, t) => sum + t.out_micro, 0);
      const was = batch.error ? `closed by hand; it had stopped at ${batch.error}` : `closed by hand at the ${batch.stage} stage`;
      this.db.run(
        "UPDATE fee_batches SET status = 'done', stage = 'done', usdc_micro = ?, error = ?, ts_stage = ?, ts_updated = ? WHERE id = ?",
        delivered,
        was.slice(0, 500),
        now,
        now,
        id,
      );
      return true;
    });
  }

  /* ------------------------------ transactions ---------------------------- */

  txs(batchId: number, step: string): TxRow[] {
    return this.db.all<TxRow>('SELECT * FROM fee_txs WHERE batch_id = ? AND step = ? ORDER BY id', batchId, step);
  }

  addTx(batchId: number, step: string, tx: PreparedTx, now: number): number {
    return this.db.run(
      "INSERT INTO fee_txs (batch_id, step, nonce, hash, raw, status, ts_created, ts_updated) VALUES (?, ?, ?, ?, ?, 'signed', ?, ?)",
      batchId,
      step,
      tx.nonce,
      tx.hash,
      tx.raw,
      now,
      now,
    ).lastId;
  }

  markTx(id: number, now: number, status: TxStatus, gasWei?: bigint): void {
    this.db.run(
      'UPDATE fee_txs SET status = ?, gas_wei = COALESCE(?, gas_wei), ts_updated = ? WHERE id = ?',
      status,
      gasWei === undefined ? null : gasWei.toString(),
      now,
      id,
    );
  }

  markBroadcast(id: number, now: number): void {
    this.db.run("UPDATE fee_txs SET status = 'sent', ts_broadcast = ?, ts_updated = ? WHERE id = ?", now, now, id);
  }

  /** Gas a batch has paid, over every transaction of its that reached a block. */
  gasSpent(batchId: number): bigint {
    const rows = this.db.all<{ gas_wei: string | null }>(
      "SELECT gas_wei FROM fee_txs WHERE batch_id = ? AND status IN ('mined', 'reverted')",
      batchId,
    );
    return rows.reduce((sum, r) => sum + (r.gas_wei ? BigInt(r.gas_wei) : 0n), 0n);
  }

  /* -------------------------------- transfers ------------------------------ */

  transfers(batchId: number): TransferRow[] {
    return this.db.all<TransferRow>('SELECT * FROM fee_transfers WHERE batch_id = ? ORDER BY seq', batchId);
  }

  /** Records Relay's order before anything is signed for it. */
  addTransfer(batchId: number, seq: number, amountWei: bigint, q: RelayQuote, now: number): number {
    return this.db.run(
      `INSERT INTO fee_transfers (batch_id, seq, request_id, amount_wei, tx_to, tx_data, expected_micro, minimum_micro, status, ts_created, ts_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'quoted', ?, ?)`,
      batchId,
      seq,
      q.requestId.toLowerCase(),
      amountWei.toString(),
      q.tx.to.toLowerCase(),
      q.tx.data,
      q.expectedMicro,
      q.minimumMicro,
      now,
      now,
    ).lastId;
  }

  markSent(id: number, now: number): void {
    this.db.run("UPDATE fee_transfers SET status = 'sent', ts_sent = ?, ts_updated = ? WHERE id = ?", now, now, id);
  }

  markFilled(id: number, now: number, outMicro: number, outHash: string): void {
    this.db.run(
      "UPDATE fee_transfers SET status = 'filled', out_micro = ?, out_hash = ?, note = NULL, ts_updated = ? WHERE id = ?",
      outMicro,
      outHash.toLowerCase(),
      now,
      id,
    );
  }

  /** Arrivals in the payout wallet that a transfer has already been matched to. */
  outHashes(): Set<string> {
    const rows = this.db.all<{ out_hash: string }>('SELECT out_hash FROM fee_transfers WHERE out_hash IS NOT NULL');
    return new Set(rows.map((r) => r.out_hash));
  }

  /** Closes a transfer that moved nothing to the payout wallet, with why. */
  closeTransfer(id: number, now: number, status: 'refunded' | 'void', note: string): void {
    this.db.run('UPDATE fee_transfers SET status = ?, note = ?, ts_updated = ? WHERE id = ?', status, note.slice(0, 300), now, id);
  }
}
