'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useConnect, useConnection, useConnectors, useDisconnect } from 'wagmi';
import { Button } from '@/components/ui/Button';
import { ChevronDown, WalletIcon } from '@/components/ui/icons';
import { Modal, Pill, TierPill } from '@/components/ui/primitives';
import { cx, fmtUsd, shortAddr } from '@/lib/format';
import { useMounted } from '@/lib/hooks';
import { useWalletShield } from '@/lib/keeper';
import { STATUS_LABEL, STATUS_TONE, rescuesText } from '@/lib/shield';

export function ConnectButton({ size = 'sm' }: { size?: 'sm' | 'md' | 'lg' }) {
  const { address, isConnected, isReconnecting } = useConnection();
  const [open, setOpen] = useState(false);
  const mounted = useMounted();

  // Server and first client render agree on the disconnected state.
  if (!mounted || isReconnecting) {
    return (
      <Button variant="primary" size={size} disabled>
        <WalletIcon />
        Connect
      </Button>
    );
  }

  if (isConnected && address) return <AccountMenu address={address} />;

  return (
    <>
      <Button variant="primary" size={size} onClick={() => setOpen(true)}>
        <WalletIcon />
        {/* One label element, so the button's gap does not split the words. */}
        <span>
          Connect<span className="hidden sm:inline"> wallet</span>
        </span>
      </Button>
      <ConnectModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}

export function ConnectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const connectors = useConnectors();
  const { connect, isPending, error, variables, reset } = useConnect();
  const { isConnected } = useConnection();

  useEffect(() => {
    if (isConnected && open) onClose();
  }, [isConnected, open, onClose]);

  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);

  // EIP-6963 wallets announce themselves; the generic "Injected" entry is a
  // fallback for browsers where nothing did.
  const discovered = connectors.filter((c) => c.type === 'injected' && c.id !== 'injected');
  const list = discovered.length > 0 ? discovered : connectors;

  return (
    <Modal open={open} onClose={onClose} title="Connect a wallet">
      <p className="mb-4 text-[13px] leading-relaxed text-fog-400">
        Use the wallet that holds your $PARRY. The same address is your Hyperliquid account, so
        that is the one Parry watches.
      </p>
      <div className="flex flex-col gap-2">
        {list.map((c) => {
          const pending = isPending && variables?.connector === c;
          return (
            <button
              key={c.uid}
              onClick={() => connect({ connector: c })}
              disabled={isPending}
              className="flex h-13 items-center gap-3 rounded-md border border-ink-600 bg-ink-800 px-4 py-3 text-left text-sm font-medium text-fog-100 transition-colors hover:border-ink-500 hover:bg-ink-750 disabled:opacity-60"
            >
              {c.icon ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={c.icon} alt="" width={24} height={24} className="h-6 w-6 rounded-xs" />
              ) : (
                <span className="flex h-6 w-6 items-center justify-center rounded-xs bg-ink-600 text-xs">
                  {c.name.slice(0, 1)}
                </span>
              )}
              <span className="flex-1">{c.id === 'injected' ? 'Browser wallet' : c.name}</span>
              {pending && <span className="text-xs text-fog-500">Check your wallet…</span>}
            </button>
          );
        })}
        {list.length === 0 && (
          <p className="rounded-md border border-ink-700 bg-ink-800 p-4 text-[13px] text-fog-400">
            No browser wallet found. Install one such as Rabby or MetaMask, or open this page in
            your wallet app&apos;s browser.
          </p>
        )}
      </div>
      {error && (
        <p className="mt-3 text-[13px] text-down" role="alert">
          {error.message.split('\n')[0]}
        </p>
      )}
    </Modal>
  );
}

/** A small disc unique to the address, so the right account is recognisable at a glance. */
function Identicon({ address, size = 18 }: { address: string; size?: number }) {
  const seed = parseInt(address.slice(2, 10), 16);
  const a = seed % 360;
  const b = (a + 70 + ((seed >> 9) % 110)) % 360;
  return (
    <span
      aria-hidden="true"
      className="shrink-0 rounded-full ring-1 ring-white/10"
      style={{
        width: size,
        height: size,
        background: `conic-gradient(from ${seed % 180}deg, hsl(${a} 85% 62%), hsl(${b} 85% 55%), hsl(${a} 85% 62%))`,
      }}
    />
  );
}

function AccountMenu({ address }: { address: string }) {
  const { disconnect } = useDisconnect();
  const shield = useWalletShield(address);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const w = shield.data;
  const shielded = w?.status === 'shielded';
  const budgetPct =
    w?.budget.weeklyUsd != null && w.budget.weeklyUsd > 0
      ? Math.min(100, ((w.budget.remainingUsd ?? 0) / w.budget.weeklyUsd) * 100)
      : 0;
  const item =
    'flex h-9 w-full items-center rounded-sm px-3 text-left text-[13px] text-fog-200 hover:bg-ink-750';

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={cx(
          'num inline-flex h-9 items-center gap-2 rounded-md border bg-ink-850 pr-2.5 pl-2 text-[13px] text-fog-100 transition-colors',
          shielded ? 'border-lime/35 hover:border-lime/60' : 'border-ink-600 hover:border-ink-500',
        )}
      >
        <Identicon address={address} />
        {shortAddr(address, 6, 4)}
        <ChevronDown size={14} className={cx('text-fog-500 transition-transform', open && 'rotate-180')} />
      </button>

      {open && (
        <div
          role="menu"
          className="animate-rise absolute right-0 z-40 mt-2 w-72 overflow-hidden rounded-lg border border-ink-600 bg-ink-850 shadow-pop"
        >
          {/* cover at a glance */}
          <div className="border-b border-ink-700 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="eyebrow">Shield</span>
              <span className="flex items-center gap-1.5">
                {w?.tier && <TierPill tier={w.tier} />}
                {w ? (
                  <Pill tone={STATUS_TONE[w.status]} dot>
                    {STATUS_LABEL[w.status]}
                  </Pill>
                ) : (
                  <Pill>{shield.isError ? 'Unavailable' : 'Checking…'}</Pill>
                )}
              </span>
            </div>
            {w?.tier && w.rescueAllowance ? (
              <div className="mt-3 flex items-baseline justify-between text-[13px]">
                <span className="text-fog-400">Rescues per position</span>
                <span className={cx('num', w.rescueAllowance.perPosition == null ? 'text-lime' : 'text-fog-100')}>
                  {rescuesText(w.rescueAllowance.perPosition)}
                </span>
              </div>
            ) : (
              <p className="mt-2.5 text-xs leading-relaxed text-fog-500">
                {w ? 'Hold $PARRY in this wallet to switch the Shield on.' : 'Cover follows the $PARRY held in this wallet.'}
              </p>
            )}
            {w && w.budget.weeklyUsd != null && w.budget.weeklyUsd > 0 && (
              <>
                <div className="num mt-3 flex items-baseline justify-between text-[13px]">
                  <span className="text-fog-100">{fmtUsd(w.budget.remainingUsd)}</span>
                  <span className="text-xs text-fog-500">left of {fmtUsd(w.budget.weeklyUsd, { decimals: 0 })} this week</span>
                </div>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-ink-700">
                  <div className="h-full rounded-full bg-lime" style={{ width: `${budgetPct}%` }} />
                </div>
              </>
            )}
          </div>

          <div className="p-1.5">
            <Link href="/shield" className={item} onClick={() => setOpen(false)} role="menuitem">
              My Shield
            </Link>
            <Link href="/queue" className={item} onClick={() => setOpen(false)} role="menuitem">
              Refund queue
            </Link>
            <button
              role="menuitem"
              className={item}
              onClick={async () => {
                await navigator.clipboard.writeText(address).catch(() => undefined);
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
              }}
            >
              {copied ? 'Copied' : 'Copy address'}
            </button>
            <div className="my-1 h-px bg-ink-700" />
            <button
              role="menuitem"
              className={cx(item, 'text-down hover:bg-down-900')}
              onClick={() => {
                disconnect();
                setOpen(false);
              }}
            >
              Disconnect
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
