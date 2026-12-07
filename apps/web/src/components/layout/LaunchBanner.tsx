'use client';

import { usePathname } from 'next/navigation';
import { BRAND } from '@app/shared';
import { XIcon } from '@/components/ui/icons';
import { X_HANDLE, X_URL } from '@/lib/env';
import { cx } from '@/lib/format';
import { usePrelaunch } from '@/lib/keeper';

/**
 * Shown on every page until the token has an address: the site is real, the
 * figures are real, and there is nothing to buy or be covered by yet.
 */
export function LaunchBanner() {
  const prelaunch = usePrelaunch();
  const path = usePathname();
  if (!prelaunch) return null;
  // The desktop terminal fills the screen below the header exactly, so there
  // the header's own label says it instead.
  const terminal = path.startsWith('/trade');

  return (
    <div role="status" className={cx('border-b border-warn/25 bg-warn-900', terminal && 'lg:hidden')}>
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-[13px] leading-relaxed">
        <span className="inline-flex items-center gap-2 font-semibold text-warn">
          <span aria-hidden="true" className="h-1.5 w-1.5 animate-blink bg-warn" />
          {BRAND.cashtag} has not launched yet
        </span>
        {/* On a phone the link sits beside the heading and the sentence takes the row below. */}
        <span className="order-last w-full text-chalk-300 sm:order-none sm:w-auto">
          There is no token to buy and no cover yet. The pool, the tiers and refunds start when it goes live.
        </span>
        {X_URL && X_HANDLE && (
          <a
            href={X_URL}
            target="_blank"
            rel="noreferrer"
            aria-label={`Launch news on X, ${X_HANDLE}`}
            className="ml-auto inline-flex items-center gap-1.5 text-chalk-100 underline decoration-chalk-500 underline-offset-4 hover:text-signal-400 hover:decoration-signal sm:ml-0"
          >
            <XIcon size={11} />
            <span className="hidden sm:inline">Launch news on</span>
            {X_HANDLE}
          </a>
        )}
      </div>
    </div>
  );
}
