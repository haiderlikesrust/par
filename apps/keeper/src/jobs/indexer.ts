import type { Ctx } from '../core/context';
import { KV } from '../core/coverage';
import { clearPaused, setPaused } from '../db';
import { LogRangeError, type TransferLog } from '../ports';
import { MINUTE, ZERO_ADDRESS, errMsg, mapLimit, parseBig } from '../util';

/**
 * Block span of one log query. Elysium allows 10,000 blocks for a query
 * that names only the contract and the event (100,000 needs an indexed
 * address as well, which a whole-token index cannot give). Larger spans are
 * tried after a success in case a node allows them, and the limit a node
 * reports is remembered.
 */
const START_RANGE = 10_000;
const MAX_RANGE = 100_000;
const PROGRESS_EVERY_MS = 10_000;
/** An answer this long was probably cut off: ask again for half the range. */
const MAX_LOGS = 10_000;
const TIMESTAMP_CONCURRENCY = 25;
const HOLDER_COMPARE_EVERY_MS = 10 * MINUTE;
const SUPPLY_RECHECK_MS = 5 * MINUTE;
const STRIKES_TO_PAUSE = 2;
const PAUSE_SOURCE = 'indexer-supply';

export class IndexerInconsistency extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexerInconsistency';
  }
}

export interface IndexerResult {
  /** Last block fully applied. */
  cursor: number;
  head: number;
  logs: number;
  /** Null when the check did not run this cycle. */
  supplyOk: boolean | null;
}

/**
 * Rebuilds every holder's balance history from `Transfer` logs. Each
 * transfer writes a checkpoint for both sides, stamped with its block time,
 * which is what holding age is measured from.
 */
export class Indexer {
  private range = START_RANGE;
  private ceiling = MAX_RANGE;
  private strikes = 0;
  private lastCompareAt = 0;
  private lastSupplyCheckAt = Number.NEGATIVE_INFINITY;
  private readonly blockTs = new Map<number, number>();
  private readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  private startBlock(): number | null {
    const { db, cfg } = this.ctx;
    if (cfg.indexFromBlock !== null) return cfg.indexFromBlock;
    const card = db.kvJson<{ launchBlock?: number | null }>(KV.tokenCard);
    return typeof card?.launchBlock === 'number' ? card.launchBlock : null;
  }

  private async timestamps(blocks: number[]): Promise<void> {
    const chain = this.ctx.chain;
    if (!chain) return;
    const missing = blocks.filter((b) => !this.blockTs.has(b));
    await mapLimit(missing, TIMESTAMP_CONCURRENCY, async (b) => {
      this.blockTs.set(b, await chain.blockTimestamp(b));
    });
    if (this.blockTs.size > 60_000) {
      const keep = new Set(blocks);
      for (const k of this.blockTs.keys()) {
        if (this.blockTs.size <= 20_000) break;
        if (!keep.has(k)) this.blockTs.delete(k);
      }
    }
  }

  /** Applies one range of logs and moves the cursor, atomically. */
  private async apply(logs: TransferLog[], toBlock: number): Promise<void> {
    const { db } = this.ctx;
    const sorted = [...logs].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
    // Take block times from the logs where the node supplies them; read the block only for the rest.
    for (const l of sorted) if (l.timestamp !== undefined && l.timestamp > 0) this.blockTs.set(l.block, l.timestamp);
    await this.timestamps([...new Set(sorted.map((l) => l.block))]);

    db.tx(() => {
      const balances = new Map<string, bigint>();
      const touched = new Map<string, number>();
      const load = (address: string): bigint => {
        let v = balances.get(address);
        if (v === undefined) {
          v = parseBig(db.get<{ balance: string }>('SELECT balance FROM holders WHERE address = ?', address)?.balance);
          balances.set(address, v);
        }
        return v;
      };
      const checkpoint = (address: string, log: TransferLog, balance: bigint): void => {
        const ts = this.blockTs.get(log.block);
        if (ts === undefined) throw new Error(`no timestamp for block ${log.block}`);
        db.run(
          `INSERT INTO balance_checkpoints (address, block, log_index, ts, balance) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(address, block, log_index) DO UPDATE SET ts = excluded.ts, balance = excluded.balance`,
          address,
          log.block,
          log.logIndex,
          ts,
          balance.toString(),
        );
        touched.set(address, log.block);
      };

      for (const log of sorted) {
        if (log.value === 0n && log.from === log.to) continue;
        if (log.from !== ZERO_ADDRESS) {
          const next = load(log.from) - log.value;
          if (next < 0n) {
            throw new IndexerInconsistency(
              `balance of ${log.from} would go negative at block ${log.block}; is INDEX_FROM_BLOCK after the token's first transfer?`,
            );
          }
          balances.set(log.from, next);
        }
        if (log.to !== ZERO_ADDRESS) balances.set(log.to, load(log.to) + log.value);
        if (log.from !== ZERO_ADDRESS) checkpoint(log.from, log, load(log.from));
        if (log.to !== ZERO_ADDRESS && log.to !== log.from) checkpoint(log.to, log, load(log.to));
      }

      for (const [address, block] of touched) {
        const balance = load(address);
        if (balance === 0n) db.run('DELETE FROM holders WHERE address = ?', address);
        else {
          db.run(
            `INSERT INTO holders (address, balance, updated_block) VALUES (?, ?, ?)
             ON CONFLICT(address) DO UPDATE SET balance = excluded.balance, updated_block = excluded.updated_block`,
            address,
            balance.toString(),
            block,
          );
        }
      }
      db.kvSet('indexer_block', toBlock);
    });
  }

  /** Sum of every indexed balance must equal the token's own total supply at the same block. */
  private async checkSupply(cursor: number): Promise<boolean | null> {
    const { db, chain, clock, log } = this.ctx;
    if (!chain) return null;
    let onchain: bigint;
    try {
      onchain = await chain.totalSupply(cursor);
    } catch (e) {
      log.warn('supply self-check skipped: could not read totalSupply', { block: cursor, error: errMsg(e) });
      return null;
    }
    let sum = 0n;
    for (const row of db.all<{ balance: string }>('SELECT balance FROM holders')) sum += parseBig(row.balance);
    const now = clock.now();
    if (sum === onchain) {
      this.strikes = 0;
      db.kvSet(KV.supply, onchain.toString());
      db.kvSet('supply_checked_at', now);
      if (clearPaused(db, now, 'holder index matches total supply again', PAUSE_SOURCE)) log.info('resumed: supply check passes');
      return true;
    }
    this.strikes++;
    const reason = `holder balances sum to ${sum} but totalSupply is ${onchain} at block ${cursor}`;
    log.error('supply self-check failed', { reason, strikes: this.strikes });
    if (this.strikes >= STRIKES_TO_PAUSE && setPaused(db, now, PAUSE_SOURCE, reason)) log.error('paused', { reason });
    return false;
  }

  /** Cross-checks our largest holders against the launchpad's own list. Informational. */
  private async compareTopHolders(): Promise<void> {
    const { db, tokenFeed, clock, log } = this.ctx;
    const now = clock.now();
    if (!tokenFeed || now - this.lastCompareAt < HOLDER_COMPARE_EVERY_MS) return;
    this.lastCompareAt = now;
    try {
      const top = await tokenFeed.topHolders(200);
      let mismatched = 0;
      for (const h of top) {
        const ours = parseBig(db.get<{ balance: string }>('SELECT balance FROM holders WHERE address = ?', h.address)?.balance);
        if (ours !== h.balance) mismatched++;
      }
      db.kvSetJson('holders_check', { ts: now, compared: top.length, mismatched });
      // A few differences are normal: the two indexers are never at the same block.
      if (top.length > 0 && mismatched > Math.max(3, Math.ceil(top.length * 0.05))) {
        log.warn('top holders differ from the launchpad list', { compared: top.length, mismatched });
      }
    } catch (e) {
      log.warn('could not compare top holders', { error: errMsg(e) });
    }
  }

  /** Catches up to the chain head (less a few blocks) and runs the self-checks. */
  async runOnce(): Promise<IndexerResult | null> {
    const { db, chain, cfg, clock, log } = this.ctx;
    if (!chain || !cfg.tokenAddress) return null;

    const start = this.startBlock();
    let cursor = db.kvNum('indexer_block');
    if (cursor === null) {
      if (start === null) {
        log.warn('indexer idle: set INDEX_FROM_BLOCK (the token launch block is not known yet)');
        return null;
      }
      cursor = start - 1;
    }
    const head = (await chain.blockNumber()) - cfg.indexLagBlocks;
    let total = 0;
    let lastProgress = clock.now();

    try {
      while (cursor < head) {
        const from = cursor + 1;
        const to = Math.min(from + this.range - 1, head);
        let logs: TransferLog[];
        try {
          logs = await chain.transferLogs(from, to);
        } catch (e) {
          if (e instanceof LogRangeError && to > from) {
            const span = to - from + 1;
            if (e.maxRange !== null && e.maxRange >= 1 && e.maxRange < span) {
              // The node said what its limit is: go straight to it and never ask for more again.
              this.ceiling = Math.min(this.ceiling, e.maxRange);
              this.range = this.ceiling;
            } else {
              // It only said "too much" (often: too many logs in this stretch). Halve, and grow back after.
              this.range = Math.max(1, Math.floor(span / 2));
            }
            continue;
          }
          throw e;
        }
        if (logs.length >= MAX_LOGS && to > from) {
          this.range = Math.max(1, Math.floor((to - from + 1) / 2));
          continue;
        }
        await this.apply(logs, to);
        total += logs.length;
        cursor = to;
        this.range = Math.min(this.ceiling, this.range * 2);
        if (clock.now() - lastProgress > PROGRESS_EVERY_MS && cursor < head) {
          lastProgress = clock.now();
          log.info('indexing holders', { block: cursor, head, behind: head - cursor, logs: total });
        }
      }
    } catch (e) {
      if (e instanceof IndexerInconsistency) {
        if (setPaused(db, clock.now(), PAUSE_SOURCE, e.message)) log.error('paused', { reason: e.message });
      }
      throw e;
    }

    db.kvSet('indexer_head', head);
    // Re-check whenever balances moved, while a mismatch stands, and otherwise every few minutes.
    const now = clock.now();
    const due = total > 0 || this.strikes > 0 || now - this.lastSupplyCheckAt >= SUPPLY_RECHECK_MS;
    let supplyOk: boolean | null = null;
    if (cursor >= head && due) {
      supplyOk = await this.checkSupply(cursor);
      if (supplyOk !== null) this.lastSupplyCheckAt = now;
    }
    await this.compareTopHolders();
    if (total > 0) log.debug('indexed transfers', { logs: total, cursor });
    return { cursor, head, logs: total, supplyOk };
  }
}
