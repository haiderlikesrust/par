import type { ComponentType, SVGProps } from 'react';
import {
  CoinIcon,
  DocsIcon,
  ExplorerIcon,
  LeadersIcon,
  MeIcon,
  ProofIcon,
  QueueIcon,
  RadarIcon,
  RescueIcon,
  TradeIcon,
} from '@/components/ui/icons';

export type NavIcon = ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;

export interface NavItem {
  href: string;
  /** Short, for the rail and the phone bar. */
  label: string;
  /** Longer, for menus that have the room. */
  long: string;
  Icon: NavIcon;
  /** Path prefixes that mark this item as current; hash links have none. */
  match?: string[];
}

export const TRADE: NavItem = { href: '/trade', label: 'Trade', long: 'Trade', Icon: TradeIcon, match: ['/trade'] };
export const RESCUE: NavItem = { href: '/rescue', label: 'Rescue', long: 'Rescue and cover', Icon: RescueIcon, match: ['/rescue'] };
export const REFUNDS: NavItem = { href: '/queue', label: 'Refunds', long: 'Refund line', Icon: QueueIcon, match: ['/queue'] };
export const PAYMENTS: NavItem = { href: '/proof', label: 'Payments', long: 'Every payment', Icon: ProofIcon, match: ['/proof'] };
export const LIVE: NavItem = { href: '/radar', label: 'Live', long: 'Live positions', Icon: RadarIcon, match: ['/radar'] };
export const LEADERS: NavItem = { href: '/leaders', label: 'Leaders', long: 'Leaderboard', Icon: LeadersIcon, match: ['/leaders'] };
/** A trader's own page, under /u, is part of the explorer. */
export const EXPLORE: NavItem = { href: '/explorer', label: 'Explore', long: 'Find a trader', Icon: ExplorerIcon, match: ['/explorer', '/u'] };
export const ME: NavItem = { href: '/me', label: 'Me', long: 'My account', Icon: MeIcon, match: ['/me'] };
export const DOCS: NavItem = { href: '/docs', label: 'Docs', long: 'How it works', Icon: DocsIcon, match: ['/docs'] };
export const TOKEN: NavItem = { href: '/#token', label: 'Token', long: 'The token', Icon: CoinIcon };

/** The rail, top to bottom, in groups of one errand each. */
export const RAIL_GROUPS: NavItem[][] = [[TRADE], [RESCUE, REFUNDS, PAYMENTS], [LIVE, LEADERS, EXPLORE], [ME]];

/** A phone has room for four and "More". */
export const PHONE_TABS: NavItem[] = [TRADE, RESCUE, LIVE, ME];
export const PHONE_MORE: NavItem[] = [REFUNDS, PAYMENTS, LEADERS, EXPLORE, TOKEN, DOCS];

export const isActive = (item: NavItem, pathname: string | null): boolean =>
  !!item.match && !!pathname && item.match.some((m) => pathname === m || pathname.startsWith(`${m}/`));
