'use client';

import { Pill } from '@/components/ui/primitives';
import { IS_TESTNET } from '@/lib/env';
import { useKeeperHealth, usePrelaunch } from '@/lib/keeper';

/**
 * Says plainly when the pool's numbers are not real money: sample data in
 * demo mode, a rehearsal in dry-run, or nothing at all if the keeper is down.
 * Before the token has an address it says that instead: the numbers are real,
 * but there is nothing to cover yet.
 */
export function ModeBadge() {
  const { data, isError } = useKeeperHealth();
  const prelaunch = usePrelaunch();

  return (
    <span className="hidden items-center gap-2 lg:flex">
      {IS_TESTNET && <Pill tone="warn">Testnet</Pill>}
      {isError && <Pill tone="down">Pool offline</Pill>}
      {data?.mode === 'demo' && <Pill tone="warn">Demo data</Pill>}
      {prelaunch && <Pill tone="warn">Pre-launch</Pill>}
      {data?.mode === 'dry-run' && <Pill tone="warn">Dry run</Pill>}
      {data?.mode === 'live' && data.paused && <Pill tone="down">Payouts paused</Pill>}
    </span>
  );
}

/** Inline note for pages whose numbers come from the keeper. */
export function ModeNote({ className }: { className?: string }) {
  const { data, isError } = useKeeperHealth();
  if (isError) {
    return (
      <p className={className} role="status">
        The pool service is unreachable, so pool and cover figures cannot be shown right now.
      </p>
    );
  }
  if (data?.mode === 'demo') {
    return (
      <p className={className} role="status">
        Demo data. These figures are samples for preview; no real funds are involved until the
        token launches and the keeper runs live.
      </p>
    );
  }
  if (data?.mode === 'dry-run') {
    return (
      <p className={className} role="status">
        Dry run. The keeper is watching real accounts and recording what it would send, but no
        money is being moved.
      </p>
    );
  }
  return null;
}
