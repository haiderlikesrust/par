import type { Store } from '../db';
import type { SignedTx } from '../ports';
import type { BatchStatus, Stage, SwapOffer } from './types';

export interface BatchRow {
  id: number;
  status: BatchStatus;
  stage: Stage;
  error: string | null;
  ts_created: number;
  ts_updated: number;
  ts_stage: number;
  /** SOL the claim paid, in lamports. */
  claimed_lamports: string | null;
  /** USDC that reached the payout wallet, in micro. */
  usdc_micro: number | null;
}

/**
 * signed: the bytes are on file and may or may not have reached the network.
 * sent: they were handed to an RPC at least once.
 * landed, failed: the transaction is finalized, and did or did not succeed.
 * expired: its last valid block height has passed and the chain never saw it. It can never land.
 */
export type TxStatus = 'signed' | 'sent' | 'landed' | 'failed' | 'expired';

export interface TxRow {
  id: number;
  batch_id: number;
  step: string;
  sig: string;
  raw: string;
  last_valid_height: number;
  status: TxStatus;
  /** SOL the transaction cost the collector wallet, in lamports: for a swap the SOL swapped and the fee, otherwise the fee. */
  spent_lamports: string | null;
  ts_created: number;
  ts_broadcast: number | null;
  ts_updated: number;
}

/**
 * open: the swap's transaction is signed and on file, and its fate is not known yet.
 * filled: it is finalized, and the USDC it delivered is on record.
 * void: it moved nothing, because it expired unsent or failed on chain.
 */
export type SwapStatus = 'open' | 'filled' | 'void';

export interface SwapRow {
  id: number;
  batch_id: number;
  seq: number;
  /** How the exchange routed it, for a person reading the table. */
  route: string;
  /** SOL the swap carries, in lamports. */
  lamports: string;
  expected_micro: number;
  minimum_micro: number;
  floor_micro: number;
  status: SwapStatus;
  /** USDC the finalized transaction delivered, in micro. */
  out_micro: number;
  sig: string;
  note: string | null;
  ts_created: number;
  ts_updated: number;
}

/** Columns a batch may have changed after it is created. */
type BatchPatch = Partial<Pick<BatchRow, 'claimed_lamports' | 'usdc_micro'>>;

const PATCHABLE = new Set(['claimed_lamports', 'usdc_micro']);

/** How the note of a swap that failed on chain begins. Such swaps are counted by it. */
export const FAILED_NOTE = 'failed on chain';

/** The step a swap's transaction is filed under. */
export const swapStep = (seq: number): string => `swap:${seq}`;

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
    return this.db.run("INSERT INTO fee_batches (status, stage, ts_created, ts_updated, ts_stage) VALUES ('active', 'claim', ?, ?, ?)", now, now, now).lastId;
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
   * A claim or a forward that failed otherwise stays the transaction of its
   * step for good (one that reached a block is read again, never made again),
   * and failed swaps stay counted towards the limit, so the batch would be
   * set aside again on the very next pass. Both are put to one side here:
   * still on file, their fees still on the batch's bill, no longer in the way.
   */
  retry(id: number, now: number): boolean {
    return this.db.tx(() => {
      const changed = this.db.run("UPDATE fee_batches SET status = 'active', error = NULL, ts_updated = ? WHERE id = ? AND status = 'stuck'", now, id).changes > 0;
      if (!changed) return false;
      this.db.run("UPDATE fee_txs SET step = step || ':retired', ts_updated = ? WHERE batch_id = ? AND step IN ('claim', 'forward') AND status = 'failed'", now, id);
      this.db.run(
        `UPDATE fee_swaps SET note = 'before a retry: ' || note, ts_updated = ?
         WHERE batch_id = ? AND status = 'void' AND note LIKE '${FAILED_NOTE}%'`,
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
   * finished stays where it is: SOL, or USDC not yet forwarded, in the
   * collector wallet. A swap whose transaction was still open is no longer
   * followed; should it land after all, its USDC reaches the payout wallet
   * all the same and is booked there like any other arrival.
   */
  close(id: number, now: number, deliveredMicro: number): boolean {
    return this.db.tx(() => {
      const batch = this.get(id);
      if (!batch || (batch.status !== 'stuck' && batch.status !== 'active')) return false;
      this.db.run("UPDATE fee_swaps SET status = 'void', note = ?, ts_updated = ? WHERE batch_id = ? AND status = 'open'", 'the batch was closed by hand: this swap was no longer followed', now, id);
      const was = batch.error ? `closed by hand; it had stopped at ${batch.error}` : `closed by hand at the ${batch.stage} stage`;
      this.db.run("UPDATE fee_batches SET status = 'done', stage = 'done', usdc_micro = ?, error = ?, ts_stage = ?, ts_updated = ? WHERE id = ?", deliveredMicro, was.slice(0, 500), now, now, id);
      return true;
    });
  }

  /* ------------------------------ transactions ---------------------------- */

  txs(batchId: number, step: string): TxRow[] {
    return this.db.all<TxRow>('SELECT * FROM fee_txs WHERE batch_id = ? AND step = ? ORDER BY id', batchId, step);
  }

  tx(id: number): TxRow | undefined {
    return this.db.get<TxRow>('SELECT * FROM fee_txs WHERE id = ?', id);
  }

  /** Files a signed transaction. Nothing is ever broadcast that is not on file first. */
  addTx(batchId: number, step: string, tx: SignedTx, now: number): number {
    return this.db.run(
      "INSERT INTO fee_txs (batch_id, step, sig, raw, last_valid_height, status, ts_created, ts_updated) VALUES (?, ?, ?, ?, ?, 'signed', ?, ?)",
      batchId,
      step,
      tx.sig,
      tx.raw,
      tx.lastValidHeight,
      now,
      now,
    ).lastId;
  }

  markTx(id: number, now: number, status: TxStatus, spentLamports?: bigint): void {
    this.db.run(
      'UPDATE fee_txs SET status = ?, spent_lamports = COALESCE(?, spent_lamports), ts_updated = ? WHERE id = ?',
      status,
      spentLamports === undefined ? null : spentLamports.toString(),
      now,
      id,
    );
  }

  markBroadcast(id: number, now: number): void {
    // A row that has meanwhile been settled keeps its status: only the time of the send is noted.
    this.db.run("UPDATE fee_txs SET status = CASE WHEN status = 'signed' THEN 'sent' ELSE status END, ts_broadcast = ?, ts_updated = ? WHERE id = ?", now, now, id);
  }

  /** SOL a batch has spent, over every transaction of its that reached a block: fees, and the SOL its swaps carried. */
  spent(batchId: number): bigint {
    const rows = this.db.all<{ spent_lamports: string | null }>("SELECT spent_lamports FROM fee_txs WHERE batch_id = ? AND status IN ('landed', 'failed')", batchId);
    return rows.reduce((sum, r) => sum + (r.spent_lamports ? BigInt(r.spent_lamports) : 0n), 0n);
  }

  /* ---------------------------------- swaps -------------------------------- */

  swaps(batchId: number): SwapRow[] {
    return this.db.all<SwapRow>('SELECT * FROM fee_swaps WHERE batch_id = ? ORDER BY seq', batchId);
  }

  /**
   * Files a swap together with its signed transaction, in one write: either
   * both are on record or neither is, so there is never a signed swap the
   * database does not know about, nor a swap on file with nothing to follow.
   */
  addSwap(batchId: number, seq: number, offer: SwapOffer, tx: SignedTx, now: number): { swapId: number; txId: number } {
    return this.db.tx(() => {
      const txId = this.addTx(batchId, swapStep(seq), tx, now);
      const swapId = this.db.run(
        `INSERT INTO fee_swaps (batch_id, seq, route, lamports, expected_micro, minimum_micro, floor_micro, status, sig, ts_created, ts_updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
        batchId,
        seq,
        offer.route.slice(0, 200),
        offer.lamports.toString(),
        offer.expectedMicro,
        offer.minimumMicro,
        offer.floorMicro,
        tx.sig,
        now,
        now,
      ).lastId;
      return { swapId, txId };
    });
  }

  fillSwap(id: number, now: number, outMicro: number): void {
    this.db.run("UPDATE fee_swaps SET status = 'filled', out_micro = ?, note = NULL, ts_updated = ? WHERE id = ?", outMicro, now, id);
  }

  /** Closes a swap that moved nothing, with why. */
  voidSwap(id: number, now: number, note: string): void {
    this.db.run("UPDATE fee_swaps SET status = 'void', note = ?, ts_updated = ? WHERE id = ?", note.slice(0, 300), now, id);
  }
}
