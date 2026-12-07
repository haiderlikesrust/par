import { startApi } from './api/server';
import { ConfigError, loadConfig } from './config';
import { awaitsLaunch, readLaunch, withLaunch } from './launch';
import { createLogger } from './log';
import { startKeeper } from './runtime';
import { errMsg } from './util';

/**
 * Local development: keeper and API in one process.
 *
 * Refuses live mode. In live the keeper holds the signing key and the API
 * faces the internet, so they must be separate processes.
 */
async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig(process.env, { role: 'api' });
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : errMsg(e));
    process.exit(1);
  }
  if (cfg.mode === 'live') {
    console.error(
      'dev runs the keeper and the API in one process and refuses live mode.\n' +
        'Run them separately: `pnpm --filter @app/keeper keeper` and `pnpm --filter @app/keeper api`.',
    );
    process.exit(1);
  }
  const log = createLogger(cfg.logLevel, 'keeper');
  // A launch saved from the launch page stands in for the token settings. One handed over while this
  // runs is saved and logged; restart to watch its holders.
  if (awaitsLaunch(cfg)) cfg = withLaunch(cfg, readLaunch(cfg));
  // The API first: it answers 503 until the database exists, and a first
  // catch-up of the holder index can keep the keeper busy for minutes.
  const api = await startApi(cfg, log.child('api'));
  let keeper;
  try {
    keeper = await startKeeper(cfg, log);
  } catch (e) {
    await api.stop();
    throw e;
  }

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    log.info('shutting down', { signal });
    void Promise.allSettled([api.stop(), keeper.stop()]).finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  void keeper.stopped.then(() => {
    if (!closing) shutdown('keeper stopped');
  });
}

main().catch((e: unknown) => {
  console.error(`dev failed to start: ${errMsg(e)}`);
  process.exit(1);
});
