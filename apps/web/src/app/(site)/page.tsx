import Link from 'next/link';
import { BRAND } from '@app/shared';
import { LogoGlyph } from '@/components/brand/Logo';
import { FinePrint } from '@/components/landing/FinePrint';
import { HeroArt } from '@/components/landing/HeroArt';
import { Inside } from '@/components/landing/Inside';
import { SafetyNet } from '@/components/landing/SafetyNet';
import { Tiers } from '@/components/landing/Tiers';
import { TokenSection } from '@/components/landing/TokenSection';
import { buttonClass } from '@/components/ui/Button';

const FACTS = ['Your keys stay yours', 'USDC margin', 'No sign-up'];

function Arrow() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 8h10m-4-4 4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function Home() {
  return (
    <>
      {/* The hero: what it is on the left, the picture of it on the right. */}
      <section className="mx-auto grid max-w-[1180px] items-center gap-10 px-4 pt-10 sm:px-6 sm:pt-16 lg:grid-cols-[1fr_1.08fr] lg:gap-14 lg:pt-20">
        <div className="animate-rise">
          <h1 className="text-[44px] leading-[1.04] font-semibold tracking-[-0.045em] text-balance text-ink-100 sm:text-[60px] lg:text-[68px]">
            {BRAND.tagline}
          </h1>
          <p className="mt-6 max-w-[34rem] text-[17px] leading-relaxed text-pretty text-ink-400">
            Trade perpetual futures from your Solana wallet. Hold {BRAND.cashtag} and a pool paid for by trading fees
            can add margin before you are liquidated, or pay you back later when it can&rsquo;t.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Link href="/trade" className={buttonClass('primary', 'lg')}>
              Start trading
              <Arrow />
            </Link>
            <Link href="#how" className={buttonClass('secondary', 'lg')}>
              How it works
            </Link>
          </div>
          <ul className="mt-8 flex flex-wrap gap-2">
            {FACTS.map((f) => (
              <li key={f} className="inline-flex h-8 items-center gap-1.5 rounded-full bg-paper-750 px-3 text-[12.5px] font-medium text-ink-300">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" className="text-up" aria-hidden="true">
                  <path d="M3 8.5 6.5 12 13 4.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {f}
              </li>
            ))}
          </ul>
        </div>
        <HeroArt />
      </section>

      <SafetyNet />
      <Inside />
      <Tiers />
      <TokenSection />
      <FinePrint />

      {/* The way in, once more, at the end. */}
      <section className="mx-auto max-w-[1180px] px-4 pt-20 sm:px-6 sm:pt-28">
        <div
          className="reveal relative isolate flex flex-col items-start gap-8 overflow-hidden rounded-[32px] bg-iris px-7 py-12 sm:flex-row sm:items-center sm:justify-between sm:px-12 sm:py-14"
          style={{ backgroundImage: 'radial-gradient(60% 120% at 100% 100%, rgb(252 237 226 / 0.95), transparent 70%)' }}
        >
          <LogoGlyph
            className="pointer-events-none absolute -right-8 -bottom-20 -z-10 text-brand/10"
            style={{ width: 300, height: 300 }}
          />
          <div className="max-w-xl">
            <h2 className="text-[30px] leading-[1.12] font-semibold tracking-[-0.03em] text-ink-100 sm:text-[40px]">
              Ready when you are.
            </h2>
            <p className="mt-3 text-[15px] leading-relaxed text-ink-400">
              Connect a Solana wallet, deposit USDC and trade. Rescues are best-effort and refunds are paid as fees arrive.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link href="/trade" className={buttonClass('primary', 'lg')}>
              Start trading
              <Arrow />
            </Link>
            <Link href="/rescue" className={buttonClass('secondary', 'lg')}>
              Check my cover
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
