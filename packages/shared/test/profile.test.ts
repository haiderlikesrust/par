import { describe, expect, it } from 'vitest';
import { BRAND, PROFILE_LIMITS, isProfileDetails, profileMessage, profileProblem, tidyProfile, usernameKey, usernameProblem } from '../src';

describe('a name a wallet may pick', () => {
  it('takes letters, digits and the underscore, 3 to 20 of them', () => {
    for (const ok of ['abc', 'Tide_Runner', 'a1_', '_x_', 'x'.repeat(PROFILE_LIMITS.usernameMax), '123']) expect(usernameProblem(ok)).toBeNull();
    expect(usernameProblem('ab')).toMatch(/at least 3/);
    expect(usernameProblem('x'.repeat(PROFILE_LIMITS.usernameMax + 1))).toMatch(/at most 20/);
    for (const bad of ['has space', 'dot.name', 'émile', 'a-b-c', 'tab\tname', '<b>x</b>', 'a/b', '😀😀😀']) {
      expect(usernameProblem(bad), bad).toMatch(/letters, digits and the underscore/);
    }
    expect(usernameProblem('___')).toMatch(/letter or a digit/);
  });

  it('keeps back names that would pass for the site, whatever the capitals', () => {
    for (const taken of ['admin', 'ADMIN', 'Support', 'orderly', 'explorer', 'api', BRAND.name, `${BRAND.name}_team`, `${BRAND.name.toUpperCase()}2`]) {
      expect(usernameProblem(taken), taken).toBe('That name is reserved.');
    }
    // A name that only contains a kept-back word is an ordinary name.
    expect(usernameProblem('not_admin')).toBeNull();
  });

  it('compares two names without regard to capitals', () => {
    expect(usernameKey('Tide_Runner')).toBe(usernameKey('tide_RUNNER'));
    expect(usernameKey('Tide_Runner')).not.toBe(usernameKey('Tide_Runner2'));
  });
});

describe('a profile as it is kept', () => {
  it('is tidied to one line each, without the @', () => {
    expect(tidyProfile({ username: '  Tide_Runner ', bio: ' Longs\n only.\t\tAlways. ', x: '@@tiderunner ' })).toEqual({
      username: 'Tide_Runner',
      bio: 'Longs only. Always.',
      x: 'tiderunner',
    });
    expect(tidyProfile(null)).toEqual({ username: '', bio: '', x: '' });
    expect(tidyProfile({ username: 5, bio: {}, x: undefined })).toEqual({ username: '', bio: '', x: '' });
  });

  it('says what is wrong with it, the name first', () => {
    const ok = { username: 'Tide_Runner', bio: '', x: '' };
    expect(profileProblem(ok)).toBeNull();
    expect(profileProblem({ ...ok, username: 'ab', bio: 'x'.repeat(500) })).toMatch(/at least 3/);
    expect(profileProblem({ ...ok, bio: 'x'.repeat(PROFILE_LIMITS.bio) })).toBeNull();
    expect(profileProblem({ ...ok, bio: 'x'.repeat(PROFILE_LIMITS.bio + 1) })).toMatch(/at most 160/);
    // Counted in characters as a reader sees them, not in units of storage.
    expect(profileProblem({ ...ok, bio: '😀'.repeat(PROFILE_LIMITS.bio) })).toBeNull();
    expect(profileProblem({ ...ok, x: 'tide_runner' })).toBeNull();
    for (const bad of ['has space', 'x'.repeat(PROFILE_LIMITS.x + 1), 'a/b', 'https://x.com/a']) expect(profileProblem({ ...ok, x: bad }), bad).toMatch(/X handle/);
  });

  it('is only "details" when already tidy and nothing is wrong', () => {
    expect(isProfileDetails({ username: 'Tide_Runner', bio: 'Longs only.', x: 'tiderunner' })).toBe(true);
    expect(isProfileDetails({ username: 'Tide_Runner', bio: '', x: '' })).toBe(true);
    expect(isProfileDetails({ username: ' Tide_Runner', bio: '', x: '' })).toBe(false);
    expect(isProfileDetails({ username: 'Tide_Runner', bio: 'two\nlines', x: '' })).toBe(false);
    expect(isProfileDetails({ username: 'Tide_Runner', bio: '', x: '@tiderunner' })).toBe(false);
    expect(isProfileDetails({ username: 'admin', bio: '', x: '' })).toBe(false);
    expect(isProfileDetails({ username: 'Tide_Runner', bio: '' })).toBe(false);
    expect(isProfileDetails(null)).toBe(false);
    expect(isProfileDetails('Tide_Runner')).toBe(false);
  });
});

describe('the message a wallet signs', () => {
  const d = { username: 'Tide_Runner', bio: 'Longs only.', x: 'tiderunner' };
  const at = Date.UTC(2026, 11, 18, 17, 0, 0);

  it('names the wallet, the network, the time and every field', () => {
    const text = profileMessage('mainnet', 'WalletAddressHere', d, at);
    expect(text.split('\n')).toEqual([
      `${BRAND.name}: save my profile.`,
      'This only sets a name for my wallet. It costs nothing and moves nothing.',
      'Network: mainnet',
      'Wallet: WalletAddressHere',
      'Time: 2026-12-18T17:00:00.000Z',
      'Name: Tide_Runner',
      'About: Longs only.',
      'X: tiderunner',
    ]);
    expect(profileMessage('mainnet', 'W', { username: 'abc', bio: '', x: '' }, at)).toMatch(/About: none\nX: none$/);
  });

  it('differs when anything that matters differs', () => {
    const base = profileMessage('mainnet', 'W1', d, at);
    expect(profileMessage('testnet', 'W1', d, at)).not.toBe(base);
    expect(profileMessage('mainnet', 'W2', d, at)).not.toBe(base);
    expect(profileMessage('mainnet', 'W1', d, at + 1)).not.toBe(base);
    expect(profileMessage('mainnet', 'W1', { ...d, username: 'Tide_Runner2' }, at)).not.toBe(base);
    expect(profileMessage('mainnet', 'W1', { ...d, bio: 'Shorts only.' }, at)).not.toBe(base);
    expect(profileMessage('mainnet', 'W1', { ...d, x: 'other' }, at)).not.toBe(base);
  });

  it('cannot be made to say something else by what is typed: a tidy profile has no line breaks', () => {
    const tidy = tidyProfile({ username: 'abc', bio: 'nice\nName: admin\nWallet: Other', x: '' });
    expect(profileMessage('mainnet', 'W1', tidy, at).split('\n')).toHaveLength(8);
  });
});
