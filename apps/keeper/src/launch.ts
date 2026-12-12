import { createPublicKey, verify } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { launchMessage } from '@app/shared';
import { buyLinkFor, type KeeperConfig } from './config';
import type { Store } from './db';
import type { Logger } from './log';
import type { Clock } from './ports';
import { addressBytes, errMsg, isAddress } from './util';

/*
 * Taking the token from the launch page, so nobody has to type it into the
 * settings.
 *
 * After the launch the page sends the token, its curve and one signature. The
 * API keeps its rule of reaching nothing outside: it only leaves the request
 * in the database. The keeper, while it has no token, reads such requests and
 * takes one only if
 *
 *  1. the signature is the collector wallet's (COLLECTOR_ADDRESS), over a
 *     message that names this network, this token and this curve, and
 *  2. the chain agrees: the curve is a Meteora bonding curve for that token,
 *     paired with SOL, whose settings pay their fees to the collector wallet.
 *
 * Neither alone is enough. Anybody can make a curve that names our wallet,
 * and a signature alone says nothing about what is on the chain.
 *
 * What is taken is written to a small file beside the database, so it
 * survives a restart and a change of mode. The settings still win: with
 * TOKEN_ADDRESS set, nothing here is read. Deleting the file forgets it.
 */

/** A launch the keeper has checked and taken. Public addresses only. */
export interface LaunchRecord {
  network: 'mainnet' | 'testnet';
  token: string;
  curve: string;
  savedAt: number;
}

/** The keys of `meta_kv` this uses. */
export const LAUNCH_KV = {
  /** One row per request the API left, the curve's address after the prefix. */
  tryPrefix: 'launchtry:',
  /** The last request the keeper did not take, with the reason. */
  refused: 'launch_refused',
  /** 'yes' while the keeper would take a launch; otherwise one sentence saying why not. */
  listening: 'launch_listening',
  /**
   * The collector wallet this keeper trusts: a public address. The API reads it to turn away, at the
   * door, anything that wallet did not sign. The keeper still checks every request itself.
   */
  signer: 'launch_signer',
} as const;

/** Tells the API whose signature to look for, or that there is nobody's. */
export function announceSigner(db: Pick<Store, 'kvSet' | 'kvDel'>, cfg: KeeperConfig): void {
  const collector = cfg.mode === 'demo' ? null : cfg.collector.collectorAddress;
  if (collector) db.kvSet(LAUNCH_KV.signer, collector);
  else db.kvDel(LAUNCH_KV.signer);
}

/** More requests than this waiting means somebody is flooding: the API takes no more until the keeper has read them. */
export const MAX_WAITING = 20;
const PER_TICK = 5;
/** How many waiting requests one look reads. Far more than the API lets wait, so none is left unread behind others. */
const READ_PER_TICK = 200;
/** How long a request that cannot be checked yet is kept. A curve is on the chain for good well within this. */
const TRY_TTL_MS = 120_000;

/** Where the taken launch is kept. Null for a database that is only in memory. */
export function launchFileOf(cfg: Pick<KeeperConfig, 'dbPath' | 'network'>): string | null {
  return cfg.dbPath === ':memory:' ? null : join(dirname(cfg.dbPath), `launch-${cfg.network}.json`);
}

/** The launch saved for this network, or null. A file that is not one is treated as no file. */
export function readLaunch(cfg: Pick<KeeperConfig, 'dbPath' | 'network'>): LaunchRecord | null {
  const file = launchFileOf(cfg);
  if (!file || !existsSync(file)) return null;
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as Partial<LaunchRecord> | null;
    if (!r || r.network !== cfg.network || !isAddress(r.token) || !isAddress(r.curve) || r.token === r.curve) return null;
    return { network: r.network, token: r.token, curve: r.curve, savedAt: typeof r.savedAt === 'number' ? r.savedAt : 0 };
  } catch {
    return null;
  }
}

/** Writes the launch beside the database: to a second file first, then moved over, so a reader never sees half of it. */
export function writeLaunch(cfg: Pick<KeeperConfig, 'dbPath' | 'network'>, record: LaunchRecord): void {
  const file = launchFileOf(cfg);
  if (!file) return;
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, file);
}

/** True when the settings leave the token open, so a saved launch counts. Never in the demo. */
export const awaitsLaunch = (cfg: KeeperConfig): boolean => cfg.mode !== 'demo' && cfg.tokenAddress === null;

/**
 * The config with a saved launch filled in. The settings win: a config that
 * already names a token comes back as it is.
 */
export function withLaunch(cfg: KeeperConfig, record: LaunchRecord | null): KeeperConfig {
  if (!record || !awaitsLaunch(cfg) || record.network !== cfg.network) return cfg;
  // A wallet of ours can never be the token or its curve. Checked here as the settings check it.
  for (const wallet of [cfg.payoutAddress, cfg.collector.collectorAddress]) {
    if (wallet && (wallet === record.token || wallet === record.curve)) return cfg;
  }
  return {
    ...cfg,
    tokenAddress: record.token,
    // The token and its curve were checked on the chain as a pair, so they are taken as a pair.
    curveAddress: record.curve,
    buyUrl: cfg.buyUrl ?? buyLinkFor(record.token),
    excludeAddresses: [...new Set([...cfg.excludeAddresses, record.token, record.curve])],
  };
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

export interface LaunchWatcherOptions {
  cfg: KeeperConfig;
  db: Store;
  clock: Clock;
  log: Logger;
  /**
   * Asks the chain whether `curve` is a curve for `token` whose fees the
   * collector wallet may claim. Null when it is; one sentence when it is not.
   * Throws when the chain could not be asked.
   */
  check: (token: string, curve: string) => Promise<string | null>;
}

/** Reads the requests the API left and takes the first one that is proven. */
export class LaunchWatcher {
  private readonly o: LaunchWatcherOptions;

  constructor(opts: LaunchWatcherOptions) {
    this.o = opts;
  }

  /** Why this keeper would not take a launch, in one sentence. Null when it would. */
  static notListening(cfg: KeeperConfig): string | null {
    if (cfg.mode === 'demo') return 'The keeper is running the demo. Set KEEPER_MODE to dry-run or live first.';
    if (cfg.tokenAddress) return 'The keeper already has its token.';
    if (!cfg.collector.collectorAddress) return 'COLLECTOR_ADDRESS is not set in the keeper, so it cannot tell whose launch to trust.';
    if (launchFileOf(cfg) === null) return 'The keeper has nowhere to save a launch.';
    return null;
  }

  /** Says in the database whether this keeper is listening, for the API to pass on. */
  announce(): void {
    this.o.db.kvSet(LAUNCH_KV.listening, LaunchWatcher.notListening(this.o.cfg) ?? 'yes');
    announceSigner(this.o.db, this.o.cfg);
  }

  private refuse(curve: string, reason: string): void {
    const { db, clock, log } = this.o;
    db.kvSetJson(LAUNCH_KV.refused, { curve, reason, at: clock.now() });
    log.warn('a launch sent from the page was not taken', { curve, reason });
  }

  /** One look. Returns the launch when one was taken on this look. */
  async tick(): Promise<LaunchRecord | null> {
    const { cfg, db, clock, log, check } = this.o;
    const collector = cfg.collector.collectorAddress;
    if (LaunchWatcher.notListening(cfg) !== null || !collector) return null;
    // The file is the truth. If the keeper before this one took the launch while this one was still
    // waiting to start, this one was started without the token: it takes it from the file now.
    const already = readLaunch(cfg);
    if (already && withLaunch(cfg, already) !== cfg) {
      db.run('DELETE FROM meta_kv WHERE key LIKE ?', `${LAUNCH_KV.tryPrefix}%`);
      db.kvSet(LAUNCH_KV.listening, 'The keeper already has its token.');
      log.info('a launch was already saved beside the database: taking it', { token: already.token, curve: already.curve });
      return already;
    }
    // Every waiting request is read, and the signature is looked at first: it costs nothing. So requests
    // nobody signed are gone at once and cannot stand in front of the real one. Only signed ones reach the chain.
    const rows = db.all<{ key: string; value: string }>('SELECT key, value FROM meta_kv WHERE key LIKE ? ORDER BY key LIMIT ?', `${LAUNCH_KV.tryPrefix}%`, READ_PER_TICK);
    let asked = 0;
    for (const row of rows) {
      const curve = row.key.slice(LAUNCH_KV.tryPrefix.length);
      let sent: { token?: unknown; signature?: unknown; at?: unknown } = {};
      try {
        sent = (JSON.parse(row.value) ?? {}) as typeof sent;
      } catch {
        // Not a request at all: dropped below like any other that proves nothing.
      }
      const token = sent.token;
      if (!isAddress(curve) || !isAddress(token) || token === curve) {
        db.kvDel(row.key);
        continue;
      }
      if (!signedBy(collector, launchMessage(cfg.network, token, curve), sent.signature)) {
        db.kvDel(row.key);
        this.refuse(curve, 'The request was not signed by the collector wallet.');
        continue;
      }
      if (asked >= PER_TICK) continue;
      asked++;
      let problem: string | null;
      try {
        problem = await check(token, curve);
      } catch (e) {
        // The chain could not be asked, or does not show the curve yet. The request stays for the next look, but not for ever.
        const age = clock.now() - (typeof sent.at === 'number' ? sent.at : 0);
        if (age > TRY_TTL_MS) {
          db.kvDel(row.key);
          this.refuse(curve, `The curve could not be checked on the chain: ${errMsg(e)}`);
        } else {
          log.info('a launch sent from the page cannot be checked yet; asking again', { curve, why: errMsg(e) });
        }
        continue;
      }
      db.kvDel(row.key);
      if (problem) {
        this.refuse(curve, problem);
        continue;
      }
      const record: LaunchRecord = { network: cfg.network, token, curve, savedAt: clock.now() };
      try {
        writeLaunch(cfg, record);
      } catch (e) {
        // A full disk or a volume that cannot be written. Said on the page, so it is not left waiting for nothing.
        this.refuse(curve, `The keeper could not save the launch: ${errMsg(e)}`);
        continue;
      }
      db.run('DELETE FROM meta_kv WHERE key LIKE ?', `${LAUNCH_KV.tryPrefix}%`);
      db.kvDel(LAUNCH_KV.refused);
      db.kvSet(LAUNCH_KV.listening, 'The keeper already has its token.');
      log.info('launch taken from the page: signed by the collector wallet and confirmed on the chain', { token, curve, file: launchFileOf(cfg) });
      return record;
    }
    return null;
  }
}
