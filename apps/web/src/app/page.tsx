import Link from 'next/link';
import { Footer } from '@/components/layout/Footer';
import { HeroChart } from '@/components/landing/HeroChart';
import { LiveStats } from '@/components/landing/LiveStats';
import { HowItWorks, PoolFlow, StraightTalk } from '@/components/landing/Sections';
import { Tiers } from '@/components/landing/Tiers';
import { TokenSection } from '@/components/landing/TokenSection';
import { buttonClass } from '@/components/ui/Button';

export default function Home() {
  return (
    <>
      <main>
        <section className="relative overflow-hidden">
          {/* backdrop: a soft lime bloom over a faint grid */}
          <div className="grid-bg pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_70%_60%_at_50%_0%,black,transparent)]" />
          <div
            className="pointer-events-none absolute -top-40 right-[-10%] h-[520px] w-[720px] rounded-full opacity-60 blur-3xl"
            style={{ background: 'radial-gradient(closest-side, rgb(200 255 46 / 0.16), transparent)' }}
          />

          <div className="relative mx-auto grid max-w-6xl gap-14 px-5 pt-16 pb-20 lg:grid-cols-[1.05fr_1fr] lg:items-center lg:pt-24 lg:pb-28">
            <div>
              <div className="eyebrow flex items-center gap-2 text-fog-400">
                <span className="h-1.5 w-1.5 rounded-full bg-lime" />
                Perps on Hyperliquid · protected by $PARRY
              </div>
              <h1 className="display mt-6 text-[clamp(3rem,8.5vw,6.25rem)] text-fog-100">
                Get hit.
                <br />
                <span className="text-lime italic">Don&rsquo;t get wiped.</span>
              </h1>
              <p className="mt-7 max-w-xl text-lg leading-relaxed text-fog-300">
                Trade perps on Hyperliquid&rsquo;s order book. Hold $PARRY, and when a position runs
                out of room a fee-funded pool adds margin before the liquidation engine gets there.
                If it gets there anyway, you join the refund queue.
              </p>
              <div className="mt-9 flex flex-wrap items-center gap-3">
                <Link href="/trade" className={buttonClass('primary', 'lg')}>
                  Start trading
                </Link>
                <a href="#how" className={buttonClass('secondary', 'lg')}>
                  See how it works
                </a>
              </div>
              <p className="mt-6 text-[13px] text-fog-500">
                Covers positions opened here or on Hyperliquid directly. Same wallet, no sign-up.
              </p>
            </div>

            <div className="animate-rise lg:pl-4">
              <HeroChart />
            </div>
          </div>
        </section>

        <LiveStats />
        <HowItWorks />
        <PoolFlow />
        <Tiers />
        <TokenSection />
        <StraightTalk />

        <section className="border-t border-ink-700">
          <div className="mx-auto flex max-w-6xl flex-col items-start gap-8 px-5 py-20 md:flex-row md:items-center md:justify-between">
            <h2 className="display max-w-xl text-4xl text-fog-100 sm:text-5xl">
              Take the trade. <span className="text-lime italic">Keep the position.</span>
            </h2>
            <div className="flex flex-wrap gap-3">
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
