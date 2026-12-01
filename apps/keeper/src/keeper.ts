import { ConfigError, loadConfig } from './config';
import { createLogger } from './log';
import { startKeeper } from './runtime';
import { errMsg } from './util';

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
  const keeper = await startKeeper(cfg, log);

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    log.info('shutting down', { signal });
    void keeper.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  void keeper.stopped.then(() => {
    if (!closing) process.exit(1);
  });
}

main().catch((e: unknown) => {
  console.error(`keeper failed to start: ${errMsg(e)}`);
  process.exit(1);
});
