import { createPublicKey, verify } from 'node:crypto';
import { coinMessage, isCoinDetails, type CoinDetails } from '@app/shared';
import type { KeeperConfig } from './config';
import type { Store } from './db';
import type { Logger } from './log';
import type { Clock } from './ports';
import { addressBytes } from './util';

/*
 * The coin's description and links, as the site serves them at `/token.json`.
 *
 * They are sent with one signature, the API only leaves them in the database,
 * and the keeper keeps them only if the signature is the collector wallet's
 * over a message that names this network, the time and every field.
 *
 * The time in the message is the order: a save is taken only when it is newer
 * than the one kept, so an old signature cannot bring an old description back.
 * Nothing here touches money or the chain.
 */

/**
 * The collector wallet this keeper trusts, a public address, under this key of
 * `meta_kv`. The API reads it to turn away, at the door, anything that wallet
 * did not sign. The keeper still checks every save itself.
 */
export const SIGNER_KV = 'launch_signer';

/** Tells the API whose signature to look for, or that there is nobody's. */
export function announceSigner(db: Pick<Store, 'kvSet' | 'kvDel'>, cfg: KeeperConfig): void {
  const collector = cfg.mode === 'demo' ? null : cfg.collector.collectorAddress;
  if (collector) db.kvSet(SIGNER_KV, collector);
  else db.kvDel(SIGNER_KV);
}

/** The first bytes of an Ed25519 public key in the form Node reads; the key's 32 bytes follow. */
const ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** True when `signatureB64` is `wallet`'s signature of exactly `message`. Anything malformed is simply false. */
export function signedBy(wallet: string, message: string, signatureB64: unknown): boolean {
  const key = addressBytes(wallet);
  if (!key || typeof signatureB64 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signatureB64)) return false;
  try {
    const signature = Buffer.from(signatureB64, 'base64');
    if (signature.length !== 64) return false;
    const publicKey = createPublicKey({ key: Buffer.concat([ED25519_PREFIX, Buffer.from(key)]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(message, 'utf8'), publicKey, signature);
  } catch {
    return false;
  }
}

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
    log.warn('a description sent to the keeper was not kept', { reason });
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
      log.info('the coin’s description and links were saved, signed by the collector wallet', { website: details.website || 'the site', x: details.x || 'none', telegram: details.telegram || 'none' });
    }
    return kept;
  }
}
