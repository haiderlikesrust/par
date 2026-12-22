'use client';

import Link from 'next/link';
import { BRAND, type WalletResponse } from '@app/shared';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Meter } from '@/components/ui/tiles';
import { nextTier, tierGain } from '@/lib/cover';
import { cx, fmtCompact, fmtUsd } from '@/lib/format';
import { useToken } from '@/lib/keeper';

/**
 * How far a wallet's bag is from the next tier, what is missing, and what the
 * next tier adds. Shows nothing at the top tier, before the token is live,
 * and while cover is suspended: more tokens change nothing then.
 */
export function NextTier({
  wallet,
  className,
  onNavigate,
}: {
  wallet: WalletResponse;
  className?: string;
  /** Called when a link in it is followed, so a menu around it can close. */
  onNavigate?: () => void;
}) {
  const { data: token } = useToken();
  if (!token || wallet.reason === 'NOT_LAUNCHED' || wallet.status === 'suspended' || wallet.status === 'unknown') return null;
  const step = nextTier(token.tiers, wallet.bag.tokens);
  if (!step) return null;
  const buyUrl = token.configured ? token.buyUrl : null;

  return (
    <div className={className}>
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span className="font-medium text-ink-100">Next tier: {step.tier.name}</span>
        <span className="num text-[12px] text-ink-500">
          {fmtCompact(wallet.bag.tokens)} of {fmtCompact(step.needTokens)}
        </span>
      </div>
      <Meter className="mt-2.5" value={step.progress} label={`Progress to ${step.tier.name}`} />
      <p className="mt-2.5 text-[12.5px] leading-relaxed text-ink-400">
        Hold{' '}
        <span className="num font-medium text-ink-100">
          {fmtCompact(step.moreTokens)} more {BRAND.ticker}
        </span>
        {step.moreUsd != null && <span className="num"> (about {fmtUsd(step.moreUsd, { decimals: 0 })})</span>} for {tierGain(step)}.
      </p>
      <div className="mt-3 flex items-center gap-1.5">
        {buyUrl && (
          <a href={buyUrl} target="_blank" rel="noreferrer" className={cx(buttonClass('primary', 'sm'), '!gap-1')} onClick={onNavigate}>
            Buy {BRAND.cashtag}
            <ArrowUpRight size={12} />
          </a>
        )}
        <Link href="/#tiers" className={buttonClass(buyUrl ? 'ghost' : 'secondary', 'sm')} onClick={onNavigate}>
          Compare tiers
        </Link>
      </div>
    </div>
  );
}
