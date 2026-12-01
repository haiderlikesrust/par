import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LiveSigner } from '../src/adapters/live/signer';
import { testConfig } from '../src/config';
import { silentLogger } from '../src/log';
import { SECRET_NAMES, forOneStart, takeSecrets } from '../src/secrets';

describe('keys across a wait for the database', () => {
  it('takes every key out of the environment, once, and leaves the rest alone', () => {
    const env: NodeJS.ProcessEnv = { PAYOUT_PRIVATE_KEY: 'a', DEV_PRIVATE_KEY: 'b', RELAY_API_KEY: 'c', KEEPER_MODE: 'live' };
    const secrets = takeSecrets(env);
    expect(secrets).toEqual({ PAYOUT_PRIVATE_KEY: 'a', DEV_PRIVATE_KEY: 'b', RELAY_API_KEY: 'c' });
    expect(env).toEqual({ KEEPER_MODE: 'live' });
    // A second look finds nothing: they are not put back.
    expect(takeSecrets(env)).toEqual({});
    expect(SECRET_NAMES).toEqual(['PAYOUT_PRIVATE_KEY', 'DEV_PRIVATE_KEY', 'RELAY_API_KEY']);
  });

  it('gives each attempt at starting its own copy, so a second attempt still has the key', () => {
    // A throwaway key made for this test. It has never held anything.
    const key = generatePrivateKey();
    const cfg = testConfig({ mode: 'live', payoutAddress: privateKeyToAccount(key).address.toLowerCase() });
    const secrets = takeSecrets({ PAYOUT_PRIVATE_KEY: key });

    // The first attempt reads the key and removes it from what it was given...
    const first = forOneStart(secrets);
    expect(() => LiveSigner.fromEnv(cfg, silentLogger, first)).not.toThrow();
    expect(first['PAYOUT_PRIVATE_KEY']).toBeUndefined();
    // ...which is why handing the same object to a second attempt fails. This is what a keeper
    // waiting for the database used to do, one second after its first try.
    expect(() => LiveSigner.fromEnv(cfg, silentLogger, first)).toThrow(/PAYOUT_PRIVATE_KEY must be/);

    // With a copy per attempt, any number of attempts can build the signer.
    for (let i = 0; i < 5; i++) expect(() => LiveSigner.fromEnv(cfg, silentLogger, forOneStart(secrets))).not.toThrow();
    expect(secrets.PAYOUT_PRIVATE_KEY).toBe(key);
  });
});
