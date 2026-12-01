'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ComponentType, SVGProps } from 'react';
import { CoinIcon, DocsIcon, PositionsIcon, QueueIcon, ShieldIcon, TradeIcon } from '@/components/ui/icons';
import { cx } from '@/lib/format';
import { usePool } from '@/lib/keeper';

type Icon = ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;

interface NavItem {
  href: string;
  label: string;
  Icon: Icon;
  /** Path prefix that marks this item as current; hash links have none. */
  match?: string;
}

const MAIN: NavItem[] = [
  { href: '/trade', label: 'Trade', Icon: TradeIcon, match: '/trade' },
  // The page lives at /trades; the link says what is on it, and does not read as a second "Trade".
  { href: '/trades', label: 'Positions', Icon: PositionsIcon, match: '/trades' },
  { href: '/shield', label: 'Shield', Icon: ShieldIcon, match: '/shield' },
  { href: '/queue', label: 'Queue', Icon: QueueIcon, match: '/queue' },
];

const DOCS: NavItem = { href: '/docs', label: 'Docs', Icon: DocsIcon, match: '/docs' };

const DESKTOP: NavItem[] = [...MAIN, DOCS];

/** The phone tab bar adds the token, which on desktop is the "Buy" button. */
const TABS: NavItem[] = [...MAIN, { href: '/#token', label: '$PARRY', Icon: CoinIcon }, DOCS];

const isActive = (item: NavItem, pathname: string | null): boolean =>
  !!item.match && !!pathname && (pathname === item.match || pathname.startsWith(`${item.match}/`));

/** How many wallets are waiting for a refund, shown on the Queue link. */
function QueueCount() {
  const { data } = usePool();
  const waiting = data?.refund.waiting ?? 0;
  if (waiting <= 0) return null;
  return (
    <span
      className="num rounded-full bg-ink-700 px-1.5 text-[10px] leading-[18px] text-fog-200"
      aria-label={`${waiting} waiting`}
    >
      {waiting}
    </span>
  );
}

function DesktopLinks({ pathname }: { pathname: string | null }) {
  return (
    <nav aria-label="Main" className="hidden items-stretch md:flex">
      {DESKTOP.map((item) => {
        const active = isActive(item, pathname);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={cx(
              'group relative flex items-center gap-2 px-3 text-[13.5px] font-medium transition-colors lg:px-3.5',
              active ? 'text-fog-100' : 'text-fog-400 hover:text-fog-100',
            )}
          >
            {/* Between tablet and laptop widths there is room for the words or the icons, not both. */}
            <item.Icon
              className={cx(
                'hidden transition-colors lg:block',
                active ? 'text-lime' : 'text-fog-500 group-hover:text-fog-300',
              )}
            />
            {item.label}
            {item.href === '/queue' && <QueueCount />}
            {/* The Parry line: the current page is marked on the header's own edge. */}
            <span
              aria-hidden="true"
              className={cx(
                'absolute inset-x-3 -bottom-px h-0.5 rounded-full transition-colors',
                active ? 'bg-lime shadow-[0_0_14px_rgb(200_255_46/0.85)]' : 'bg-transparent group-hover:bg-ink-500',
              )}
            />
          </Link>
        );
      })}
    </nav>
  );
}

function TabBar({ pathname }: { pathname: string | null }) {
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-6 border-t border-ink-700 bg-ink-900/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-xl md:hidden"
    >
      {TABS.map((item) => {
        const active = isActive(item, pathname);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={cx(
              'relative flex h-14 flex-col items-center justify-center gap-1 text-[10.5px] font-medium tracking-wide',
              active ? 'text-lime' : 'text-fog-400',
            )}
          >
            {active && (
              <span
                aria-hidden="true"
                className="absolute inset-x-4 -top-px h-0.5 rounded-full bg-lime shadow-[0_0_14px_rgb(200_255_46/0.85)]"
              />
            )}
            <item.Icon size={18} />
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function NavLinks() {
  return <DesktopLinks pathname={usePathname()} />;
}

export function MobileTabBar() {
  return <TabBar pathname={usePathname()} />;
}

/** Shown while the path is not yet known: same links, none marked current. */
export function NavLinksFallback() {
  return <DesktopLinks pathname={null} />;
}

export function MobileTabBarFallback() {
  return <TabBar pathname={null} />;
}
