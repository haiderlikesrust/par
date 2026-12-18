import Link from 'next/link';
import { BRAND } from '@app/shared';
import { StatusLine } from './StatusLine';

/**
 * The foot of an app page: one quiet line. The rail already lists every page,
 * so this only says whether the keeper is running and repeats the small print.
 */
export function Footer() {
  return (
    <footer className="mt-auto px-4 pb-6 sm:px-6 lg:px-8">
      <div className="mx-auto flex max-w-[1180px] flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-paper-700/80 pt-5 text-xs text-ink-500">
        <StatusLine className="!text-xs" />
        <span>
          {BRAND.name} · Rescues are best-effort ·{' '}
          <Link href="/proof" className="underline decoration-paper-500 underline-offset-4 hover:text-ink-100">
            Every payment
          </Link>
        </span>
      </div>
    </footer>
  );
}
