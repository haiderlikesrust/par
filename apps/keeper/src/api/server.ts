import { serve } from '@hono/node-server';
import { alertRoutes, startAlerts } from '../alerts';
import type { KeeperConfig } from '../config';
import { HintWriter, NoteWriter, openReadOnly, type Store } from '../db';
import type { Logger } from '../log';
import { errMsg } from '../util';
import { createApp } from './app';

export interface ApiHandle {
  port: number;
  stop(): Promise<void>;
}

const RETRY_OPEN_MS = 2_000;

/**
 * Starts the read API on its own database handles: one read-only handle for
 * every query, and single-statement writers for the notes it leaves the
 * keeper (hints, the coin's details, profiles). It works before the
 * keeper has created the database (answering 503) and picks the file up as
 * soon as it exists.
 */
export function startApi(cfg: KeeperConfig, log: Logger, env: NodeJS.ProcessEnv = process.env): Promise<ApiHandle> {
  let store: Store | null = null;
  let hints: HintWriter | null = null;
  let lastTry = 0;

  const db = (): Store | null => {
    if (store) return store;
    const now = Date.now();
    if (now - lastTry < RETRY_OPEN_MS) return null;
    lastTry = now;
    try {
      store = openReadOnly(cfg.dbPath, cfg.mode);
      if (store) log.info('database opened read-only', { path: cfg.dbPath });
    } catch (e) {
      log.error('cannot open the database', { error: errMsg(e) });
      store = null;
    }
    return store;
  };

  const hint = (address: string, ts: number): void => {
    if (!hints) hints = new HintWriter(cfg.dbPath);
    hints.write(address, ts);
  };

  let coinNotes: NoteWriter | null = null;
  const coinTry = (id: string, value: string): void => {
    if (!coinNotes) coinNotes = new NoteWriter(cfg.dbPath, 'cointry:');
    coinNotes.write(id, value);
  };

  let profileNotes: NoteWriter | null = null;
  const profileTry = (address: string, value: string): void => {
    if (!profileNotes) profileNotes = new NoteWriter(cfg.dbPath, 'profiletry:');
    profileNotes.write(address, value);
  };

  const app = createApp({ cfg, db, hint, coinTry, profileTry });
  // Alerts on Telegram, when a bot token is set for this process. They read through the same read-only
  // handle and write only to a database of their own; with no token this is two inert lines.
  const alerts = startAlerts({ cfg, log: log.child('alerts'), db, env });
  alertRoutes(app, { cfg, bot: alerts.bot });
  db();

  return new Promise<ApiHandle>((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port: cfg.apiPort }, (info) => {
      log.info('API listening', { url: `http://localhost:${info.port}`, mode: cfg.mode, cors: cfg.corsOrigins.join(',') });
      resolve({
        port: info.port,
        stop: () =>
          new Promise<void>((done) => {
            // The bot first: it reads through `store`, which is closed below.
            const quiet = alerts.stop().catch(() => undefined);
            server.close(() => {
              void quiet.then(() => {
                store?.close();
                hints?.close();
                coinNotes?.close();
                profileNotes?.close();
                done();
              });
            });
            // Keep-alive connections would otherwise hold the port open.
            (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
          }),
      });
    });
    server.on('error', (e: Error) => {
      log.error('API failed to start', { error: e.message });
      void alerts.stop().catch(() => undefined);
      reject(e);
    });
  });
}
