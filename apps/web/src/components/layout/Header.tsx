import Link from 'next/link';
import { Suspense } from 'react';
import { Logo } from '@/components/brand/Logo';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { BuyLink, PoolPill } from './HeaderWidgets';
import { ModeBadge } from './ModeBadge';
import { MobileTabBar, MobileTabBarFallback, NavLinks, NavLinksFallback } from './NavLinks';

export function Header() {
  return (
    <>
      {/* 60px tall, border included; the terminal's height is computed from the same figure. */}
      <header className="sticky top-0 z-30 h-15 border-b border-ink-700 bg-ink-900/80 backdrop-blur-xl">
        {/* a hairline of lime light along the top edge */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-lime/35 to-transparent"
        />
        <div className="flex h-full items-stretch px-4 sm:px-5">
          <Link href="/" aria-label="Parry home" className="flex shrink-0 items-center pr-5 lg:pr-8">
            <Logo size={21} />
          </Link>

          {/* Reading the path suspends on routes with dynamic params, so it sits in its own boundary. */}
          <Suspense fallback={<NavLinksFallback />}>
            <NavLinks />
          </Suspense>

          <div className="ml-auto flex items-center gap-2 sm:gap-2.5">
            <PoolPill />
            <ModeBadge />
            <BuyLink />
            <ConnectButton />
          </div>
        </div>
      </header>

      {/* On phones the navigation moves to the thumb. */}
      <Suspense fallback={<MobileTabBarFallback />}>
        <MobileTabBar />
      </Suspense>
    </>
  );
}
