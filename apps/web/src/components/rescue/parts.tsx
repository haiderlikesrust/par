import Link from 'next/link';
import type { ReactNode } from 'react';
import { ArrowUpRight } from '@/components/ui/icons';
import { explorerTx } from '@/lib/env';
import { cx, shortAddr } from '@/lib/format';

/*
 * Small pieces the safety-net pages (Rescue, Refunds, Payments) share.
 */

/** The keeper's mode note (demo data, dry run, offline) as a small butter tile under the title. */
export const MODE_NOTE =
  'mb-4 w-fit max-w-full rounded-[16px] bg-butter px-4 py-2.5 text-[13px] leading-snug text-butter-ink sm:mb-5';

/** A round badge for a tinted tile: a white wash under the tint's own ink. */
export function TintBadge({
  children,
  ink,
  size = 'md',
  className,
}: {
  children: ReactNode;
  /** The tint's ink class, e.g. `text-iris-ink`. */
  ink: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const box = size === 'sm' ? 'h-7 w-7' : size === 'lg' ? 'h-12 w-12' : 'h-9 w-9';
  return (
    <span className={cx('inline-flex shrink-0 items-center justify-center rounded-full bg-white/70 dark:bg-white/[0.07]', box, ink, className)}>
      {children}
    </span>
  );
}

/** A soft chip for a tinted tile, where a coloured pill would melt into the tint. */
export function TintChip({ children, ink, dot }: { children: ReactNode; ink: string; dot?: boolean }) {
  return (
    <span
      className={cx(
        'inline-flex h-[22px] items-center gap-1.5 rounded-full bg-white/70 dark:bg-white/[0.07] px-2.5 text-[11.5px] leading-none font-medium whitespace-nowrap',
        ink,
      )}
    >
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

/** A wallet, shortened, linking to its public page. `quiet` for one inside a line of small print. */
export function WalletLink({ address, quiet, className }: { address: string; quiet?: boolean; className?: string }) {
  return (
    <Link
      href={`/u/${encodeURIComponent(address)}`}
      className={cx(
        'num underline decoration-transparent underline-offset-4 hover:decoration-paper-500',
        quiet ? 'text-ink-300' : 'font-medium text-ink-100',
        className,
      )}
      title="See this wallet’s trades and cover"
    >
      {shortAddr(address, 4, 4)}
    </Link>
  );
}

/** A Solana transaction, shortened, opening on an explorer. A dash where there is none. */
export function TxLink({ sig, label, className }: { sig: string | null; label?: ReactNode; className?: string }) {
  if (!sig) return <span className={cx('text-ink-500', className)}>{label ?? '—'}</span>;
  return (
    <a
      href={explorerTx(sig)}
      target="_blank"
      rel="noreferrer"
      className={cx('num inline-flex items-center gap-1 whitespace-nowrap text-ink-500 transition-colors hover:text-ink-100', className)}
      title="Open the transaction on a Solana explorer"
    >
      {label ?? shortAddr(sig, 4, 4)}
      <ArrowUpRight size={11} />
    </a>
  );
}

/** A figure written short on a phone, where a half-width tile has no room for every digit, and in full above that. */
export function Fit({ full, short }: { full: string; short: string }) {
  if (full === short) return <>{full}</>;
  return (
    <>
      {/* Short on a phone, and where four tiles share half a laptop screen; whole everywhere else. */}
      <span className="sm:max-lg:hidden xl:hidden">{short}</span>
      <span className="max-sm:hidden lg:max-xl:hidden">{full}</span>
    </>
  );
}

/** Rows standing in for a list while it loads. */
export function RowSkeletons({ count = 5 }: { count?: number }) {
  return (
    <div className="space-y-1 p-1" aria-busy="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-3 py-2.5">
          <span className="block h-9 w-9 shrink-0 animate-pulse-soft rounded-full bg-paper-750" />
          <span className="block h-4 flex-1 animate-pulse-soft rounded-full bg-paper-750" />
          <span className="block h-4 w-16 animate-pulse-soft rounded-full bg-paper-750" />
        </div>
      ))}
    </div>
  );
}
