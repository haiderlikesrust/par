import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Ctx } from '../core/context';
import { KV } from '../core/coverage';
import type { TokenCard } from '../ports';
import { errMsg, norm, tokensToNumber } from '../util';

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

export interface UnclaimedFees {
  ts: number;
  wei: string;
  hype: number;
  usd: number | null;
}

/**
 * The single-instance lease, the heartbeat the API reports, and the
 * periodic snapshot of the token card and unclaimed creator fees. None of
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
    const { db, exchange } = this.ctx;
    const lease: Lease = { owner: this.owner, pid: process.pid, host: hostname(), heartbeat: now };
    db.kvSetJson('lease', lease);
    db.kvSet('keeper_heartbeat', now);
    db.kvSet('weight_per_min', exchange.weightPerMin());
    const skew = exchange.serverTimeSkewMs();
    if (skew !== null) db.kvSet('clock_skew_ms', Math.round(skew));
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

  /** Caches the token card, the averaged price, protocol addresses and unclaimed fees for the API. */
  async snapshotToken(onCard?: (card: TokenCard) => void): Promise<void> {
    const { db, chain, tokenFeed, clock, mids, log, cfg } = this.ctx;
    const now = clock.now();
    let tokenUsd: number | null = null;
    let mcapUsd: number | null = null;
    let holders: number | null = null;

    if (tokenFeed) {
      try {
        const card = await tokenFeed.card();
        db.kvSetJson(KV.tokenCard, { ...card, fetchedAt: now });
        onCard?.(card);
        tokenUsd = card.priceUsd;
        mcapUsd = card.marketCapUsd;
        holders = card.holders;
        const dynamic = new Set<string>();
        if (card.hook) dynamic.add(norm(card.hook));
        if (card.recipient) dynamic.add(norm(card.recipient));
        try {
          for (const a of await tokenFeed.protocolAddresses()) dynamic.add(norm(a));
        } catch (e) {
          log.warn('could not read launchpad contract list', { error: errMsg(e) });
        }
        // Never let a third-party list exclude a wallet the owner put on the watchlist.
        for (const a of cfg.watchlist) dynamic.delete(a);
        db.kvSetJson(KV.excludeDynamic, [...dynamic]);
      } catch (e) {
        log.warn('token card unavailable', { error: errMsg(e) });
      }
      try {
        const avg = await tokenFeed.avgPrice24h();
        if (avg !== null && avg > 0) db.kvSet(KV.avgPrice, avg);
        else db.kvDel(KV.avgPrice);
      } catch (e) {
        log.warn('24h average price unavailable', { error: errMsg(e) });
      }
    }

    let claimableWei: string | null = null;
    const hypeMid = mids.get()['HYPE'];
    const hypeUsd = typeof hypeMid === 'number' && hypeMid > 0 ? hypeMid : null;
    if (chain) {
      try {
        const wei = await chain.creatorClaimable();
        if (wei !== null) {
          claimableWei = wei.toString();
          const hype = tokensToNumber(wei);
          const fees: UnclaimedFees = { ts: now, wei: claimableWei, hype, usd: hypeUsd !== null ? hype * hypeUsd : null };
          db.kvSetJson('unclaimed_fees', fees);
        }
      } catch (e) {
        log.warn('unclaimed creator fees unavailable', { error: errMsg(e) });
      }
    }

    if (tokenUsd !== null || claimableWei !== null) {
      db.run(
        `INSERT OR REPLACE INTO fee_snapshots (ts, claimable_wei, hype_usd, token_usd, mcap_usd, holders)
         VALUES (?, ?, ?, ?, ?, ?)`,
        now,
        claimableWei,
        hypeUsd,
        tokenUsd,
        mcapUsd,
        holders,
      );
    }
  }
}
