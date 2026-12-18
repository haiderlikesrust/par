import Link from 'next/link';
import { BRAND } from '@app/shared';
import { Logo } from '@/components/brand/Logo';
import { XIcon } from '@/components/ui/icons';
import { ORDERLY_URL, PUMP_FUN_URL, SOLANA_URL, X_HANDLE, X_URL } from '@/lib/env';
import { StatusLine } from './StatusLine';

const link = 'text-ink-400 transition-colors hover:text-ink-100';

const COLUMNS: { title: string; links: { href: string; label: string; external?: boolean }[] }[] = [
  {
    title: 'App',
    links: [
      { href: '/trade', label: 'Trade' },
      { href: '/radar', label: 'Live positions' },
      { href: '/leaders', label: 'Leaderboard' },
      { href: '/explorer', label: 'Find a trader' },
    ],
  },
  {
    title: 'Safety net',
    links: [
      { href: '/rescue', label: 'Rescue and cover' },
      { href: '/queue', label: 'Refund line' },
      { href: '/proof', label: 'Every payment' },
      { href: '/me', label: 'My account' },
    ],
  },
  {
    title: 'More',
    links: [
      { href: '/docs', label: 'Docs' },
      { href: ORDERLY_URL, label: 'Orderly', external: true },
      { href: PUMP_FUN_URL, label: 'pump.fun', external: true },
      { href: SOLANA_URL, label: 'Solana', external: true },
    ],
  },
];

/** The foot of the front page: the name, where everything is, and the small print. */
export function SiteFooter() {
  return (
    <footer className="px-3 pt-10 pb-6 sm:px-5">
      <div className="mx-auto max-w-[1180px] rounded-tile bg-paper-950/70 px-6 pt-10 pb-6 sm:px-10">
        <div className="grid gap-10 md:grid-cols-[1.5fr_1fr_1fr_1fr]">
          <div>
            <Logo size={19} />
            <p className="mt-4 max-w-xs text-[13px] leading-relaxed text-ink-500">{BRAND.tagline}</p>
            {X_URL && X_HANDLE && (
              <a href={X_URL} target="_blank" rel="noreferrer" className={`${link} mt-5 inline-flex items-center gap-2 text-[13px]`}>
                <XIcon size={12} />
                {X_HANDLE}
              </a>
            )}
          </div>
          {COLUMNS.map((col) => (
            <nav key={col.title} aria-label={col.title} className="flex flex-col gap-2.5 text-[13px]">
              <span className="mb-1 text-[12.5px] font-semibold text-ink-200">{col.title}</span>
              {col.links.map((l) =>
                l.external ? (
                  <a key={l.label} href={l.href} target="_blank" rel="noreferrer" className={link}>
                    {l.label}
                  </a>
                ) : (
                  <Link key={l.label} href={l.href} className={link}>
                    {l.label}
                  </Link>
                ),
              )}
            </nav>
          ))}
        </div>
        <div className="mt-10 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-paper-600/50 pt-5">
          <StatusLine className="!text-xs" />
          <span className="text-xs text-ink-500">Rescues are best-effort · Not advice · Trade what you can lose</span>
        </div>
      </div>
    </footer>
  );
}
