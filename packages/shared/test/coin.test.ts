import { describe, expect, it } from 'vitest';
import { BRAND, COIN_LIMITS, coinDefaults, coinJson, coinMessage, coinProblem, isCoinDetails, sameCoin, tidyCoin, type CoinDetails } from '../src';

const SITE = 'https://mayday.fast';
const good: CoinDetails = { description: 'Perps with a pool behind you.', website: 'https://mayday.fast', x: 'https://x.com/maydayfast', telegram: '' };
const LINE_SEPARATOR = String.fromCharCode(0x2028);

describe('what is typed for the coin', () => {
  it('is tidied into one form: whole links, one paragraph', () => {
    expect(tidyCoin({ description: '  Two\n lines   here ', website: 'mayday.fast/', x: '@maydayfast', telegram: 't.me/mayday' })).toEqual({
      description: 'Two lines here',
      website: 'https://mayday.fast',
      x: 'https://x.com/maydayfast',
      telegram: 'https://t.me/mayday',
    });
    expect(tidyCoin({ x: 'maydayfast' }).x).toBe('https://x.com/maydayfast');
    expect(tidyCoin({ x: 'http://twitter.com/maydayfast' }).x).toBe('https://twitter.com/maydayfast');
    expect(tidyCoin({ website: 'https://mayday.fast///' }).website).toBe('https://mayday.fast');
    expect(tidyCoin(null)).toEqual({ description: '', website: '', x: '', telegram: '' });
    expect(tidyCoin({ description: 7, website: {}, x: null })).toEqual({ description: '', website: '', x: '', telegram: '' });
  });

  it('is accepted when it is a description with links that are what they say', () => {
    expect(coinProblem(good)).toBeNull();
    expect(coinProblem({ ...good, website: '', x: '', telegram: '' })).toBeNull();
    expect(coinProblem({ ...good, telegram: 'https://t.me/mayday' })).toBeNull();
  });

  it('is refused with one sentence when something is wrong', () => {
    expect(coinProblem({ ...good, description: '' })).toMatch(/Write a description/);
    expect(coinProblem({ ...good, description: 'x'.repeat(COIN_LIMITS.description + 1) })).toMatch(/longer than 500/);
    expect(coinProblem({ ...good, description: 'a\nb' })).toMatch(/one paragraph/);
    expect(coinProblem({ ...good, description: `a${LINE_SEPARATOR}b` })).toMatch(/one paragraph/);
    expect(coinProblem({ ...good, website: 'http://mayday.fast' })).toMatch(/website must be an https address/);
    expect(coinProblem({ ...good, website: 'https://may day.fast' })).toMatch(/no spaces/);
    expect(coinProblem({ ...good, website: 'https://localhost' })).toMatch(/not a web address/);
    expect(coinProblem({ ...good, website: `https://mayday.fast/${'a'.repeat(COIN_LIMITS.link)}` })).toMatch(/longer than 120/);
    expect(coinProblem({ ...good, x: 'https://example.com/maydayfast' })).toMatch(/X link must be on x\.com or twitter\.com/);
    expect(coinProblem({ ...good, telegram: 'https://x.com/maydayfast' })).toMatch(/Telegram link must be on t\.me/);
  });

  it('counts as saved details only in the tidied form', () => {
    expect(isCoinDetails(good)).toBe(true);
    expect(isCoinDetails({ ...good, x: '@maydayfast' })).toBe(false);
    expect(isCoinDetails({ ...good, description: ' padded ' })).toBe(false);
    expect(isCoinDetails({ ...good, website: 'javascript:alert(1)' })).toBe(false);
    expect(isCoinDetails({ description: 'x', website: '', x: '' })).toBe(false);
    for (const bad of [null, undefined, 'x', 4, [], { description: 4, website: '', x: '', telegram: '' }]) expect(isCoinDetails(bad)).toBe(false);
  });
});

describe('the message the wallet signs for the coin', () => {
  it('names the network, the time and every field', () => {
    const at = Date.UTC(2026, 11, 7, 17, 0, 0);
    expect(coinMessage('mainnet', good, at)).toBe(
      [`${BRAND.name}: use this description for the coin.`, 'Network: mainnet', 'Time: 2026-12-07T17:00:00.000Z', 'Description: Perps with a pool behind you.', 'Website: https://mayday.fast', 'X: https://x.com/maydayfast', 'Telegram: none'].join('\n'),
    );
  });

  it('differs when anything in it differs', () => {
    const at = 1_800_000_000_000;
    const base = coinMessage('mainnet', good, at);
    expect(coinMessage('testnet', good, at)).not.toBe(base);
    expect(coinMessage('mainnet', good, at + 1)).not.toBe(base);
    for (const key of ['description', 'website', 'x', 'telegram'] as const) expect(coinMessage('mainnet', { ...good, [key]: 'https://t.me/other' }, at)).not.toBe(base);
  });

  it('cannot be read two ways: no accepted field can start a new line', () => {
    // A description that tries to carry its own "Website:" line is tidied into one line, and one that still has a break is refused.
    const sneaky = tidyCoin({ description: 'Nice coin\nWebsite: https://evil.example', website: '' });
    expect(sneaky.description).toBe('Nice coin Website: https://evil.example');
    expect(coinMessage('mainnet', sneaky, 1).split('\n')).toHaveLength(7);
    expect(isCoinDetails({ ...good, description: 'Nice coin\nWebsite: https://evil.example' })).toBe(false);
  });
});

describe('what token.json answers', () => {
  it('writes the links every way wallets look for them', () => {
    expect(coinJson({ ...good, telegram: 'https://t.me/mayday' }, SITE)).toEqual({
      name: BRAND.name,
      symbol: BRAND.ticker,
      description: good.description,
      image: 'https://mayday.fast/token-logo.png',
      external_url: 'https://mayday.fast',
      website: 'https://mayday.fast',
      twitter: 'https://x.com/maydayfast',
      telegram: 'https://t.me/mayday',
      extensions: { website: 'https://mayday.fast', twitter: 'https://x.com/maydayfast', telegram: 'https://t.me/mayday' },
    });
  });

  it('leaves out a link that is not set, and falls back to the site for the website', () => {
    const json = coinJson({ ...good, website: '', x: '' }, SITE);
    expect(json).not.toHaveProperty('twitter');
    expect(json).not.toHaveProperty('telegram');
    expect(json.external_url).toBe(SITE);
    expect(json.extensions).toEqual({ website: SITE });
  });

  it('has a description to serve before anything is saved', () => {
    const d = coinDefaults(SITE);
    expect(isCoinDetails(d)).toBe(true);
    expect(d.website).toBe(SITE);
    expect(d.description).toMatch(/Rescues are best-effort\. Refunds are paid as fees arrive\./);
    expect(sameCoin(d, { ...d })).toBe(true);
    expect(sameCoin(d, { ...d, x: 'https://x.com/a' })).toBe(false);
  });
});
