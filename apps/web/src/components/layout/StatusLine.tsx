'use client';

import { cx } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useKeeperHealth, usePrelaunch } from '@/lib/keeper';
import { keeperStatus, type StatusTone } from '@/lib/status';

const DOT: Record<StatusTone, string> = {
  ok: 'bg-up',
  warn: 'bg-warn',
  down: 'bg-down',
  neutral: 'bg-chalk-500',
};

const TEXT: Record<StatusTone, string> = {
  ok: 'text-chalk-300',
  warn: 'text-warn',
  down: 'text-down',
  neutral: 'text-chalk-500',
};

/**
 * Whether the keeper is running, in a sentence, and why not when it is not.
 * The keeper answers every few seconds; this says what it last said.
 */
export function StatusLine({ className }: { className?: string }) {
  const { data, isError } = useKeeperHealth();
  const prelaunch = usePrelaunch();
  const ticking = useNow(5_000);
  const status = keeperStatus(data, isError, prelaunch, ticking ?? data?.asOf ?? 0);

  return (
    <p className={cx('flex items-start gap-2.5 text-[13px] leading-relaxed', TEXT[status.tone], className)} role="status">
      <span className="relative mt-[7px] flex h-2 w-2 shrink-0" aria-hidden="true">
        {status.tone === 'ok' && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-50" />}
        <span className={cx('relative h-2 w-2 rounded-full', DOT[status.tone])} />
      </span>
      <span>{status.text}</span>
    </p>
  );
}
