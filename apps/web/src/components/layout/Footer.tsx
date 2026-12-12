import Link from 'next/link';
import { BRAND } from '@app/shared';
import { Logo } from '@/components/brand/Logo';
import { XIcon } from '@/components/ui/icons';
import { StatusLine } from './StatusLine';
import { METEORA_URL, ORDERLY_URL, SOLANA_URL, X_HANDLE, X_URL } from '@/lib/env';

const link = 'text-chalk-400 transition-colors hover:text-chalk-100';

export function Footer() {
  return (
    <footer className="relative border-t border-deep-700/70 bg-deep-950">
      <div className="mx-auto grid max-w-6xl gap-10 px-5 pt-14 pb-12 sm:grid-cols-[1.5fr_1fr_1fr]">
        <div>
          <Logo size={22} />
          <div className="morse mt-6 text-signal" role="img" aria-label="S O S in morse code" />
          <p className="mt-6 max-w-sm text-[13px] leading-relaxed text-chalk-500">
            {BRAND.name} is an interface to Orderly and a holder-funded pool. Rescues are best-effort and refunds
            are paid as fees arrive; neither is guaranteed. Perpetuals at high leverage are very high risk and you
            can lose your entire margin.
          </p>
        </div>

        <nav aria-label="Product" className="flex flex-col gap-2.5 text-[13px]">
          <span className="eyebrow mb-1">Product</span>
          <Link href="/trade" className={link}>Trade</Link>
          <Link href="/radar" className={link}>Radar</Link>
          <Link href="/rescue" className={link}>Rescue</Link>
          <Link href="/queue" className={link}>Refund queue</Link>
          <Link href="/me" className={link}>My {BRAND.name}</Link>
          <Link href="/proof" className={link}>Proof</Link>
          <Link href="/leaders" className={link}>Leaderboard</Link>
          <Link href="/docs" className={link}>Docs</Link>
        </nav>

        <nav aria-label="Elsewhere" className="flex flex-col gap-2.5 text-[13px]">
          <span className="eyebrow mb-1">Built on</span>
          <a href={ORDERLY_URL} target="_blank" rel="noreferrer" className={link}>Orderly</a>
          <a href={METEORA_URL} target="_blank" rel="noreferrer" className={link}>Meteora</a>
          <a href={SOLANA_URL} target="_blank" rel="noreferrer" className={link}>Solana</a>
          {X_URL && X_HANDLE && (
            <>
              <span className="eyebrow mt-4 mb-1">Follow</span>
              <a href={X_URL} target="_blank" rel="noreferrer" className={`${link} inline-flex items-center gap-2`}>
                <XIcon size={12} />
                {X_HANDLE}
              </a>
            </>
          )}
        </nav>
      </div>

      <div className="hairline mx-auto max-w-6xl" aria-hidden="true" />
      {/* Whether the keeper is running, on every page: nobody should have to go looking for it. */}
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 pt-4">
        <StatusLine className="!text-xs" />
        <Link href="/proof" className="shrink-0 text-xs text-chalk-400 underline decoration-deep-500 underline-offset-4 hover:text-chalk-100 hover:decoration-signal">
          See every payment
        </Link>
      </div>
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-1 px-5 py-4 text-xs text-chalk-500">
        <span>{BRAND.name} · {BRAND.cashtag}</span>
        <span>Not advice · Trade what you can lose</span>
      </div>
    </footer>
  );
}
