import Link from 'next/link';
import { Footer } from '@/components/layout/Footer';
import { HeroChart } from '@/components/landing/HeroChart';
import { LiveStats } from '@/components/landing/LiveStats';
import { MarketTicker } from '@/components/landing/MarketTicker';
import { HowItWorks, PoolFlow, StraightTalk } from '@/components/landing/Sections';
import { Tiers } from '@/components/landing/Tiers';
import { TokenSection } from '@/components/landing/TokenSection';
import { buttonClass } from '@/components/ui/Button';

const PROMISES = ['Your keys stay yours', 'Works on Hyperliquid directly too', 'No sign-up'];

export default function Home() {
  return (
    <>
      <main>
        <section className="relative overflow-hidden">
          {/* backdrop: two soft lime blooms over a faint grid */}
          <div className="grid-bg pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_70%_60%_at_50%_0%,black,transparent)]" />
          <div
            className="pointer-events-none absolute -top-40 right-[-10%] h-[520px] w-[720px] rounded-full opacity-60 blur-3xl"
            style={{ background: 'radial-gradient(closest-side, rgb(200 255 46 / 0.16), transparent)' }}
          />
          <div
            className="pointer-events-none absolute bottom-[-220px] left-[-12%] h-[420px] w-[620px] rounded-full opacity-50 blur-3xl"
            style={{ background: 'radial-gradient(closest-side, rgb(200 255 46 / 0.08), transparent)' }}
          />

          <div className="relative mx-auto grid max-w-6xl gap-14 px-5 pt-16 pb-20 lg:grid-cols-[1.05fr_1fr] lg:items-center lg:pt-24 lg:pb-28">
            <div>
              <h1 className="display text-[clamp(3rem,8.5vw,6.25rem)] text-fog-100">
                Get hit.
                <br />
                <span className="text-lime italic [text-shadow:0_0_60px_rgb(200_255_46/0.28)]">Don&rsquo;t get wiped.</span>
              </h1>
              <p className="mt-7 max-w-xl text-lg leading-relaxed text-pretty text-fog-300">
                Trade perps on Hyperliquid&rsquo;s order book. Hold $PARRY, and when a position runs
                out of room a fee-funded pool adds margin before the liquidation engine gets there.
                If it gets there anyway, you join the refund queue.
              </p>
              <div className="mt-9 flex flex-wrap items-center gap-3">
                <Link href="/trade" className={buttonClass('primary', 'lg')}>
                  Start trading
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M3 8h10m-4-4 4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </Link>
                <a href="#how" className={buttonClass('secondary', 'lg')}>
                  See how it works
                </a>
              </div>
              <ul className="mt-7 flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-fog-400">
                {PROMISES.map((p) => (
                  <li key={p} className="inline-flex items-center gap-1.5">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-lime" aria-hidden="true">
                      <path d="M3 8.5 6.5 12 13 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {p}
                  </li>
                ))}
              </ul>
            </div>

            <div className="animate-rise relative lg:pl-4">
              {/* the card throws a little light on the page behind it */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -inset-8 opacity-80 blur-2xl"
                style={{ background: 'radial-gradient(55% 50% at 58% 58%, rgb(200 255 46 / 0.16), transparent)' }}
              />
              <div className="relative">
                <HeroChart />
              </div>
              <p className="relative mt-3 text-center text-[11px] text-fog-500">
                A drawing of one rescue, not a live account.
              </p>
            </div>
          </div>
        </section>

        <MarketTicker />
        <LiveStats />
        <HowItWorks />
        <PoolFlow />
        <Tiers />
        <TokenSection />
        <StraightTalk />

        <section className="mx-auto max-w-6xl px-5 pb-24">
          <div className="reveal relative overflow-hidden rounded-xl border border-ink-600 bg-ink-850 px-6 py-16 text-center shadow-pop sm:px-12 sm:py-20">
            <div className="grid-bg pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_75%_90%_at_50%_100%,black,transparent)]" />
            <div
              className="pointer-events-none absolute -bottom-52 left-1/2 h-[420px] w-[820px] max-w-none -translate-x-1/2 rounded-full blur-3xl"
              style={{ background: 'radial-gradient(closest-side, rgb(200 255 46 / 0.2), transparent)' }}
            />
            <div className="hairline-lime absolute inset-x-0 top-0" />
            <h2 className="display relative mx-auto max-w-3xl text-4xl text-fog-100 sm:text-6xl">
              Take the trade. <span className="text-lime italic">Keep the position.</span>
            </h2>
            <p className="relative mx-auto mt-5 max-w-lg text-[15px] leading-relaxed text-fog-400">
              Rescues are best-effort and refunds are paid as fees arrive. Neither is guaranteed.
            </p>
            <div className="relative mt-9 flex flex-wrap justify-center gap-3">
              <Link href="/trade" className={buttonClass('primary', 'lg')}>
                Open the terminal
              </Link>
              <Link href="/queue" className={buttonClass('secondary', 'lg')}>
                View the queue
              </Link>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
