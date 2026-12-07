import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { KeeperConfig } from '../src/config';
import type { LaunchRecord } from '../src/launch';
import { addr } from './helpers';

/*
 * The keeper process itself (`src/keeper.ts`), with the keeper it starts
 * replaced by a stand-in: what it does when the launch arrives while it runs.
 */
const starts: { cfg: KeeperConfig; env: Record<string, string | undefined> }[] = [];
const stops: number[] = [];
const TOKEN = addr(0x71);
const CURVE = addr(0x72);
const never = new Promise<never>(() => undefined);

vi.mock('../src/runtime', () => ({
  startKeeper: vi.fn((cfg: KeeperConfig, _log: unknown, env: Record<string, string | undefined>) => {
    const n = starts.push({ cfg, env: { ...env } });
    const record: LaunchRecord = { network: cfg.network, token: TOKEN, curve: CURVE, savedAt: 1 };
    return Promise.resolve({
      stopped: never,
      // The first keeper is handed the launch a moment after it starts. The second never is.
      launched: n === 1 ? new Promise<LaunchRecord>((r) => setTimeout(() => r(record), 20)) : never,
      stop: () => {
        stops.push(n);
        return Promise.resolve();
      },
    });
  }),
}));

const dir = mkdtempSync(join(tmpdir(), 'mayday-relaunch-'));
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left for the system to clear.
  }
});

describe('the keeper process when the launch arrives while it runs', () => {
  it('stops the keeper that had no token and starts one with it, with its keys', async () => {
    const before = { ...process.env };
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      Object.assign(process.env, {
        KEEPER_MODE: 'dry-run',
        NETWORK: 'testnet',
        DB_PATH: join(dir, 'keeper.sqlite'),
        LOG_LEVEL: 'silent',
        COLLECTOR_ADDRESS: addr(0x55),
        // Stand-ins: the point is only that the second start is given them too.
        PAYOUT_PRIVATE_KEY: 'stand-in-payout',
        COLLECTOR_PRIVATE_KEY: 'stand-in-collector',
      });
      delete process.env['TOKEN_ADDRESS'];
      delete process.env['CURVE_ADDRESS'];
      await import('../src/keeper');
      await vi.waitFor(() => expect(starts).toHaveLength(2), { timeout: 5_000 });

      const [first, second] = starts;
      expect(first!.cfg.tokenAddress).toBeNull();
      expect(stops).toEqual([1]);
      expect(second!.cfg.tokenAddress).toBe(TOKEN);
      expect(second!.cfg.curveAddress).toBe(CURVE);
      expect(second!.cfg.excludeAddresses).toEqual(expect.arrayContaining([TOKEN, CURVE]));
      // Each start is handed the keys on their own, and the environment no longer has them.
      for (const s of starts) expect(s.env).toEqual({ PAYOUT_PRIVATE_KEY: 'stand-in-payout', COLLECTOR_PRIVATE_KEY: 'stand-in-collector' });
      expect(process.env['PAYOUT_PRIVATE_KEY']).toBeUndefined();
      expect(process.env['COLLECTOR_PRIVATE_KEY']).toBeUndefined();
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
      for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
      Object.assign(process.env, before);
    }
  });
});
