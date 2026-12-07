import { existsSync } from 'node:fs';
import type { KeeperMode, ProtectionConfig } from '@app/shared';
import type { KeeperConfig } from '../config';
import type { Store } from '../db';
import type { Logger } from '../log';
import type { Clock, HolderSource, Settlement, Signer, TokenFeed, Venue } from '../ports';
import type { Markets } from './markets';
import type { MarksFeed } from './marks';

/** Everything a job needs. Built once by the runtime (or by a test). */
export interface Ctx {
  mode: KeeperMode;
  cfg: KeeperConfig;
  rules: ProtectionConfig;
  db: Store;
  clock: Clock;
  log: Logger;
  /** The perp venue (Orderly): accounts, positions, marks. */
  venue: Venue;
  /** The chain money moves on (Solana): broadcasting, outcomes, the payout wallet's USDC and SOL. */
  settlement: Settlement;
  /** Who holds the token. Null when no token is configured. */
  holders: HolderSource | null;
  signer: Signer;
  /** The token's market data for the site. Null when no token is configured. */
  tokenFeed: TokenFeed | null;
  /** The venue's markets and their margin rules. */
  markets: Markets;
  /** The venue's mark prices, kept fresh. */
  marks: MarksFeed;
  /** True while the kill file exists. Checked before every send. */
  isKilled(): boolean;
}

export const killFileCheck =
  (path: string): (() => boolean) =>
  () =>
    existsSync(path);
