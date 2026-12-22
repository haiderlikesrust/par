import Link from 'next/link';
import { BRAND } from '@app/shared';
import { Logo } from '@/components/brand/Logo';
import { buttonClass } from '@/components/ui/Button';
import { ThemeToggle } from './ThemeToggle';

const LINKS = [
  { href: '#how', label: 'How it works' },
  { href: '#tiers', label: 'Tiers' },
  { href: '#token', label: 'Token' },
  { href: '/docs', label: 'Docs' },
];

/** The front page's own bar: the name, four plain links, and the way into the app. */
export function SiteHeader() {
  return (
    <header className="sticky top-0 z-30 px-3 pt-3 sm:px-5">
      <div className="mx-auto flex h-14 max-w-[1180px] items-center gap-3 rounded-[22px] border border-paper-700/70 bg-paper-850/80 pr-2 pl-4 shadow-soft backdrop-blur-xl sm:pl-5">
        <Link href="/" aria-label={`${BRAND.name} home`} className="flex h-10 shrink-0 items-center">
          <Logo size={18} />
        </Link>
        <nav aria-label="Front page" className="ml-6 hidden items-center gap-1 md:flex">
          {LINKS.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              className="rounded-full px-3.5 py-2 text-[13.5px] font-medium text-ink-400 transition-colors hover:bg-paper-750 hover:text-ink-100"
            >
              {l.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
          <ThemeToggle />
          <Link href="/rescue" className={`${buttonClass('ghost', 'sm')} max-sm:hidden`}>
            Check my cover
          </Link>
          <Link href="/trade" className={buttonClass('primary', 'sm')}>
            Open app
          </Link>
        </div>
      </div>
    </header>
  );
}
