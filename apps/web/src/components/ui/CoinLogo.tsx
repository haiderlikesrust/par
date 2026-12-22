'use client';

import { useState } from 'react';
import { cx } from '@/lib/format';
import { useMounted } from '@/lib/hooks';

/**
 * Coin artwork comes from Orderly, which keeps one image per listed market
 * and adds new listings itself, so nothing has to ship in this repo.
 */
const LOGO_BASE = 'https://oss.orderly.network/static/symbol_logo';

const logoUrl = (coin: string): string => `${LOGO_BASE}/${encodeURIComponent(coin.toUpperCase())}.png`;

/** The letter a market is known by: `1000PEPE` is filed under P, not 1. */
const initial = (coin: string): string => coin.replace(/^\d+/, '').slice(0, 1) || coin.slice(0, 1);

/** Shown for a market Orderly has no artwork for: its initial on a hue of its own. */
function LetterBadge({ coin, size }: { coin: string; size: number }) {
  let h = 0;
  for (let i = 0; i < coin.length; i++) h = (h * 31 + coin.charCodeAt(i)) % 360;
  return (
    <span
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-full font-semibold text-black"
      style={{ width: size, height: size, fontSize: size * 0.42, background: `hsl(${h} 70% 62%)` }}
    >
      {initial(coin)}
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
      className={cx('block shrink-0 overflow-hidden rounded-full', !loaded && 'bg-paper-700')}
      style={{ width: size, height: size }}
    >
      {coin && mounted && (
        // Remote artwork at a fixed small size: the image optimizer would add a hop and nothing else.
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
          // Some logos are dark ink on nothing: in the dark they need the white they were drawn for.
          className={cx('h-full w-full transition-opacity duration-150 dark:bg-white', loaded ? 'opacity-100' : 'opacity-0')}
        />
      )}
    </span>
  );
}
