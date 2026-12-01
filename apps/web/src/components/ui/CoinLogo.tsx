'use client';

import { useState } from 'react';
import { cx } from '@/lib/format';
import { useMounted } from '@/lib/hooks';

/**
 * Coin artwork comes from Hyperliquid, which keeps one SVG per listed market
 * and adds new listings itself, so nothing has to ship in this repo.
 */
const LOGO_BASE = 'https://app.hyperliquid.xyz/coins';

/**
 * Coins quoted per thousand ("kPEPE") are filed under the plain ticker.
 */
const logoUrl = (coin: string): string =>
  `${LOGO_BASE}/${encodeURIComponent(coin.replace(/^k(?=[A-Z0-9])/, ''))}.svg`;

/**
 * Logos drawn as a dark shape on a transparent background disappear on a
 * dark panel. These are the ones Hyperliquid's own app puts a disc behind,
 * with the colour it uses.
 */
const BACKING: Record<string, string> = {
  '2Z': '#fff',
  ADA: '#fff',
  AR: '#fff',
  BIGTIME: '#fff',
  CFX: '#fff',
  DYM: '#fff',
  ETC: '#fff',
  ETH: '#fff',
  FET: '#202944',
  GALA: '#fff',
  MEGA: '#fff',
  NEAR: '#fff',
  ONDO: '#fff',
  UNIBOT: '#fff',
  WLD: '#fff',
  XLM: '#fff',
  XRP: '#fff',
  ZEN: '#031841',
};

/** Shown for a market Hyperliquid has no artwork for: its initial on a hue of its own. */
function LetterBadge({ coin, size }: { coin: string; size: number }) {
  let h = 0;
  for (let i = 0; i < coin.length; i++) h = (h * 31 + coin.charCodeAt(i)) % 360;
  return (
    <span
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-full font-semibold text-black"
      style={{ width: size, height: size, fontSize: size * 0.42, background: `hsl(${h} 70% 62%)` }}
    >
      {coin.replace(/^k/, '').slice(0, 1)}
    </span>
  );
}

/**
 * A market's logo. Decorative: the ticker is always written next to it.
 * While the image loads the slot is a quiet disc, so a list never flashes
 * placeholder colours; if there is no image, the letter badge stands in.
 */
export function CoinLogo({ coin, size = 24 }: { coin: string | undefined; size?: number }) {
  // The result is remembered with the coin it belongs to, so a slot that
  // switches market starts again instead of showing the last coin's outcome.
  const [result, setResult] = useState<{ coin: string; ok: boolean } | null>(null);
  // The image is only added once the page is live. One that arrived in the
  // server's HTML could finish loading before its handlers were attached,
  // and would then stay hidden for good.
  const mounted = useMounted();
  /** true: loaded, false: no artwork, null: still loading. */
  const outcome = coin != null && result?.coin === coin ? result.ok : null;
  const loaded = outcome === true;

  if (coin && outcome === false) return <LetterBadge coin={coin} size={size} />;

  return (
    <span
      aria-hidden="true"
      className={cx('block shrink-0 overflow-hidden rounded-full', !loaded && 'bg-ink-700')}
      style={{ width: size, height: size, background: loaded && coin ? BACKING[coin] : undefined }}
    >
      {coin && mounted && (
        // These are remote SVGs, which the image optimizer does not process.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={coin}
          src={logoUrl(coin)}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onLoad={() => setResult({ coin, ok: true })}
          onError={() => setResult({ coin, ok: false })}
          className={cx('h-full w-full transition-opacity duration-150', loaded ? 'opacity-100' : 'opacity-0')}
        />
      )}
    </span>
  );
}
