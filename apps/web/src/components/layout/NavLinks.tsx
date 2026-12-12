'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type SVGProps } from 'react';
import {
  ChevronDown,
  CoinIcon,
  DocsIcon,
  LeadersIcon,
  MeIcon,
  MoreIcon,
  ProofIcon,
  QueueIcon,
  RadarIcon,
  RescueIcon,
  TradeIcon,
} from '@/components/ui/icons';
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

const TRADE: NavItem = { href: '/trade', label: 'Trade', Icon: TradeIcon, match: '/trade' };
const RADAR: NavItem = { href: '/radar', label: 'Radar', Icon: RadarIcon, match: '/radar' };
const RESCUE: NavItem = { href: '/rescue', label: 'Rescue', Icon: RescueIcon, match: '/rescue' };
const QUEUE: NavItem = { href: '/queue', label: 'Queue', Icon: QueueIcon, match: '/queue' };
const PROOF: NavItem = { href: '/proof', label: 'Proof', Icon: ProofIcon, match: '/proof' };
const LEADERS: NavItem = { href: '/leaders', label: 'Leaderboard', Icon: LeadersIcon, match: '/leaders' };
const DOCS: NavItem = { href: '/docs', label: 'Docs', Icon: DocsIcon, match: '/docs' };
const ME: NavItem = { href: '/me', label: 'Me', Icon: MeIcon, match: '/me' };
/** On desktop the token is the "Buy" button. */
const TOKEN: NavItem = { href: '/#token', label: 'Token', Icon: CoinIcon };

/** The working pages: always in the bar. */
const MAIN: NavItem[] = [TRADE, RADAR, RESCUE, QUEUE];
/** The reading pages: in the bar where it is wide enough, behind "More" where it is not. */
const READING: NavItem[] = [PROOF, LEADERS, DOCS];

/** A phone has room for five. The rest are one tap away, under "More". */
const TABS: NavItem[] = [TRADE, RADAR, RESCUE, ME];
const MORE_TABS: NavItem[] = [QUEUE, PROOF, LEADERS, TOKEN, DOCS];

const isActive = (item: NavItem, pathname: string | null): boolean =>
  !!item.match && !!pathname && (pathname === item.match || pathname.startsWith(`${item.match}/`));

/** Closes a menu on Escape, and on a press anywhere outside `inside`. */
function useDismiss(open: boolean, close: () => void, inside: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!inside.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close, inside]);
}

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
      // A reading page is marked twice, on its own link and on "More": the one on screen at this width counts.
      const current = [...root.querySelectorAll<HTMLElement>('[data-current="true"]')].find((el) => el.getClientRects().length > 0);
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
      {MAIN.map((item) => (
        <DesktopLink key={item.href} item={item} active={isActive(item, pathname)} />
      ))}
      {/* Reading is a different errand from the four working pages. */}
      <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-deep-600" />
      {READING.map((item) => (
        <DesktopLink key={item.href} item={item} active={isActive(item, pathname)} className={WIDE_ONLY} />
      ))}
      <MoreMenu pathname={pathname} />
    </nav>
  );
}

/** From this width the bar has room for every page; below it the reading pages fold into "More". */
const WIDE_ONLY = 'hidden min-[1440px]:flex';
const NARROW_ONLY = 'min-[1440px]:hidden';

const LINK = 'relative flex h-7 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors lg:px-4';
const linkTone = (active: boolean): string =>
  active ? 'bg-deep-700 text-chalk-100 group-data-[placed=true]/nav:bg-transparent' : 'text-chalk-400 hover:text-chalk-100';

function DesktopLink({ item, active, className }: { item: NavItem; active: boolean; className?: string }) {
  return (
    <Link
      href={item.href}
      aria-current={active ? 'page' : undefined}
      data-current={active || undefined}
      className={cx(LINK, linkTone(active), className)}
    >
      {item.label === 'Leaderboard' ? 'Leaders' : item.label}
      {item === QUEUE && <QueueCount />}
    </Link>
  );
}

/** The reading pages, behind one button, where the bar is too narrow to list them. */
function MoreMenu({ pathname }: { pathname: string | null }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), ref);
  const active = READING.some((item) => isActive(item, pathname));

  return (
    <div ref={ref} className={cx('relative', NARROW_ONLY)}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        data-current={active || undefined}
        className={cx(LINK, '!gap-1 !pr-2.5', linkTone(active))}
      >
        More
        <ChevronDown size={13} className={cx('transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div
          role="menu"
          className="animate-rise absolute top-full right-0 z-40 mt-3 w-52 overflow-hidden rounded-md border border-deep-600 bg-deep-850 p-1.5 shadow-pop"
        >
          {READING.map((item) => {
            const here = isActive(item, pathname);
            return (
              <Link
                key={item.href}
                href={item.href}
                role="menuitem"
                aria-current={here ? 'page' : undefined}
                onClick={() => setOpen(false)}
                className={cx(
                  'flex h-9 items-center gap-2.5 rounded-xs px-3 text-[13px] hover:bg-deep-750',
                  here ? 'text-chalk-100' : 'text-chalk-300',
                )}
              >
                <item.Icon size={15} className={here ? 'text-signal' : 'text-chalk-500'} />
                {item.label}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

const TAB = 'flex h-14 flex-col items-center justify-center gap-0.5 text-[10.5px] font-medium transition-colors';

/** The same mark as on a wide screen: a soft fill behind the page you are on. */
function TabFace({ item, active }: { item: Pick<NavItem, 'Icon' | 'label'>; active: boolean }) {
  return (
    <>
      <span className={cx('flex h-7 w-12 items-center justify-center rounded-full transition-colors', active && 'bg-deep-700')}>
        <item.Icon size={18} />
      </span>
      {item.label}
    </>
  );
}

function TabBar({ pathname }: { pathname: string | null }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), ref);
  const inMore = MORE_TABS.some((item) => isActive(item, pathname));

  return (
    <div ref={ref} className="md:hidden">
      {open && (
        <>
          <div aria-hidden="true" className="fixed inset-0 z-30 bg-deep-950/60" onClick={() => setOpen(false)} />
          <div
            id="more-pages"
            role="menu"
            aria-label="More pages"
            className="animate-rise fixed inset-x-3 bottom-[calc(3.5rem+env(safe-area-inset-bottom)+0.75rem)] z-30 overflow-hidden rounded-lg border border-deep-600 bg-deep-850 p-1.5 shadow-pop"
          >
            {MORE_TABS.map((item) => {
              const here = isActive(item, pathname);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  role="menuitem"
                  aria-current={here ? 'page' : undefined}
                  onClick={() => setOpen(false)}
                  className={cx(
                    'flex h-12 items-center gap-3 rounded-sm px-3.5 text-[15px] active:bg-deep-750',
                    here ? 'text-chalk-100' : 'text-chalk-200',
                  )}
                >
                  <item.Icon size={18} className={here ? 'text-signal' : 'text-chalk-500'} />
                  {item === QUEUE ? 'Refund queue' : item.label}
                  {item === QUEUE && <QueueCount />}
                </Link>
              );
            })}
          </div>
        </>
      )}
      <nav
        aria-label="Main"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-deep-700/70 bg-deep-900/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-xl"
      >
        {TABS.map((item) => {
          const active = isActive(item, pathname) && !open;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={isActive(item, pathname) ? 'page' : undefined}
              onClick={() => setOpen(false)}
              className={cx(TAB, active ? 'text-chalk-100' : 'text-chalk-400')}
            >
              <TabFace item={item} active={active} />
            </Link>
          );
        })}
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls="more-pages"
          className={cx(TAB, open || inMore ? 'text-chalk-100' : 'text-chalk-400')}
        >
          <TabFace item={{ Icon: MoreIcon, label: 'More' }} active={open || inMore} />
        </button>
      </nav>
    </div>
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
