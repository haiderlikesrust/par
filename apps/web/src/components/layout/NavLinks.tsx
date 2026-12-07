'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Fragment, useLayoutEffect, useRef, type ComponentType, type SVGProps } from 'react';
import { CoinIcon, DocsIcon, QueueIcon, RadarIcon, RescueIcon, TradeIcon } from '@/components/ui/icons';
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
  { href: '/radar', label: 'Radar', Icon: RadarIcon, match: '/radar' },
  { href: '/rescue', label: 'Rescue', Icon: RescueIcon, match: '/rescue' },
  { href: '/queue', label: 'Queue', Icon: QueueIcon, match: '/queue' },
];

const DOCS: NavItem = { href: '/docs', label: 'Docs', Icon: DocsIcon, match: '/docs' };

const DESKTOP: NavItem[] = [...MAIN, DOCS];

/** The phone tab bar adds the token, which on desktop is the "Buy" button. */
const TABS: NavItem[] = [...MAIN, { href: '/#token', label: 'Token', Icon: CoinIcon }, DOCS];

const isActive = (item: NavItem, pathname: string | null): boolean =>
  !!item.match && !!pathname && (pathname === item.match || pathname.startsWith(`${item.match}/`));

/** How many wallets are waiting for a refund, shown on the Queue link. */
function QueueCount() {
  const { data } = usePool();
  const waiting = data?.refund.waiting ?? 0;
  if (waiting <= 0) return null;
  return (
    <span
      className="num rounded-full bg-deep-600 px-1.5 text-[10px] leading-[17px] tracking-normal text-chalk-200"
      aria-label={`${waiting} waiting`}
    >
      {waiting}
    </span>
  );
}

/**
 * The pages, as one group. A single highlight sits under the page you are on
 * and slides to the next one when you move, so the bar shows where you went,
 * not only where you are.
 */
function DesktopLinks({ pathname }: { pathname: string | null }) {
  const nav = useRef<HTMLElement>(null);
  const mark = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const root = nav.current;
    const pill = mark.current;
    if (!root || !pill) return;

    const place = () => {
      const current = root.querySelector<HTMLElement>('a[aria-current="page"]');
      if (!current) {
        pill.style.opacity = '0';
        return;
      }
      // Measured in fractions of a pixel: whole ones leave the highlight a hair off the link.
      const box = current.getBoundingClientRect();
      const origin = root.getBoundingClientRect().left + root.clientLeft;
      // Coming into view is not a move: put it in place first, then show it.
      const appearing = pill.style.opacity !== '1';
      if (appearing) pill.style.transition = 'none';
      pill.style.width = `${box.width}px`;
      pill.style.transform = `translateX(${box.left - origin}px)`;
      pill.style.opacity = '1';
      if (appearing) {
        void pill.offsetWidth;
        pill.style.transition = '';
      }
    };

    place();
    // From here on the highlight is the fill; until now the link carried its own, so nothing jumps on load.
    root.dataset.placed = 'true';
    // A link changes width when the type loads or the queue count appears.
    const watch = new ResizeObserver(place);
    watch.observe(root);
    return () => watch.disconnect();
  }, [pathname]);

  return (
    <nav
      ref={nav}
      aria-label="Main"
      className="group/nav relative hidden h-9 items-center rounded-full border border-deep-700/80 bg-deep-850/60 p-[3px] md:flex"
    >
      <span
        ref={mark}
        aria-hidden="true"
        className="pointer-events-none absolute top-[3px] left-0 h-7 rounded-full bg-deep-700 opacity-0 transition-[transform,width,opacity] duration-300 ease-[cubic-bezier(0.2,0.7,0.2,1)] motion-reduce:transition-none"
      />
      {DESKTOP.map((item) => {
        const active = isActive(item, pathname);
        return (
          <Fragment key={item.href}>
            {/* Reading is a different errand from the four working pages. */}
            {item === DOCS && <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-deep-600" />}
            <Link
              href={item.href}
              aria-current={active ? 'page' : undefined}
              className={cx(
                'relative flex h-7 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors lg:px-4',
                active
                  ? 'bg-deep-700 text-chalk-100 group-data-[placed=true]/nav:bg-transparent'
                  : 'text-chalk-400 hover:text-chalk-100',
              )}
            >
              {item.label}
              {item.href === '/queue' && <QueueCount />}
            </Link>
          </Fragment>
        );
      })}
    </nav>
  );
}

function TabBar({ pathname }: { pathname: string | null }) {
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-6 border-t border-deep-700/70 bg-deep-900/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-xl md:hidden"
    >
      {TABS.map((item) => {
        const active = isActive(item, pathname);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={cx(
              'flex h-14 flex-col items-center justify-center gap-0.5 text-[10.5px] font-medium transition-colors',
              active ? 'text-chalk-100' : 'text-chalk-400',
            )}
          >
            {/* The same mark as on a wide screen: a soft fill behind the page you are on. */}
            <span
              className={cx(
                'flex h-7 w-12 items-center justify-center rounded-full transition-colors',
                active && 'bg-deep-700',
              )}
            >
              <item.Icon size={18} />
            </span>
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
