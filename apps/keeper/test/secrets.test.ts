import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { LiveSigner } from '../src/adapters/live/signer';
import { testConfig } from '../src/config';
import { silentLogger } from '../src/log';
import { SECRET_NAMES, forOneStart, takeSecrets } from '../src/secrets';

describe('keys across a wait for the database', () => {
  it('takes every key out of the environment, once, and leaves the rest alone', () => {
    const env: NodeJS.ProcessEnv = { PAYOUT_PRIVATE_KEY: 'a', COLLECTOR_PRIVATE_KEY: 'b', JUPITER_API_KEY: 'c', KEEPER_MODE: 'live' };
    const secrets = takeSecrets(env);
    expect(secrets).toEqual({ PAYOUT_PRIVATE_KEY: 'a', COLLECTOR_PRIVATE_KEY: 'b', JUPITER_API_KEY: 'c' });
    expect(env).toEqual({ KEEPER_MODE: 'live' });
    // A second look finds nothing: they are not put back.
    expect(takeSecrets(env)).toEqual({});
    expect(SECRET_NAMES).toEqual(['PAYOUT_PRIVATE_KEY', 'COLLECTOR_PRIVATE_KEY', 'JUPITER_API_KEY']);
  });

  it('gives each attempt at starting its own copy, so a second attempt still has the key', () => {
    // A throwaway key made for this test, in memory only. It has never held anything.
    const pair = Keypair.generate();
    const key = bs58.encode(pair.secretKey);
    const cfg = testConfig({ mode: 'live', payoutAddress: pair.publicKey.toBase58() });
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

    // A key that is valid and is not the payout wallet's builds nothing.
    const other = testConfig({ mode: 'live', payoutAddress: Keypair.generate().publicKey.toBase58() });
    expect(() => LiveSigner.fromEnv(other, silentLogger, forOneStart(secrets))).toThrow(/does not belong to PAYOUT_ADDRESS/);
  });
});
