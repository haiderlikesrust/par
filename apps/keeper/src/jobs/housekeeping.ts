import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Ctx } from '../core/context';
import { KV } from '../core/coverage';
import type { TokenFacts } from '../ports';
import { HOUR, errMsg } from '../util';

/** A lease not refreshed for this long is considered abandoned. */
export const LEASE_TTL_MS = 30_000;

interface Lease {
  owner: string;
  pid: number;
  host: string;
  heartbeat: number;
}

export class LeaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeaseError';
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but is not ours to signal.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Trading fees waiting in the token's pool, not yet collected. Display only. */
export interface UnclaimedFees {
  ts: number;
  sol: number;
  usd: number | null;
}

/** Where the venue quotes SOL, for putting a dollar figure on fees that are held in SOL. */
const SOL_MARKET = 'PERP_SOL_USDC';
/** An hour of samples, one every five minutes: fewer is not yet an average. */
const MIN_PRICE_SAMPLES = 12;

/**
 * The single-instance lease, the heartbeat the API reports, and the
 * periodic snapshot of the token's market facts and the fees waiting in its pool. None of
 * the display data here is allowed to stop the keeper.
 */
export class Housekeeping {
  readonly owner = randomUUID();
  private held = false;
  private readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  /** Takes the lease, or throws if another live keeper holds it on this database. */
  acquireLease(): void {
    const { db, clock } = this.ctx;
    db.tx(() => {
      const now = clock.now();
      const current = db.kvJson<Lease>('lease');
      if (current && current.owner !== this.owner) {
        const fresh = now - current.heartbeat < LEASE_TTL_MS;
        // A holder on this machine whose process is gone can be replaced at once.
        const dead = current.host === hostname() && !pidAlive(current.pid);
        if (fresh && !dead) {
          throw new LeaseError(
            `another keeper (pid ${current.pid} on ${current.host}) holds this database; refusing to start a second one`,
          );
        }
      }
      this.write(now);
      this.held = true;
    });
  }

  private write(now: number): void {
    const { db, venue } = this.ctx;
    const lease: Lease = { owner: this.owner, pid: process.pid, host: hostname(), heartbeat: now };
    db.kvSetJson('lease', lease);
    db.kvSet('keeper_heartbeat', now);
    db.kvSet('weight_per_min', venue.weightPerMin());
  }

  /** Refreshes the lease. Throws if another keeper has taken it: this one must stop. */
  heartbeat(): void {
    const { db, clock } = this.ctx;
    if (!this.held) return;
    db.tx(() => {
      const current = db.kvJson<Lease>('lease');
      if (current && current.owner !== this.owner) {
        this.held = false;
        throw new LeaseError('the keeper lease was taken by another process');
      }
      this.write(clock.now());
    });
  }

  releaseLease(): void {
    const { db } = this.ctx;
    if (!this.held) return;
    this.held = false;
    try {
      const current = db.kvJson<Lease>('lease');
      if (current?.owner === this.owner) db.kvDel('lease');
    } catch {
      // Shutting down; the lease will lapse on its own.
    }
  }

  /**
   * Records the creator fees waiting on pump.fun, in SOL, for the API
   * to show. The runtime calls this each time it has read them;
   * until a first read the API answers that it does not know.
   */
  recordUnclaimedFees(sol: number): void {
    const { db, clock, marks } = this.ctx;
    if (!Number.isFinite(sol) || sol < 0) return;
    const px = marks.get()[SOL_MARKET];
    const solUsd = typeof px === 'number' && px > 0 ? px : null;
    const fees: UnclaimedFees = { ts: clock.now(), sol, usd: solUsd !== null ? sol * solUsd : null };
    db.kvSetJson('unclaimed_fees', fees);
  }

  /**
   * The mean of the token's price as sampled here over the last day, one sample
   * every few minutes. Null until there is an hour of samples: before that the
   * spot price is used.
   */
  sampledAverage(now: number): number | null {
    const row = this.ctx.db.get<{ avg: number | null; n: number }>(
      'SELECT AVG(token_usd) AS avg, COUNT(*) AS n FROM fee_snapshots WHERE ts >= ? AND token_usd > 0',
      now - 24 * HOUR,
    );
    return row && row.n >= MIN_PRICE_SAMPLES && typeof row.avg === 'number' && row.avg > 0 ? row.avg : null;
  }

  /** Caches the token's market facts and its averaged price for the API, and samples them. */
  async snapshotToken(onFacts?: (facts: TokenFacts) => void): Promise<void> {
    const { db, tokenFeed, clock, marks, log } = this.ctx;
    const now = clock.now();
    let tokenUsd: number | null = null;
    let mcapUsd: number | null = null;
    let holders: number | null = null;

    if (tokenFeed) {
      try {
        const facts = await tokenFeed.facts();
        db.kvSetJson(KV.tokenFacts, { ...facts, fetchedAt: now });
        onFacts?.(facts);
        tokenUsd = facts.priceUsd;
        mcapUsd = facts.marketCapUsd;
        holders = facts.holders;
      } catch (e) {
        log.warn("the token's market data is unavailable", { error: errMsg(e) });
      }
      try {
        // A feed with no candles of its own (pump.fun has no public ones) is averaged from the samples kept here.
        const avg = (await tokenFeed.avgPrice24h()) ?? this.sampledAverage(now);
        if (avg !== null && avg > 0) db.kvSet(KV.avgPrice, avg);
        else db.kvDel(KV.avgPrice);
      } catch (e) {
        log.warn('24h average price unavailable', { error: errMsg(e) });
      }
    }

    const fees = db.kvJson<UnclaimedFees>('unclaimed_fees');
    const unclaimedSol = fees && typeof fees.sol === 'number' ? fees.sol : null;
    if (tokenUsd !== null || unclaimedSol !== null) {
      const px = marks.get()[SOL_MARKET];
      db.run(
        `INSERT OR REPLACE INTO fee_snapshots (ts, unclaimed_sol, sol_usd, token_usd, mcap_usd, holders)
         VALUES (?, ?, ?, ?, ?, ?)`,
        now,
        unclaimedSol,
        typeof px === 'number' && px > 0 ? px : null,
        tokenUsd,
        mcapUsd,
        holders,
      );
    }
  }
}
