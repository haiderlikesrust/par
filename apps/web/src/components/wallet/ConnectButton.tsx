'use client';

import { WalletReadyState, type WalletName } from '@solana/wallet-adapter-base';
import { useWallet as useSolanaWallet } from '@solana/wallet-adapter-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { BRAND } from '@app/shared';
import { Button } from '@/components/ui/Button';
import { ArrowUpRight, ChevronDown, WalletIcon } from '@/components/ui/icons';
import { Modal, Pill, TierPill } from '@/components/ui/primitives';
import { useWalletError } from '@/components/venue/WalletProviders';
import { REASON_TEXT, STATUS_LABEL, STATUS_TONE, rescuesText } from '@/lib/cover';
import { explorerAddress } from '@/lib/env';
import { cx, shortAddr } from '@/lib/format';
import { useWalletCover } from '@/lib/keeper';
import { useWallet } from '@/lib/wallet';

export function ConnectButton({
  size = 'sm',
  pill,
}: {
  size?: 'sm' | 'md' | 'lg';
  /** Fully rounded, for the top bar, where everything beside it is. */
  pill?: boolean;
}) {
  const { address, connecting } = useWallet();
  const [open, setOpen] = useState(false);

  if (address) return <AccountMenu address={address} />;

  return (
    <>
      {/* Until the page is live, and while a wallet reconnects, the button waits: same on server and client. */}
      <Button
        variant="primary"
        size={size}
        disabled={connecting && !open}
        onClick={() => setOpen(true)}
        className={cx('shrink-0', pill && '!rounded-full')}
      >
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

/** Wallets worth pointing at when the browser has none. */
const INSTALL = [
  { name: 'Phantom', href: 'https://phantom.com/download' },
  { name: 'Solflare', href: 'https://solflare.com/download' },
  { name: 'Backpack', href: 'https://backpack.app/download' },
];

/** Opens this page inside a wallet app's own browser, where the wallet is available to it. */
function inAppLinks(): { name: string; href: string }[] {
  if (typeof window === 'undefined') return [];
  const here = encodeURIComponent(window.location.href);
  const origin = encodeURIComponent(window.location.origin);
  return [
    { name: 'Phantom', href: `https://phantom.app/ul/browse/${here}?ref=${origin}` },
    { name: 'Solflare', href: `https://solflare.com/ul/v1/browse/${here}?ref=${origin}` },
  ];
}

export function ConnectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Connect a wallet">
      {/* Mounted only while open, so each opening starts with nothing picked. */}
      {open && <WalletChoices onDone={onClose} />}
    </Modal>
  );
}

function WalletChoices({ onDone }: { onDone: () => void }) {
  const { wallets, wallet, select, connect, connecting, connected } = useSolanaWallet();
  const { error, clear } = useWalletError();
  const [picked, setPicked] = useState<string | null>(null);

  useEffect(() => {
    if (connected) onDone();
  }, [connected, onDone]);

  // What a wallet refused in this opening is not the next opening's business.
  useEffect(() => clear, [clear]);

  const found = wallets.filter(
    (w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable,
  );

  const pick = (name: WalletName) => {
    clear();
    setPicked(name);
    // Choosing a wallet connects it. Choosing the one already chosen changes
    // nothing, so that case has to ask again by hand.
    if (wallet?.adapter.name === name) void connect().catch(() => undefined);
    else select(name);
  };

  return (
    <>
      <p className="mb-4 text-[13px] leading-relaxed text-chalk-400">
        Use the Solana wallet that holds your {BRAND.cashtag}. The same wallet opens your trading account, so that is
        the one the pool watches.
      </p>

      <div className="flex flex-col gap-2">
        {found.map((w) => {
          const pending = connecting && picked === w.adapter.name;
          return (
            <button
              key={w.adapter.name}
              onClick={() => pick(w.adapter.name)}
              disabled={connecting}
              className="flex h-13 items-center gap-3 rounded-sm border border-deep-600 bg-deep-800 px-4 py-3 text-left text-sm font-medium text-chalk-100 transition-colors hover:border-deep-500 hover:bg-deep-750 disabled:opacity-60"
            >
              {/* A wallet supplies its own icon as a data URL. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={w.adapter.icon} alt="" width={24} height={24} className="h-6 w-6 rounded-xs" />
              <span className="flex-1">{w.adapter.name}</span>
              <span className="text-xs text-chalk-500">
                {pending ? 'Check your wallet…' : 'Detected'}
              </span>
            </button>
          );
        })}

        {found.length === 0 && (
          <div className="rounded-sm border border-deep-700 bg-deep-800 p-4 text-[13px] leading-relaxed text-chalk-400">
            <p className="font-medium text-chalk-200">No Solana wallet found in this browser.</p>
            <p className="mt-1.5">Install one, then reload this page:</p>
            <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
              {INSTALL.map((i) => (
                <li key={i.name}>
                  <a
                    href={i.href}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-chalk-100 underline decoration-deep-500 underline-offset-4 hover:decoration-signal"
                  >
                    {i.name}
                    <ArrowUpRight size={12} />
                  </a>
                </li>
              ))}
            </ul>
            <p className="mt-3">On a phone, open this page inside your wallet app instead:</p>
            <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
              {inAppLinks().map((i) => (
                <li key={i.name}>
                  <a
                    href={i.href}
                    className="text-chalk-100 underline decoration-deep-500 underline-offset-4 hover:decoration-signal"
                  >
                    Open in {i.name}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {error && (
        <p className="mt-3 text-[13px] text-down" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** A small tile unique to the address, so the right account is recognisable at a glance. */
function Identicon({ address, size = 18 }: { address: string; size?: number }) {
  let seed = 7;
  for (let i = 0; i < address.length; i++) seed = (seed * 31 + address.charCodeAt(i)) >>> 0;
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
  const { disconnect } = useSolanaWallet();
  const cover = useWalletCover(address);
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

  const w = cover.data;
  const covered = w?.status === 'covered';
  const item = 'flex h-9 w-full items-center gap-1.5 rounded-xs px-3 text-left text-[13px] text-chalk-200 hover:bg-deep-750';

  return (
    <div className="relative shrink-0" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={cx(
          'num inline-flex h-9 items-center gap-2 rounded-full border bg-deep-850 pr-2.5 pl-1.5 text-[13px] text-chalk-100 transition-colors',
          covered ? 'border-up/40 hover:border-up/70' : 'border-deep-600 hover:border-deep-500',
        )}
      >
        <Identicon address={address} size={22} />
        {shortAddr(address, 4, 4)}
        <ChevronDown size={14} className={cx('text-chalk-500 transition-transform', open && 'rotate-180')} />
      </button>

      {open && (
        <div
          role="menu"
          className="animate-rise absolute right-0 z-40 mt-2 w-72 overflow-hidden rounded-md border border-deep-600 bg-deep-850 shadow-pop"
        >
          {/* cover at a glance */}
          <div className="border-b border-deep-700 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="eyebrow">Cover</span>
              <span className="flex items-center gap-1.5">
                {w?.tier && <TierPill tier={w.tier} />}
                {w ? (
                  <Pill tone={STATUS_TONE[w.status]} dot>
                    {STATUS_LABEL[w.status]}
                  </Pill>
                ) : (
                  <Pill>{cover.isError ? 'Unavailable' : 'Checking…'}</Pill>
                )}
              </span>
            </div>
            {w?.tier && w.rescueAllowance ? (
              <div className="mt-3 flex items-baseline justify-between text-[13px]">
                <span className="text-chalk-400">Rescues per position</span>
                <span className={cx('num', w.rescueAllowance.perPosition == null ? 'text-up' : 'text-chalk-100')}>
                  {rescuesText(w.rescueAllowance.perPosition)}
                </span>
              </div>
            ) : (
              <p className="mt-2.5 text-xs leading-relaxed text-chalk-500">
                {w ? REASON_TEXT[w.reason] : `Cover follows the ${BRAND.cashtag} held in this wallet.`}
              </p>
            )}
          </div>

          <div className="p-1.5">
            <Link href="/me" className={item} onClick={() => setOpen(false)} role="menuitem">
              My {BRAND.name}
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
            <a href={explorerAddress(address)} target="_blank" rel="noreferrer" className={item} role="menuitem">
              View on Solscan
              <ArrowUpRight size={12} className="text-chalk-500" />
            </a>
            <div className="my-1 h-px bg-deep-700" />
            <button
              role="menuitem"
              className={cx(item, 'text-down hover:bg-down-900')}
              onClick={() => {
                void disconnect().catch(() => undefined);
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
