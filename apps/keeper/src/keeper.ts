import { writeFileSync } from 'node:fs';
import { ConfigError, loadConfig } from './config';
import { LeaseError } from './jobs/housekeeping';
import { awaitsLaunch, readLaunch, withLaunch } from './launch';
import { createLogger } from './log';
import { startKeeper, type KeeperHandle } from './runtime';
import { forOneStart, takeSecrets, type Secrets } from './secrets';
import { errMsg, sleep } from './util';

const STANDBY_RETRY_MS = 1_000;
const HEALTH_EVERY_MS = 5_000;

type State = 'standby' | 'active' | 'stopping';

/**
 * Keeps a small file fresh while this process is alive, so a container
 * health check can see it without the keeper opening a port. A standby
 * counts as healthy: that is what lets an update stop the old keeper.
 */
function startHealthFile(path: string | undefined, state: () => State): void {
  if (!path) return;
  const touch = (): void => {
    try {
      writeFileSync(path, `${state()} ${Date.now()}\n`);
    } catch {
      // A missed beat only makes the health check wait for the next one.
    }
  };
  touch();
  setInterval(touch, HEALTH_EVERY_MS).unref();
}

/**
 * Entry point for the keeper process. In live mode this is the only process
 * that holds the signing key; the public API runs separately (`src/api.ts`).
 */
async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig(process.env, { role: 'keeper' });
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : errMsg(e));
    process.exit(1);
  }
  const log = createLogger(cfg.logLevel, 'keeper');
  // A launch saved from the launch page stands in for TOKEN_ADDRESS and CURVE_ADDRESS when the settings leave them open.
  const saved = awaitsLaunch(cfg) ? readLaunch(cfg) : null;
  if (saved) {
    cfg = withLaunch(cfg, saved);
    if (cfg.tokenAddress === saved.token) log.info('token and curve taken from the launch saved from the launch page', { token: saved.token, curve: saved.curve });
  }
  // The keys leave the environment here, once. Each attempt at starting gets its own copy,
  // because the first attempt may only find that another keeper still holds the database.
  let secrets: Secrets | null = takeSecrets(process.env);

  let state: State = 'standby';
  let keeper: KeeperHandle | null = null;
  let closing = false;
  startHealthFile(process.env['KEEPER_HEALTH_FILE']?.trim() || undefined, () => state);

  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    state = 'stopping';
    log.info('shutting down', { signal });
    if (!keeper) process.exit(0);
    void keeper.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));

  // A keeper that starts before the token exists may be handed the launch while it runs. It then
  // stops and starts once more with the token filled in, which is why this is a loop.
  for (;;) {
    // Only one keeper may own a database. During an update the new one starts
    // while the old one is still running, so it waits here as a standby and
    // takes over the moment the old one lets go.
    let waitingSince: number | null = null;
    let started: KeeperHandle | null = null;
    while (!closing && !started) {
      // The keeper that still holds the database may take the launch while this one waits. Then the
      // file has it, and this one must not start without it.
      if (awaitsLaunch(cfg)) cfg = withLaunch(cfg, readLaunch(cfg));
      try {
        started = await startKeeper(cfg, log, forOneStart(secrets ?? {}));
      } catch (e) {
        if (!(e instanceof LeaseError)) throw e;
        if (waitingSince === null) {
          waitingSince = Date.now();
          log.info('standby: another keeper holds this database; waiting for it to hand over');
        }
        await sleep(STANDBY_RETRY_MS);
      }
    }
    keeper = started;
    // Started with its token, or stopping: nothing will ask for the keys again. A keeper still
    // waiting for the launch keeps them for the one more start that follows it.
    if (!started || !awaitsLaunch(cfg)) secrets = null;
    if (!started) return;
    // The switches that are meant for one start have done their work. The start that follows a launch
    // must not lift a pause or settle a transfer a second time, with nobody looking.
    cfg = { ...cfg, resumeOnStart: false, resolveSend: null, collector: { ...cfg.collector, retryBatch: null, closeBatch: null } };

    state = 'active';
    if (waitingSince !== null) log.info('active: took over from the previous keeper', { waitedMs: Date.now() - waitingSince });
    const next = await Promise.race([started.stopped.then(() => null), started.launched]);
    if (next === null) {
      // Stopped on its own (it lost the database), or was told to stop.
      if (!closing) process.exit(1);
      return;
    }
    if (closing) return;
    log.info('the token has launched: starting again with it', { token: next.token, curve: next.curve });
    state = 'standby';
    await started.stop();
    keeper = null;
    if (closing) return;
    cfg = withLaunch(cfg, next);
  }
}

main().catch((e: unknown) => {
  console.error(`keeper failed to start: ${errMsg(e)}`);
  process.exit(1);
});
