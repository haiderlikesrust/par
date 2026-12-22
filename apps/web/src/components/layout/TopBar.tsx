'use client';

import Link from 'next/link';
import { useEffect, useRef } from 'react';
import { BRAND } from '@app/shared';
import { Logo } from '@/components/brand/Logo';
import { HeaderSearch } from '@/components/explorer/HeaderSearch';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { PoolReadout } from './HeaderWidgets';
import { ModeBadge } from './ModeBadge';
import { ThemeToggle } from './ThemeToggle';

/**
 * The bar across the top of the app's content, beside the rail: search on the
 * left, the pool and the wallet on the right. 60px tall; the trading screen
 * computes its height from the same figure. It sits on the page with nothing
 * under it until the page scrolls beneath it, then a hairline and a blur keep
 * what passes behind it out of the way.
 */
export function TopBar() {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Written straight to the element: the bar's content has no reason to render again on scroll.
    const sync = () => {
      el.dataset.scrolled = window.scrollY > 4 ? 'true' : 'false';
    };
    sync();
    window.addEventListener('scroll', sync, { passive: true });
    return () => window.removeEventListener('scroll', sync);
  }, []);

  return (
    <header
      ref={ref}
      className="sticky top-0 z-30 flex h-15 shrink-0 items-center gap-2 border-b border-transparent bg-paper-900/80 px-3 backdrop-blur-xl transition-colors duration-300 data-[scrolled=true]:border-paper-700/80 sm:gap-3 sm:px-5 lg:px-6"
    >
      {/* On a phone there is no rail, so the name sits here. */}
      <Link href="/" aria-label={`${BRAND.name} home`} className="flex h-10 shrink-0 items-center pl-1 md:hidden">
        <Logo size={17} />
      </Link>

      <HeaderSearch variant="field" className="hidden md:flex" />

      <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
        <ModeBadge />
        <PoolReadout />
        <HeaderSearch className="md:hidden" />
        <ThemeToggle />
        <ConnectButton pill size="md" />
      </div>
    </header>
  );
}
