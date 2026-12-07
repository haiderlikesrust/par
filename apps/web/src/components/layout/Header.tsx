import Link from 'next/link';
import { Suspense } from 'react';
import { BRAND } from '@app/shared';
import { Logo } from '@/components/brand/Logo';
import { XIcon } from '@/components/ui/icons';
import { X_HANDLE, X_URL } from '@/lib/env';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { HeaderFrame } from './HeaderFrame';
import { BuyLink, PoolReadout } from './HeaderWidgets';
import { ModeBadge } from './ModeBadge';
import { MobileTabBar, MobileTabBarFallback, NavLinks, NavLinksFallback } from './NavLinks';

/**
 * The top bar, in three parts: who we are (and what mode the site is in), the
 * pages in one group in the middle, and what the pool and the wallet are doing.
 *
 * The two sides share the space left over equally, so the pages sit in the
 * middle of the screen. What shows on each side at each width is chosen to fit
 * its half; if a side ever outgrows it, the middle gives way instead of
 * anything overlapping.
 */
export function Header() {
  return (
    <>
      <HeaderFrame>
        <div className="flex h-full items-center justify-between gap-3 px-4 sm:px-6 md:grid md:grid-cols-[1fr_auto_1fr]">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href="/"
              aria-label={`${BRAND.name} home`}
              className="flex h-9 shrink-0 items-center rounded-sm"
            >
              <Logo size={20} />
            </Link>
            <ModeBadge />
          </div>

          {/* Reading the path suspends on routes with dynamic params, so it sits in its own boundary. */}
          <Suspense fallback={<NavLinksFallback />}>
            <NavLinks />
          </Suspense>

          <div className="flex items-center justify-end gap-2">
            <PoolReadout />
            {X_URL && X_HANDLE && (
              <a
                href={X_URL}
                target="_blank"
                rel="noreferrer"
                aria-label={`${BRAND.name} on X (${X_HANDLE})`}
                title={`${X_HANDLE} on X`}
                className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-full border border-deep-700/80 bg-deep-850/60 text-chalk-300 transition-colors hover:border-deep-600 hover:text-chalk-100 min-[1440px]:flex"
              >
                <XIcon size={14} />
              </a>
            )}
            <BuyLink />
            <ConnectButton pill />
          </div>
        </div>
      </HeaderFrame>

      {/* On phones the navigation moves to the thumb. */}
      <Suspense fallback={<MobileTabBarFallback />}>
        <MobileTabBar />
      </Suspense>
    </>
  );
}
