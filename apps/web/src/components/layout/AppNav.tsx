'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Fragment, useEffect, useRef, useState } from 'react';
import { BRAND } from '@app/shared';
import { LogoGlyph } from '@/components/brand/Logo';
import { CoinIcon, MoreIcon, XIcon } from '@/components/ui/icons';
import { X_HANDLE, X_URL } from '@/lib/env';
import { cx } from '@/lib/format';
import { usePool, useToken } from '@/lib/keeper';
import { DOCS, PHONE_MORE, PHONE_TABS, RAIL_GROUPS, REFUNDS, isActive, type NavItem } from './nav';

/** How many wallets are waiting for a refund, as a small badge. */
function WaitingBadge({ className }: { className?: string }) {
  const { data } = usePool();
  const waiting = data?.refund.waiting ?? 0;
  if (waiting <= 0) return null;
  return (
    <span
      className={cx(
        'num inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-brand px-1 text-[10px] leading-none font-semibold text-brand-ink ring-2 ring-paper-900',
        className,
      )}
      aria-label={`${waiting} waiting`}
    >
      {waiting > 99 ? '99+' : waiting}
    </span>
  );
}

/* ---------------------------------- rail --------------------------------- */

const RAIL_ITEM = 'group relative flex w-full flex-col items-center gap-1 py-1 text-center';
const railTile = (active: boolean) =>
  cx(
    'relative flex h-10 w-12 items-center justify-center rounded-[15px] transition-[background-color,color,box-shadow] duration-200',
    active
      ? 'bg-paper-850 text-brand shadow-[0_1px_2px_rgb(56_44_30/0.06),0_6px_16px_-8px_rgb(56_44_30/0.22)]'
      : 'text-ink-400 group-hover:bg-paper-750 group-hover:text-ink-100',
  );
const railLabel = (active: boolean) =>
  cx('text-[10.5px] leading-none tracking-[-0.005em]', active ? 'font-semibold text-ink-100' : 'font-medium text-ink-500 group-hover:text-ink-200');

function RailLink({ item, pathname }: { item: NavItem; pathname: string | null }) {
  const active = isActive(item, pathname);
  return (
    <Link href={item.href} aria-current={active ? 'page' : undefined} title={item.long} className={RAIL_ITEM}>
      <span className={railTile(active)}>
        <item.Icon size={18} />
        {item === REFUNDS && <WaitingBadge className="absolute -top-1 -right-1.5" />}
      </span>
      <span className={railLabel(active)}>{item.label}</span>
    </Link>
  );
}

/** Where to get the token: its market once it is live, the token section before that. */
function TokenLink() {
  const { data } = useToken();
  const live = !!(data?.configured && data.buyUrl);
  const face = (
    <>
      <span className={railTile(false)}>
        <CoinIcon size={18} />
      </span>
      <span className={railLabel(false)}>{live ? 'Buy' : 'Token'}</span>
    </>
  );
  return live ? (
    <a href={data!.buyUrl!} target="_blank" rel="noreferrer" title={`Buy ${BRAND.cashtag}`} className={RAIL_ITEM}>
      {face}
    </a>
  ) : (
    <Link href="/#token" title={BRAND.cashtag} className={RAIL_ITEM}>
      {face}
    </Link>
  );
}

function Rail({ pathname }: { pathname: string | null }) {
  return (
    <aside className="sticky top-0 hidden h-dvh w-[76px] shrink-0 flex-col items-center border-r border-paper-700/70 md:flex">
      <Link
        href="/"
        aria-label={`${BRAND.name} home`}
        className="flex h-15 w-full shrink-0 items-center justify-center text-brand transition-transform duration-300 hover:-translate-y-0.5"
      >
        <LogoGlyph style={{ width: 30, height: 30 }} />
      </Link>

      <nav aria-label="Main" className="no-scrollbar flex w-full flex-1 flex-col items-center overflow-y-auto px-1.5 pt-1">
        {RAIL_GROUPS.map((group, i) => (
          <Fragment key={i}>
            {i > 0 && <span aria-hidden="true" className="my-2 h-px w-7 shrink-0 rounded-full bg-paper-700" />}
            <div className="flex w-full flex-col gap-1">
              {group.map((item) => (
                <RailLink key={item.href} item={item} pathname={pathname} />
              ))}
            </div>
          </Fragment>
        ))}
      </nav>

      <div className="flex w-full flex-col items-center gap-1 px-1.5 pt-2 pb-4">
        <TokenLink />
        <RailLink item={DOCS} pathname={pathname} />
        {X_URL && X_HANDLE && (
          <a
            href={X_URL}
            target="_blank"
            rel="noreferrer"
            aria-label={`${BRAND.name} on X (${X_HANDLE})`}
            title={`${X_HANDLE} on X`}
            className="mt-1 flex h-8 w-8 items-center justify-center rounded-full text-ink-500 transition-colors hover:bg-paper-750 hover:text-ink-100"
          >
            <XIcon size={13} />
          </a>
        )}
      </div>
    </aside>
  );
}

export function AppRail() {
  return <Rail pathname={usePathname()} />;
}

/** Shown while the path is not yet known: same links, none marked current. */
export function AppRailFallback() {
  return <Rail pathname={null} />;
}

/* -------------------------------- phone bar ------------------------------- */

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

const TAB = 'relative flex h-[58px] flex-col items-center justify-center gap-1 text-[10.5px] font-medium transition-colors';

function TabFace({ Icon, label, active }: { Icon: NavItem['Icon']; label: string; active: boolean }) {
  return (
    <>
      <span
        className={cx(
          'flex h-8 w-11 items-center justify-center rounded-[13px] transition-colors',
          active ? 'bg-brand text-brand-ink' : 'text-ink-400',
        )}
      >
        <Icon size={18} />
      </span>
      <span className={active ? 'font-semibold text-ink-100' : 'text-ink-500'}>{label}</span>
    </>
  );
}

function PhoneBar({ pathname }: { pathname: string | null }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), ref);
  const inMore = PHONE_MORE.some((item) => isActive(item, pathname));

  return (
    <div ref={ref} className="md:hidden">
      {open && (
        <>
          <div aria-hidden="true" className="fixed inset-0 z-30 bg-ink-100/15 backdrop-blur-[2px]" onClick={() => setOpen(false)} />
          <div
            id="more-pages"
            role="menu"
            aria-label="More pages"
            className="animate-rise fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom)+0.5rem)] z-30 grid grid-cols-3 gap-1.5 rounded-[26px] border border-paper-700 bg-paper-850 p-2 shadow-pop"
          >
            {PHONE_MORE.map((item) => {
              const here = isActive(item, pathname);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  role="menuitem"
                  aria-current={here ? 'page' : undefined}
                  onClick={() => setOpen(false)}
                  className={cx(
                    'relative flex h-[76px] flex-col items-center justify-center gap-2 rounded-[18px] text-[12.5px] font-medium active:bg-paper-700',
                    here ? 'bg-iris text-iris-ink' : 'bg-paper-750 text-ink-200',
                  )}
                >
                  <item.Icon size={19} className={here ? 'text-brand' : 'text-ink-400'} />
                  {item.label}
                  {item === REFUNDS && <WaitingBadge className="absolute top-2 right-2 !ring-paper-750" />}
                </Link>
              );
            })}
          </div>
        </>
      )}
      <nav
        aria-label="Main"
        className="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+0.5rem)] z-30 grid grid-cols-5 rounded-[24px] border border-paper-700/80 bg-paper-850/92 px-1 shadow-pop backdrop-blur-xl"
      >
        {PHONE_TABS.map((item) => {
          const active = isActive(item, pathname) && !open;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={isActive(item, pathname) ? 'page' : undefined}
              onClick={() => setOpen(false)}
              className={TAB}
            >
              <TabFace Icon={item.Icon} label={item.label} active={active} />
            </Link>
          );
        })}
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls="more-pages"
          className={TAB}
        >
          <TabFace Icon={MoreIcon} label="More" active={open || inMore} />
        </button>
      </nav>
    </div>
  );
}

export function AppPhoneBar() {
  return <PhoneBar pathname={usePathname()} />;
}

export function AppPhoneBarFallback() {
  return <PhoneBar pathname={null} />;
}
