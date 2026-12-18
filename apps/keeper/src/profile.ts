import { isProfileDetails, profileMessage, usernameKey, type ProfileDetails } from '@app/shared';
import type { KeeperConfig } from './config';
import type { Store } from './db';
import { signedBy } from './coin';
import type { Logger } from './log';
import type { Clock } from './ports';
import { isAddress } from './util';

/*
 * Profiles: a name a wallet picks for itself.
 *
 * It goes the way the coin's description does. The site sends the details
 * with one signature, the API only leaves them in the database, and the keeper
 * keeps them here, and only if the signature is that wallet's own over a
 * message naming this network, the wallet, the time and every field.
 *
 * The time in the message is the order: a save is taken only when it is newer
 * than the one kept, so an old signature cannot bring an old profile back. A
 * name belongs to the first wallet that saved it, compared without regard to
 * capitals. Nothing here touches money or the chain.
 */

/** The keys of `meta_kv` this uses. */
export const PROFILE_KV = {
  /** One row per wallet with a save waiting: a second save of the same wallet replaces the first. */
  tryPrefix: 'profiletry:',
  /** The last save of a wallet the keeper did not take, with the reason. Followed by the wallet. */
  refusedPrefix: 'profile_refused:',
  /** 'yes' while a keeper that keeps profiles is running. */
  listening: 'profile_listening',
} as const;

/** More saves than this waiting means somebody is flooding: the API takes no more until the keeper has read them. */
export const MAX_PROFILE_WAITING = 200;
/** A save must be signed within this long of the keeper's own clock, either way. */
export const PROFILE_MAX_AGE_MS = 10 * 60_000;
const PER_TICK = 50;

export interface ProfileRow {
  address: string;
  username: string;
  name_key: string;
  bio: string;
  x: string;
  signed_at: number;
  created_ts: number;
  updated_ts: number;
}

export interface ProfileWatcherOptions {
  cfg: KeeperConfig;
  db: Store;
  clock: Clock;
  log: Logger;
}

/** Reads the saves the API left and keeps those the wallet itself signed. */
export class ProfileWatcher {
  private readonly o: ProfileWatcherOptions;

  constructor(opts: ProfileWatcherOptions) {
    this.o = opts;
  }

  /** Says in the database that this keeper keeps profiles, for the API to pass on. */
  announce(): void {
    this.o.db.kvSet(PROFILE_KV.listening, 'yes');
  }

  private refuse(address: string, reason: string): void {
    this.o.db.kvSetJson(`${PROFILE_KV.refusedPrefix}${address}`, { reason, at: this.o.clock.now() });
  }

  /** One look. Returns how many profiles were saved on it. */
  tick(): number {
    const { cfg, db, clock, log } = this.o;
    const rows = db.all<{ key: string; value: string }>('SELECT key, value FROM meta_kv WHERE key LIKE ? ORDER BY key LIMIT ?', `${PROFILE_KV.tryPrefix}%`, PER_TICK);
    let kept = 0;
    for (const row of rows) {
      db.kvDel(row.key);
      const address = row.key.slice(PROFILE_KV.tryPrefix.length);
      let sent: { details?: unknown; at?: unknown; signature?: unknown } = {};
      try {
        sent = (JSON.parse(row.value) ?? {}) as typeof sent;
      } catch {
        // Not a save at all: dropped like any other that proves nothing.
      }
      const { details, at } = sent;
      if (!isAddress(address) || !isProfileDetails(details) || typeof at !== 'number' || !Number.isSafeInteger(at)) continue;
      // A save the wallet did not sign says nothing about the wallet, so nothing is noted against it either.
      if (!signedBy(address, profileMessage(cfg.network, address, details, at), sent.signature)) continue;
      if (Math.abs(clock.now() - at) > PROFILE_MAX_AGE_MS) {
        this.refuse(address, 'The save was signed too long ago, or this computer’s clock is wrong. Press save again.');
        continue;
      }
      const outcome = this.keep(address, details, at);
      if (outcome === 'kept') {
        kept++;
        db.kvDel(`${PROFILE_KV.refusedPrefix}${address}`);
        log.info('a profile was saved, signed by its wallet', { address, name: details.username });
      } else if (outcome === 'taken') {
        this.refuse(address, 'That name is taken.');
      }
    }
    return kept;
  }

  /** Writes one proven save. `old`: the same save again or an earlier one, so what is kept stays. */
  private keep(address: string, d: ProfileDetails, at: number): 'kept' | 'taken' | 'old' {
    const { db, clock } = this.o;
    const key = usernameKey(d.username);
    return db.tx(() => {
      const mine = db.get<ProfileRow>('SELECT * FROM profiles WHERE address = ?', address);
      if (mine && at <= mine.signed_at) return 'old';
      const holder = db.get<{ address: string }>('SELECT address FROM profiles WHERE name_key = ?', key);
      if (holder && holder.address !== address) return 'taken';
      const now = clock.now();
      if (mine) {
        db.run('UPDATE profiles SET username = ?, name_key = ?, bio = ?, x = ?, signed_at = ?, updated_ts = ? WHERE address = ?', d.username, key, d.bio, d.x, at, now, address);
      } else {
        db.run('INSERT INTO profiles (address, username, name_key, bio, x, signed_at, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', address, d.username, key, d.bio, d.x, at, now, now);
      }
      return 'kept';
    });
  }
}
