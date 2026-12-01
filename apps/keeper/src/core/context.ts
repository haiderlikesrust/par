import { existsSync } from 'node:fs';
import type { KeeperMode, ProtectionConfig } from '@parry/shared';
import type { KeeperConfig } from '../config';
import type { Store } from '../db';
import type { Logger } from '../log';
import type { Chain, Clock, Exchange, Signer, TokenFeed } from '../ports';
import type { MidsFeed } from './mids';

/** Everything a job needs. Built once by the runtime (or by a test). */
export interface Ctx {
  mode: KeeperMode;
  cfg: KeeperConfig;
  rules: ProtectionConfig;
  db: Store;
  clock: Clock;
  log: Logger;
  exchange: Exchange;
  /** Null when no token is configured. */
  chain: Chain | null;
  tokenFeed: TokenFeed | null;
  signer: Signer;
  mids: MidsFeed;
  /** True while the kill file exists. Checked before every send. */
  isKilled(): boolean;
}

export const killFileCheck =
  (path: string): (() => boolean) =>
  () =>
    existsSync(path);
