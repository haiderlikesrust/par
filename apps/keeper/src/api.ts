import { startApi } from './api/server';
import { ConfigError, loadConfig } from './config';
import { createLogger } from './log';
import { SECRET_NAMES } from './secrets';
import { errMsg } from './util';

/**
 * Entry point for the public read API. It never loads the signing key and
 * never talks to the venue or to Solana: it serves what the keeper wrote, and
 * leaves the keeper two kinds of note (a hint, a launch request).
 */
async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig(process.env, { role: 'api' });
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : errMsg(e));
    process.exit(1);
  }
  // Belt and braces: this process has no use for any key, so it does not keep one.
  for (const name of SECRET_NAMES) delete process.env[name];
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
