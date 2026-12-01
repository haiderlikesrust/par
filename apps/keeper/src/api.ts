import { startApi } from './api/server';
import { ConfigError, loadConfig } from './config';
import { createLogger } from './log';
import { errMsg } from './util';

/**
 * Entry point for the public read API. It never loads the signing key and
 * never talks to Hyperliquid or Elysium: it serves what the keeper wrote.
 */
async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig(process.env, { role: 'api' });
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : errMsg(e));
    process.exit(1);
  }
  // Belt and braces: this process has no use for the key, so it does not keep it.
  delete process.env['PAYOUT_PRIVATE_KEY'];
  delete process.env['DEV_PRIVATE_KEY'];
  const log = createLogger(cfg.logLevel, 'api');
  const api = await startApi(cfg, log);

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void api.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGBREAK', shutdown);
}

main().catch((e: unknown) => {
  console.error(`api failed to start: ${errMsg(e)}`);
  process.exit(1);
});
