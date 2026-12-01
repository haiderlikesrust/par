import Link from 'next/link';
import { Logo } from '@/components/brand/Logo';
import { XIcon } from '@/components/ui/icons';
import { HL_APP_URL, MONTRA_URL, X_HANDLE, X_URL } from '@/lib/env';

export function Footer() {
  const link = 'text-fog-400 hover:text-fog-100 transition-colors';
  return (
    <footer className="relative overflow-hidden border-t border-ink-700 bg-ink-950">
      <div className="hairline-lime absolute inset-x-0 top-0 opacity-60" aria-hidden="true" />
      <div className="mx-auto grid max-w-6xl gap-10 px-5 pt-14 pb-10 sm:grid-cols-[1.4fr_1fr_1fr]">
        <div>
          <Logo size={22} />
          <p className="mt-4 max-w-sm text-[13px] leading-relaxed text-fog-500">
            Parry is an interface to Hyperliquid and a holder-funded protection pool. Rescues are
            best-effort and refunds are paid as fees arrive; neither is guaranteed. Perpetuals are
            high risk and you can lose your entire margin.
          </p>
        </div>
        <nav aria-label="Product" className="flex flex-col gap-2.5 text-[13px]">
          <span className="eyebrow mb-1">Product</span>
          <Link href="/trade" className={link}>Trade</Link>
          <Link href="/shield" className={link}>Shield</Link>
          <Link href="/queue" className={link}>Refund queue</Link>
          <Link href="/docs" className={link}>Docs</Link>
        </nav>
        <nav aria-label="Elsewhere" className="flex flex-col gap-2.5 text-[13px]">
          <span className="eyebrow mb-1">Built on</span>
          <a href={HL_APP_URL} target="_blank" rel="noreferrer" className={link}>Hyperliquid</a>
          <a href={MONTRA_URL} target="_blank" rel="noreferrer" className={link}>Montra on Elysium</a>
          <span className="eyebrow mt-4 mb-1">Follow</span>
          <a href={X_URL} target="_blank" rel="noreferrer" className={`${link} inline-flex items-center gap-2`}>
            <XIcon size={12} />
            {X_HANDLE}
          </a>
        </nav>
      </div>
      {/* the name, drawn in outline and cut off by the bottom of the page */}
      <div
        aria-hidden="true"
        className="display pointer-events-none mx-auto -mb-[0.2em] max-w-6xl px-5 text-center text-[clamp(4.5rem,21vw,17rem)] leading-[0.82] text-transparent italic select-none [-webkit-text-stroke:1px_rgb(255_255_255/0.08)]"
      >
        PARRY
      </div>
    </footer>
  );
}
