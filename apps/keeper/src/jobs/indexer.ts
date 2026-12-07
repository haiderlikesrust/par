import type { Ctx } from '../core/context';
import { KV, isExcluded } from '../core/coverage';
import { clearPaused, setPaused } from '../db';
import { parseBig } from '../util';

const STRIKES_TO_PAUSE = 2;
const PAUSE_SOURCE = 'indexer-supply';

/** Where the index keeps its place in `meta_kv`. */
export const INDEXER_KV = {
  /** Slot of the last scan applied. */
  slot: 'indexer_slot',
  /** Time of that slot, ms. */
  time: 'indexer_time',
  supplyCheckedAt: 'supply_checked_at',
} as const;

export interface IndexerResult {
  /** Slot of the scan. */
  slot: number;
  /** False when the scan was not written: it did not add up to the supply, or it was older than the index. */
  applied: boolean;
  /** Balances written by this scan: new holders, changed ones and ones that are gone. */
  changed: number;
  /** People holding the token after this scan. Programs and excluded addresses are not counted. */
  holders: number;
  /** Whether the scan added up to the mint's supply. Null when the scan was older than the index and was not checked. */
  supplyOk: boolean | null;
}

/**
 * Keeps the list of holders and each holder's balance history, from
 * snapshots of every token account read at one slot.
 *
 * A scan is compared with the last one. Each balance that changed writes one
 * checkpoint, stamped with the scan's slot and time; holding age is measured
 * from those. A holder who buys between two scans is therefore held from the
 * scan that first saw them, never from earlier.
 *
 * A scan is only written if it adds up to the mint's own supply. An answer
 * that was cut short would otherwise look like a crowd of holders selling
 * everything, and reset every one of their holding clocks.
 */
export class Indexer {
  private strikes = 0;
  private readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  /** One scan: read, check against the supply, write what changed. Null when no token is configured. */
  async runOnce(): Promise<IndexerResult | null> {
    const { db, holders, cfg, clock, log } = this.ctx;
    if (!holders) return null;
    const env = { db, cfg };

    const scan = await holders.scan();
    // Everything that turns a balance into tokens or dollars reads the decimals from here,
    // including the API process, which has the database and nothing else.
    db.kvSet(KV.decimals, holders.decimals);

    const last = db.kvNum(INDEXER_KV.slot);
    if (last !== null && scan.slot < last) {
      // A node that lags answered. Writing it would run the history backwards.
      log.warn('holder scan is older than the index; ignored', { slot: scan.slot, indexed: last });
      return { slot: scan.slot, applied: false, changed: 0, holders: this.count(), supplyOk: null };
    }

    // One row per owner, whatever the source sent.
    const byOwner = new Map<string, { balance: bigint; programOwned: boolean }>();
    let sum = 0n;
    for (const row of scan.rows) {
      if (row.balance < 0n) throw new Error(`holder scan has a negative balance for ${row.owner}`);
      sum += row.balance;
      const seen = byOwner.get(row.owner);
      if (seen) byOwner.set(row.owner, { balance: seen.balance + row.balance, programOwned: seen.programOwned || row.programOwned });
      else byOwner.set(row.owner, { balance: row.balance, programOwned: row.programOwned });
    }

    /* the scan must add up to the supply before a row of it is believed */
    const supply = await holders.supply();
    const now = clock.now();
    if (sum !== supply) {
      this.strikes++;
      const reason = `token accounts add up to ${sum} but the mint's supply is ${supply} at slot ${scan.slot}`;
      log.error('supply self-check failed; scan not applied', { reason, strikes: this.strikes });
      if (this.strikes >= STRIKES_TO_PAUSE && setPaused(db, now, PAUSE_SOURCE, reason)) log.error('paused', { reason });
      return { slot: scan.slot, applied: false, changed: 0, holders: this.count(), supplyOk: false };
    }

    /* write what changed */
    const programs: string[] = [];
    const people = new Map<string, bigint>();
    for (const [owner, row] of byOwner) {
      // Pools, vaults and burn addresses hold tokens and are nobody's: never holders.
      if (row.programOwned) programs.push(owner);
      else if (row.balance > 0n && !isExcluded(env, owner)) people.set(owner, row.balance);
    }

    let changed = 0;
    db.tx(() => {
      const checkpoint = (address: string, balance: bigint): void => {
        db.run(
          `INSERT INTO balance_checkpoints (address, slot, ts, balance) VALUES (?, ?, ?, ?)
           ON CONFLICT(address, slot) DO UPDATE SET ts = excluded.ts, balance = excluded.balance`,
          address,
          scan.slot,
          scan.time,
          balance.toString(),
        );
        changed++;
      };
      const before = new Map<string, bigint>();
      for (const row of db.all<{ address: string; balance: string }>('SELECT address, balance FROM holders')) {
        before.set(row.address, parseBig(row.balance));
      }
      for (const [address, balance] of people) {
        if (before.get(address) === balance) continue;
        db.run(
          `INSERT INTO holders (address, balance, updated_slot) VALUES (?, ?, ?)
           ON CONFLICT(address) DO UPDATE SET balance = excluded.balance, updated_slot = excluded.updated_slot`,
          address,
          balance.toString(),
          scan.slot,
        );
        checkpoint(address, balance);
      }
      for (const address of before.keys()) {
        if (people.has(address)) continue;
        // Sold everything, or turned out to be a program or an excluded address: no longer a holder.
        db.run('DELETE FROM holders WHERE address = ?', address);
        checkpoint(address, 0n);
      }
      db.kvSet(INDEXER_KV.slot, scan.slot);
      db.kvSet(INDEXER_KV.time, scan.time);
      db.kvSet(KV.supply, supply.toString());
      db.kvSet(INDEXER_KV.supplyCheckedAt, now);
      db.kvSetJson(KV.excludePrograms, programs.sort());
    });

    this.strikes = 0;
    if (clearPaused(db, now, 'holder index adds up to the supply again', PAUSE_SOURCE)) log.info('resumed: supply check passes');
    if (changed > 0) log.debug('holder index updated', { slot: scan.slot, changed, holders: people.size });
    return { slot: scan.slot, applied: true, changed, holders: people.size, supplyOk: true };
  }

  private count(): number {
    return this.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM holders')?.n ?? 0;
  }
}
