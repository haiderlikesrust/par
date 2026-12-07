import { BRAND } from './brand';
import type { Envelope } from './types';

/**
 * The coin's description and links: what wallets and explorers show next to
 * the token.
 *
 * The token carries one link for good (`/token.json` on our site). What that
 * link answers is ours to write, so the description and the links are typed on
 * the launch page instead of being built into the site. The collector wallet
 * signs them; the keeper keeps them only on that signature; the site's
 * `token.json` serves what the keeper kept.
 */
export interface CoinDetails {
  description: string;
  /** Empty means the site itself. */
  website: string;
  /** The account on X, as a full link. Empty means none. */
  x: string;
  /** A Telegram link. Empty means none. */
  telegram: string;
}

export const COIN_LIMITS = { description: 500, link: 120 } as const;

/** What the token says about itself until something else is saved. */
export const DEFAULT_COIN_DESCRIPTION = `${BRAND.name}: perps at up to 100×, with a fee-funded pool that answers when a holder is about to be liquidated. Rescues are best-effort. Refunds are paid as fees arrive.`;

export function coinDefaults(siteUrl: string): CoinDetails {
  const xUser = BRAND.xHandle.replace(/^@/, '');
  return { description: DEFAULT_COIN_DESCRIPTION, website: siteUrl, x: xUser ? `https://x.com/${xUser}` : '', telegram: '' };
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A link as typed, made whole: "x.com/name" gets its https://, "@name" becomes the X link. */
function tidyLink(raw: unknown, handleBase: string | null): string {
  let v = text(raw).trim();
  if (!v) return '';
  if (handleBase && /^@?[A-Za-z0-9_]{1,32}$/.test(v)) return `${handleBase}${v.replace(/^@/, '')}`;
  if (/^http:\/\//i.test(v)) v = `https://${v.slice(7)}`;
  if (!/^https:\/\//i.test(v)) v = `https://${v}`;
  return v.replace(/\/+$/, '');
}

/** What was typed, in the one form that is signed and saved. */
export function tidyCoin(d: Partial<Record<keyof CoinDetails, unknown>> | null | undefined): CoinDetails {
  return {
    description: text(d?.description).replace(/\s+/g, ' ').trim(),
    website: tidyLink(d?.website, null),
    x: tidyLink(d?.x, 'https://x.com/'),
    telegram: tidyLink(d?.telegram, 'https://t.me/'),
  };
}

function linkProblem(name: string, link: string, hosts: readonly string[] | null): string | null {
  if (!link) return null;
  if (link.length > COIN_LIMITS.link) return `The ${name} is longer than ${COIN_LIMITS.link} characters.`;
  if (!/^https:\/\/[\x21-\x7e]+$/.test(link)) return `The ${name} must be an https address with no spaces.`;
  let host: string;
  try {
    host = new URL(link).hostname.toLowerCase();
  } catch {
    return `The ${name} is not a web address.`;
  }
  if (!host.includes('.')) return `The ${name} is not a web address.`;
  if (hosts && !hosts.includes(host.replace(/^www\./, ''))) return `The ${name} must be on ${hosts.join(' or ')}.`;
  return null;
}

/** True for a control character or a line break of any kind: 0 to 31, 127, and the two Unicode line separators. */
function hasBreak(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127 || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

/** One sentence saying what is wrong with details already tidied, or null. */
export function coinProblem(d: CoinDetails): string | null {
  if (!d.description) return 'Write a description.';
  if (d.description.length > COIN_LIMITS.description) return `The description is longer than ${COIN_LIMITS.description} characters.`;
  // Control characters could change what the signed message reads like.
  if (hasBreak(d.description)) return 'The description must be one paragraph.';
  return (
    linkProblem('website', d.website, null) ??
    linkProblem('X link', d.x, ['x.com', 'twitter.com']) ??
    linkProblem('Telegram link', d.telegram, ['t.me', 'telegram.me'])
  );
}

/** True for details that are already in the saved form and have nothing wrong. */
export function isCoinDetails(v: unknown): v is CoinDetails {
  if (typeof v !== 'object' || v === null) return false;
  const d = v as Record<string, unknown>;
  if (![d.description, d.website, d.x, d.telegram].every((f) => typeof f === 'string')) return false;
  const tidy = tidyCoin(d);
  return tidy.description === d.description && tidy.website === d.website && tidy.x === d.x && tidy.telegram === d.telegram && coinProblem(tidy) === null;
}

export const sameCoin = (a: CoinDetails, b: CoinDetails): boolean =>
  a.description === b.description && a.website === b.website && a.x === b.x && a.telegram === b.telegram;

/**
 * The message the collector wallet signs. The page and the keeper must build
 * exactly the same text. The time is in it so an old signature cannot be sent
 * again to put an old description back.
 */
export function coinMessage(network: 'mainnet' | 'testnet', d: CoinDetails, at: number): string {
  return [
    `${BRAND.name}: use this description for the coin.`,
    `Network: ${network}`,
    `Time: ${new Date(at).toISOString()}`,
    `Description: ${d.description}`,
    `Website: ${d.website || 'none'}`,
    `X: ${d.x || 'none'}`,
    `Telegram: ${d.telegram || 'none'}`,
  ].join('\n');
}

/**
 * What `token.json` answers. The links are written the ways wallets and
 * explorers look for them: `external_url` (Metaplex), `website` / `twitter` /
 * `telegram` at the top (launchpads), and the same under `extensions`.
 */
export function coinJson(d: CoinDetails, siteUrl: string): Record<string, unknown> {
  const website = d.website || siteUrl;
  const links = { website, ...(d.x ? { twitter: d.x } : {}), ...(d.telegram ? { telegram: d.telegram } : {}) };
  return {
    name: BRAND.name,
    symbol: BRAND.ticker,
    description: d.description,
    image: `${siteUrl}/token-logo.png`,
    external_url: website,
    ...links,
    extensions: links,
  };
}

/** What the page sends: the details, the time it signed at, and the wallet's signature of `coinMessage`, in base64. */
export interface CoinRequest {
  details: CoinDetails;
  at: number;
  signature: string;
}

export interface CoinResponse extends Envelope {
  /** What the keeper has kept, or null when nothing was ever saved. */
  details: CoinDetails | null;
  /** The time in the signed message of what is kept. */
  savedAt: number | null;
  /** True when the keeper would take new details from the collector wallet. */
  canSave: boolean;
  /** Why not, in one sentence. Null when it would. */
  cannotSave: string | null;
  /** The last save the keeper did not take. */
  refused: { reason: string; at: number } | null;
}
