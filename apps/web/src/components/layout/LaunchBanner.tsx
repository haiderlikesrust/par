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
    <div role="status" className={cx('px-3 pt-2 sm:px-5 lg:px-6', terminal && 'lg:hidden')}>
      <div className="mx-auto flex max-w-[1180px] flex-wrap items-center gap-x-3 gap-y-1 rounded-[18px] bg-butter px-4 py-2.5 text-[13px] leading-relaxed sm:px-5">
        <span className="inline-flex items-center gap-2 font-semibold text-butter-ink">
          <span aria-hidden="true" className="h-2 w-2 animate-pulse-soft rounded-full bg-butter-ink" />
          {BRAND.cashtag} has not launched yet
        </span>
        {/* On a phone the link sits beside the heading and the sentence takes the row below. */}
        <span className="order-last w-full text-ink-300 sm:order-none sm:w-auto">
          There is no token to buy and no cover yet. The pool, the tiers and refunds start when it goes live.
        </span>
        {X_URL && X_HANDLE && (
          <a
            href={X_URL}
            target="_blank"
            rel="noreferrer"
            aria-label={`Launch news on X, ${X_HANDLE}`}
            className="ml-auto inline-flex items-center gap-1.5 text-ink-100 underline decoration-ink-500 underline-offset-4 hover:text-brand-400 hover:decoration-brand sm:ml-0"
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
