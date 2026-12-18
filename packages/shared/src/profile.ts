import { BRAND } from './brand';
import type { TierId } from './config';
import type { Envelope, PaymentView } from './types';

/*
 * Profiles: a name a wallet picks for itself, with a line about it and an X
 * handle. The wallet is the account; the name only makes it findable. A
 * profile is saved by the wallet signing a message, which costs nothing and
 * moves nothing. Nothing here touches money.
 */

export interface ProfileDetails {
  /** As the owner typed it. Compared without regard to capitals. */
  username: string;
  /** One line. May be empty. */
  bio: string;
  /** An X handle without the @. May be empty. */
  x: string;
}

export const PROFILE_LIMITS = { usernameMin: 3, usernameMax: 20, bio: 160, x: 15 } as const;

const USERNAME = /^[A-Za-z0-9_]{3,20}$/;
const X_HANDLE = /^[A-Za-z0-9_]{1,15}$/;

/** Names nobody may take: they would pass for the site itself, or for a page of it. */
const RESERVED = new Set([
  'liftd',
  'liftdtrade',
  'liftd_trade',
  'liftdperps',
  'mayday',
  'maydayperps',
  'mayday_perps',
  'maydayfast',
  'admin',
  'administrator',
  'official',
  'support',
  'help',
  'team',
  'staff',
  'mod',
  'moderator',
  'dev',
  'developer',
  'owner',
  'system',
  'keeper',
  'pool',
  'treasury',
  'payout',
  'refund',
  'refunds',
  'rescue',
  'rescues',
  'orderly',
  'meteora',
  'solana',
  'explorer',
  'search',
  'profile',
  'profiles',
  'user',
  'users',
  'anonymous',
  'unknown',
  'null',
  'undefined',
  'none',
  'api',
]);

/** The form two names are compared in: capitals do not make a different name. */
export const usernameKey = (name: string): string => name.toLowerCase();

/** What is wrong with a name, in one sentence. Null when it can be asked for. */
export function usernameProblem(name: string): string | null {
  if (name.length < PROFILE_LIMITS.usernameMin) return `A name needs at least ${PROFILE_LIMITS.usernameMin} characters.`;
  if (name.length > PROFILE_LIMITS.usernameMax) return `A name can be at most ${PROFILE_LIMITS.usernameMax} characters.`;
  if (!USERNAME.test(name)) return 'A name can use letters, digits and the underscore only.';
  if (/^_+$/.test(name)) return 'A name needs a letter or a digit.';
  const key = usernameKey(name);
  if (RESERVED.has(key) || key.startsWith(usernameKey(BRAND.name))) return 'That name is reserved.';
  return null;
}

/** Control characters and line breaks become spaces; runs of spaces become one. */
function oneLine(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    out += c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029 ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Brings what was typed to the form that is kept: trimmed, one line, no @ on the handle. */
export function tidyProfile(d: Partial<Record<keyof ProfileDetails, unknown>> | null | undefined): ProfileDetails {
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    username: text(d?.username).trim(),
    bio: oneLine(text(d?.bio)),
    x: text(d?.x).trim().replace(/^@+/, ''),
  };
}

/** What is wrong with a profile, in one sentence. Null when it can be saved. */
export function profileProblem(d: ProfileDetails): string | null {
  const name = usernameProblem(d.username);
  if (name) return name;
  if ([...d.bio].length > PROFILE_LIMITS.bio) return `The line about you can be at most ${PROFILE_LIMITS.bio} characters.`;
  if (d.x !== '' && !X_HANDLE.test(d.x)) return 'An X handle is 1 to 15 letters, digits or underscores, without the @.';
  return null;
}

/** True for details already in the kept form, with nothing wrong with them. */
export function isProfileDetails(v: unknown): v is ProfileDetails {
  if (typeof v !== 'object' || v === null) return false;
  const d = v as Record<string, unknown>;
  if (typeof d.username !== 'string' || typeof d.bio !== 'string' || typeof d.x !== 'string') return false;
  const tidy = tidyProfile(d);
  if (tidy.username !== d.username || tidy.bio !== d.bio || tidy.x !== d.x) return false;
  return profileProblem(tidy) === null;
}

/**
 * The message a wallet signs to save its profile. The page and the keeper
 * must build exactly the same text. It names the wallet, so a signature made
 * for one wallet's profile is of no use for another's, and the time, so an
 * old signature cannot bring an old profile back.
 */
export function profileMessage(network: 'mainnet' | 'testnet', wallet: string, d: ProfileDetails, at: number): string {
  return [
    `${BRAND.name}: save my profile.`,
    'This only sets a name for my wallet. It costs nothing and moves nothing.',
    `Network: ${network}`,
    `Wallet: ${wallet}`,
    `Time: ${new Date(at).toISOString()}`,
    `Name: ${d.username}`,
    `About: ${d.bio || 'none'}`,
    `X: ${d.x || 'none'}`,
  ].join('\n');
}

/* ------------------------------- the answers ------------------------------ */

export interface ProfileView {
  address: string;
  /** Null for a wallet that has picked no name. */
  username: string | null;
  bio: string;
  x: string;
  /** When the name was first saved, ms. Null with no profile. */
  createdAt: number | null;
  updatedAt: number | null;
}

/** What a position change was, as the keeper saw it between two looks. */
export type TradeKind = 'open' | 'increase' | 'reduce' | 'close';

/**
 * One change in a position, as the keeper saw it. The keeper looks at every
 * position on the terminal every few seconds, so this is the net change
 * between two looks: several fills in a row can show as one.
 */
export interface TradeView {
  id: number;
  /** When the keeper saw it, ms. */
  ts: number;
  address: string;
  username: string | null;
  coin: string;
  kind: TradeKind;
  /** The side of the position that changed. */
  side: 'long' | 'short';
  /** How much it changed by, in the coin, always positive. */
  size: number;
  /** The price it is valued at. */
  px: number;
  /**
   * True when `px` is worked out from the position's average entry price, so
   * it is the price actually paid. False when it is the mark price at the look,
   * which is close to the fill but not it.
   */
  pxExact: boolean;
  valueUsd: number;
  /** The position's size after the change, in the coin, always positive. 0 once closed. */
  sizeAfter: number;
  /** Profit or loss on the part closed, before fees and funding. Null for an open or an increase, or with no entry price. */
  pnlUsd: number | null;
  leverage: number | null;
  margin: 'cross' | 'isolated';
  /** True when the exchange reported a liquidation of this wallet in this market at that moment. */
  liquidated: boolean;
}

export interface TradesResponse extends Envelope {
  /** Newest first. */
  items: TradeView[];
  nextCursor: number | null;
}

export interface ProfileStats {
  /** Position changes the keeper has recorded for the wallet. */
  trades: number;
  /** Everything opened and closed in them, in USD. */
  volumeUsd: number;
  /** Profit or loss on what was closed, before fees and funding. */
  pnlUsd: number;
  firstTradeAt: number | null;
  lastTradeAt: number | null;
  /** Liquidations the exchange reported for the wallet while it held a tier. */
  liquidations: number;
  rescues: number;
  rescuedUsd: number;
  refundedUsd: number;
}

export interface ProfileResponse extends Envelope {
  profile: ProfileView;
  /** Tier whose cover applies to the wallet now. */
  tier: TierId | null;
  stats: ProfileStats;
  /** Payments the pool made to the wallet, newest first, each with its Solana transaction. */
  payments: PaymentView[];
  /** The last save of this wallet's profile the keeper did not take. Null when the last one was kept. */
  refused: { reason: string; at: number } | null;
  /** Whether a profile can be saved now. */
  canSave: boolean;
  cannotSave: string | null;
}

export interface SearchHit {
  address: string;
  username: string | null;
  bio: string;
  tier: TierId | null;
}

export interface SearchResponse extends Envelope {
  /** Best match first. */
  items: SearchHit[];
}

export interface ProfilesResponse extends Envelope {
  /** Newest first. */
  items: ProfileView[];
  total: number;
}

/** What the page sends: the wallet, the details, the time it signed at, and the wallet's signature of `profileMessage`, in base64. */
export interface ProfileRequest {
  address: string;
  details: ProfileDetails;
  at: number;
  signature: string;
}
