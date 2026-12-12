import type { AlertsResponse } from '@app/shared';
import type { Hono } from 'hono';
import type { KeeperConfig } from '../config';
import type { Store } from '../db';
import type { Logger } from '../log';
import type { Clock } from '../ports';
import { errMsg } from '../util';
import { AlertService } from './service';
import { AlertStore, alertsPath } from './store';
import { TOKEN_SHAPE, Telegram, type Fetch } from './telegram';

/**
 * Alerts on Telegram, for the API process. Off unless TELEGRAM_BOT_TOKEN is
 * set there. The token is a secret, though one that can move no money: it is
 * taken out of the environment here, handed to the one object that calls
 * Telegram, and never stored in the config, logged or returned.
 */

export const TELEGRAM_TOKEN_ENV = 'TELEGRAM_BOT_TOKEN';

export interface AlertsHandle {
  /** The bot's username for the site to link to. Null while alerts are off, or Telegram has not confirmed the bot yet. */
  bot(): string | null;
  stop(): Promise<void>;
}

const OFF: AlertsHandle = { bot: () => null, stop: () => Promise.resolve() };

/** Reads the bot's token and removes it from the environment, like the keeper does with its keys. */
export function takeTelegramToken(env: NodeJS.ProcessEnv): string | null {
  const token = env[TELEGRAM_TOKEN_ENV]?.trim() || null;
  delete env[TELEGRAM_TOKEN_ENV];
  return token;
}

export interface StartAlerts {
  cfg: KeeperConfig;
  log: Logger;
  /** The keeper's database, read-only: the API's own handle. */
  db: () => Store | null;
  env: NodeJS.ProcessEnv;
  fetch?: Fetch;
}

/**
 * Starts the bot when there is a token for it. Whatever goes wrong here
 * (no token, a malformed one, a disk that cannot be written) the answer is the
 * same: the API runs as before, without alerts.
 */
export function startAlerts(opts: StartAlerts): AlertsHandle {
  const { cfg, log } = opts;
  const token = takeTelegramToken(opts.env);
  if (!token) return OFF;
  if (cfg.mode === 'demo') {
    // The demo's wallets and rescues are made up. A message about them on a real phone would be a lie.
    log.info(`${TELEGRAM_TOKEN_ENV} is set, but the demo sends no alerts`);
    return OFF;
  }
  if (!TOKEN_SHAPE.test(token)) {
    log.warn(`${TELEGRAM_TOKEN_ENV} does not look like a bot token (the bot's number, a colon, then the secret). Alerts are off.`);
    return OFF;
  }
  let store: AlertStore;
  try {
    store = new AlertStore(alertsPath(cfg));
  } catch (e) {
    log.error('the alerts database could not be opened; alerts are off', { error: errMsg(e) });
    return OFF;
  }
  const service = new AlertService({ cfg, log, db: opts.db, telegram: new Telegram(token, opts.fetch), store });
  service.start();
  return { bot: () => service.bot(), stop: () => service.stop() };
}

/** `GET /v1/alerts`: whether the site can offer Telegram alerts, and the bot to link to. */
export function alertRoutes(app: Hono, deps: { cfg: Pick<KeeperConfig, 'mode'>; bot: () => string | null; clock?: Clock }): void {
  const clock = deps.clock ?? { now: () => Date.now() };
  app.get('/v1/alerts', (c) => {
    const bot = deps.cfg.mode === 'demo' ? null : deps.bot();
    const body: AlertsResponse = { mode: deps.cfg.mode, asOf: clock.now(), telegram: bot ? { bot } : null };
    return c.json(body, 200, { 'Cache-Control': 'no-store' });
  });
}
