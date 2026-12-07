import Link from 'next/link';
import { BRAND } from '@app/shared';
import { Footer } from '@/components/layout/Footer';
import { LiveStats } from '@/components/landing/LiveStats';
import { MarketTicker } from '@/components/landing/MarketTicker';
import { ReachExplainer } from '@/components/landing/ReachExplainer';
import { RescueStory } from '@/components/landing/RescueStory';
import { HowItWorks, PoolFlow, StraightTalk } from '@/components/landing/Sections';
import { Tiers } from '@/components/landing/Tiers';
import { TokenSection } from '@/components/landing/TokenSection';
import { buttonClass } from '@/components/ui/Button';

const FACTS = ['Your keys stay yours', 'Solana wallet, USDC margin', 'No sign-up'];

export default function Home() {
  return (
    <>
      <main>
        <section className="relative overflow-hidden">
          {/* backdrop: one soft bloom of signal light behind the example */}
          <div
            className="pointer-events-none absolute -top-32 right-[-8%] h-[640px] w-[760px] rounded-full opacity-60 blur-3xl"
            style={{ background: 'radial-gradient(closest-side, rgb(255 90 31 / 0.1), transparent)' }}
          />

          <div className="relative mx-auto grid max-w-6xl gap-12 px-5 pt-14 pb-20 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)] lg:items-center lg:gap-10 lg:pt-20 lg:pb-24">
            {/* The headline is sized from this column, so each of its two lines always fits on one. */}
            <div className="@container">
              <div className="eyebrow flex flex-col items-start gap-3 text-chalk-400 sm:flex-row sm:items-center">
                <span className="morse text-signal" role="img" aria-label="S O S in morse code" />
                <span>Perps on Orderly · Solana</span>
              </div>
              <h1 className="display mt-7 text-[min(14.5cqw,5.25rem)] whitespace-nowrap text-chalk-100">
                Trade at 100×.
                <br />
                <span className="text-signal">Call {BRAND.name}.</span>
              </h1>
              <p className="mt-7 max-w-xl text-lg leading-relaxed text-pretty text-chalk-300">
                Perps on Orderly&rsquo;s order book, straight from your Solana wallet. Hold {BRAND.cashtag} and a
                fee-funded pool watches your position: it adds margin before a liquidation where there is room,
                and queues a refund where there is not.
              </p>
              <div className="mt-9 flex flex-wrap items-center gap-3">
                <Link href="/trade" className={buttonClass('primary', 'lg')}>
                  Open the terminal
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M3 8h10m-4-4 4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </Link>
                <a href="#leverage" className={buttonClass('secondary', 'lg')}>
                  Rescue or refund?
                </a>
              </div>
              <ul className="mt-7 flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-chalk-400">
                {FACTS.map((p) => (
                  <li key={p} className="inline-flex items-center gap-1.5">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-up" aria-hidden="true">
                      <path d="M3 8.5 6.5 12 13 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {p}
                  </li>
                ))}
              </ul>
            </div>

            <div className="animate-rise relative mx-auto w-full max-w-[520px] lg:max-w-none">
              <RescueStory />
            </div>
          </div>
        </section>

        <MarketTicker />
        <LiveStats />
        <HowItWorks />
        <ReachExplainer />
        <PoolFlow />
        <Tiers />
        <TokenSection />
        <StraightTalk />

        <section className="mx-auto max-w-6xl px-5 pb-24">
          <div className="reveal plate relative overflow-hidden px-6 py-16 text-center sm:px-12 sm:py-20">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-52 left-1/2 h-[420px] w-[820px] max-w-none -translate-x-1/2 rounded-full blur-3xl"
              style={{ background: 'radial-gradient(closest-side, rgb(255 90 31 / 0.13), transparent)' }}
            />
            <div className="morse relative mx-auto text-signal" aria-hidden="true" />
            <h2 className="display relative mx-auto mt-8 max-w-3xl text-[2rem] text-chalk-100 sm:text-6xl">
              Take the trade.
              <span className="block text-signal">We keep the watch.</span>
            </h2>
            <p className="relative mx-auto mt-6 max-w-lg text-[15px] leading-relaxed text-chalk-400">
              Rescues are best-effort and refunds are paid as fees arrive. Neither is guaranteed.
            </p>
            <div className="relative mt-9 flex flex-wrap justify-center gap-3">
              <Link href="/trade" className={buttonClass('primary', 'lg')}>
                Open the terminal
              </Link>
              <Link href="/radar" className={buttonClass('secondary', 'lg')}>
                Watch the radar
              </Link>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
