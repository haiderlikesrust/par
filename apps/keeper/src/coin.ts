import { coinMessage, isCoinDetails, type CoinDetails } from '@app/shared';
import type { KeeperConfig } from './config';
import type { Store } from './db';
import { announceSigner, signedBy } from './launch';
import type { Logger } from './log';
import type { Clock } from './ports';

/*
 * The coin's description and links, typed on the launch page.
 *
 * The token points at `/token.json` on the site for good, and the site answers
 * there with what is kept here. It goes the way a launch does: the page sends
 * the details with one signature, the API only leaves them in the database,
 * and the keeper keeps them only if the signature is the collector wallet's
 * over a message that names this network, the time and every field.
 *
 * The time in the message is the order: a save is taken only when it is newer
 * than the one kept, so an old signature cannot bring an old description back.
 * Nothing here touches money or the chain.
 */

/** The keys of `meta_kv` this uses. */
export const COIN_KV = {
  /** One row per save the API left. */
  tryPrefix: 'cointry:',
  /** What is kept: `{ details, at }`, `at` being the time in the signed message. */
  saved: 'coin_details',
  /** The last save the keeper did not take, with the reason. */
  refused: 'coin_refused',
  /** 'yes' while the keeper would take a save; otherwise one sentence saying why not. */
  listening: 'coin_listening',
} as const;

/** More saves than this waiting means somebody is flooding: the API takes no more until the keeper has read them. */
export const MAX_COIN_WAITING = 20;
/** A save must be signed within this long of the keeper's own clock, either way. */
export const COIN_MAX_AGE_MS = 10 * 60_000;
const PER_TICK = 10;

export interface SavedCoin {
  details: CoinDetails;
  at: number;
}

/** What is kept, or null. A row that is not details is treated as no row. */
export function readCoin(db: Pick<Store, 'kvJson'>): SavedCoin | null {
  const v = db.kvJson<Partial<SavedCoin>>(COIN_KV.saved);
  if (!v || typeof v.at !== 'number' || !Number.isFinite(v.at) || !isCoinDetails(v.details)) return null;
  return { details: v.details, at: v.at };
}

export interface CoinWatcherOptions {
  cfg: KeeperConfig;
  db: Store;
  clock: Clock;
  log: Logger;
}

/** Reads the saves the API left and keeps the newest one the collector wallet signed. */
export class CoinWatcher {
  private readonly o: CoinWatcherOptions;

  constructor(opts: CoinWatcherOptions) {
    this.o = opts;
  }

  /** Why this keeper would not take a save, in one sentence. Null when it would. */
  static notListening(cfg: KeeperConfig): string | null {
    if (cfg.mode === 'demo') return 'The keeper is running the demo. Set KEEPER_MODE to dry-run or live first.';
    if (!cfg.collector.collectorAddress) return 'COLLECTOR_ADDRESS is not set in the keeper, so it cannot tell whose description to trust.';
    return null;
  }

  /** Says in the database whether this keeper is listening, for the API to pass on. */
  announce(): void {
    this.o.db.kvSet(COIN_KV.listening, CoinWatcher.notListening(this.o.cfg) ?? 'yes');
    announceSigner(this.o.db, this.o.cfg);
  }

  private refuse(reason: string): void {
    const { db, clock, log } = this.o;
    db.kvSetJson(COIN_KV.refused, { reason, at: clock.now() });
    log.warn('a description sent from the launch page was not kept', { reason });
  }

  /** One look. Returns what was kept on this look, or null. */
  tick(): SavedCoin | null {
    const { cfg, db, clock, log } = this.o;
    const collector = cfg.collector.collectorAddress;
    if (CoinWatcher.notListening(cfg) !== null || !collector) return null;
    const rows = db.all<{ key: string; value: string }>('SELECT key, value FROM meta_kv WHERE key LIKE ? ORDER BY key LIMIT ?', `${COIN_KV.tryPrefix}%`, PER_TICK);
    let kept: SavedCoin | null = null;
    for (const row of rows) {
      db.kvDel(row.key);
      let sent: { details?: unknown; at?: unknown; signature?: unknown } = {};
      try {
        sent = (JSON.parse(row.value) ?? {}) as typeof sent;
      } catch {
        // Not a save at all: dropped like any other that proves nothing.
      }
      const { details, at } = sent;
      if (!isCoinDetails(details) || typeof at !== 'number' || !Number.isSafeInteger(at)) continue;
      if (!signedBy(collector, coinMessage(cfg.network, details, at), sent.signature)) {
        this.refuse('The save was not signed by the collector wallet.');
        continue;
      }
      if (Math.abs(clock.now() - at) > COIN_MAX_AGE_MS) {
        this.refuse('The save was signed too long ago, or this computer’s clock is wrong. Press save again.');
        continue;
      }
      const current = kept ?? readCoin(db);
      // The same save twice, or an older one sent again: what is kept stays.
      if (current && at <= current.at) continue;
      kept = { details, at };
      db.kvSetJson(COIN_KV.saved, kept);
      db.kvDel(COIN_KV.refused);
      log.info('the coin’s description and links were saved from the launch page, signed by the collector wallet', { website: details.website || 'the site', x: details.x || 'none', telegram: details.telegram || 'none' });
    }
    return kept;
  }
}
