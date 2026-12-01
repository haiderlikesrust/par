/**
 * The whole product in one picture: price falls toward liquidation, meets
 * the Parry line, and the position lives. Pure SVG and CSS, no data.
 */

import { CoinLogo } from '@/components/ui/CoinLogo';

const FALL = 'M0 104 34 92 66 122 98 112 134 152 168 142 204 188 238 176 276 226 310 214 352 268';
const RISE = 'M352 268 384 236 414 248 448 204 482 216 518 170 552 182 590 140 640 118';
const GHOST = 'M352 268 378 300 398 318 422 352 444 392';
const AREA = `${RISE} L640 400 L352 400 Z`;

const PARRY_Y = 268;
const LIQ_Y = 318;

export function HeroChart() {
  return (
    <div className="relative overflow-hidden rounded-xl border border-ink-600 bg-ink-850 shadow-pop">
      {/* terminal-style header */}
      <div className="flex items-center justify-between border-b border-ink-700 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <CoinLogo coin="BTC" />
          <span className="text-sm font-semibold text-fog-100">BTC-PERP</span>
          <span className="rounded-xs bg-lime-900 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-lime">
            25× LONG
          </span>
        </div>
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-lime">
          <span className="h-1.5 w-1.5 animate-pulse-soft rounded-full bg-lime" />
          Shielded
        </span>
      </div>

      <svg viewBox="0 0 640 400" className="block w-full" role="img" aria-label="A falling price is turned away at the Parry line before it reaches the liquidation line.">
        <defs>
          <linearGradient id="hero-fall-g" x1="0" y1="0" x2="352" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#bcc4cb" />
            <stop offset="0.55" stopColor="#ffb224" />
            <stop offset="1" stopColor="#ff5470" />
          </linearGradient>
          <linearGradient id="hero-area-g" x1="0" y1="118" x2="0" y2="400" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#c8ff2e" stopOpacity="0.22" />
            <stop offset="1" stopColor="#c8ff2e" stopOpacity="0" />
          </linearGradient>
          <pattern id="hero-grid" width="40" height="40" patternUnits="userSpaceOnUse">
            <path d="M40 0H0V40" fill="none" stroke="#ffffff" strokeOpacity="0.04" />
          </pattern>
        </defs>

        <rect width="640" height="400" fill="url(#hero-grid)" />

        {/* liquidation line */}
        <line x1="0" x2="640" y1={LIQ_Y} y2={LIQ_Y} stroke="#ff5470" strokeOpacity="0.7" strokeDasharray="5 6" />
        <text x="12" y={LIQ_Y + 18} fill="#ff5470" fontSize="10.5" fontFamily="var(--font-mono)" letterSpacing="1.4">
          LIQUIDATION
        </text>

        {/* the Parry line */}
        <line x1="0" x2="640" y1={PARRY_Y} y2={PARRY_Y} stroke="#c8ff2e" strokeWidth="1.5" />
        <text x="12" y={PARRY_Y - 9} fill="#c8ff2e" fontSize="10.5" fontFamily="var(--font-mono)" letterSpacing="1.4">
          PARRY LINE
        </text>

        {/* where it was heading */}
        <path className="hero-ghost" d={GHOST} fill="none" stroke="#ff5470" strokeWidth="2" strokeDasharray="3 6" strokeLinecap="round" />

        <path className="hero-area" d={AREA} fill="url(#hero-area-g)" />

        <path className="hero-fall" d={FALL} pathLength={1} fill="none" stroke="url(#hero-fall-g)" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
        <path className="hero-rise" d={RISE} pathLength={1} fill="none" stroke="#c8ff2e" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />

        {/* impact */}
        <circle className="hero-ring" cx="352" cy={PARRY_Y} r="12" fill="none" stroke="#c8ff2e" strokeWidth="2" />
        <circle className="hero-dot" cx="352" cy={PARRY_Y} r="5" fill="#c8ff2e" stroke="#0e1013" strokeWidth="2" />

        {/* what Parry did */}
        <g className="hero-chip">
          <rect x="372" y={PARRY_Y + 12} width="176" height="30" rx="15" fill="#c8ff2e" />
          <text x="460" y={PARRY_Y + 31.5} textAnchor="middle" fill="#0c1002" fontSize="12.5" fontWeight="700" fontFamily="var(--font-mono)">
            +$412.50 margin sent
          </text>
        </g>
      </svg>

      {/* margin health, in step with the chart */}
      <div className="border-t border-ink-700 px-4 py-3.5">
        <div className="mb-2 flex items-center justify-between text-[11px]">
          <span className="eyebrow">Margin health</span>
          <span className="num text-fog-400">Silver · rescue 1 of 5</span>
        </div>
        <div className="relative h-2 rounded-full bg-ink-700">
          <div className="hero-health absolute inset-0 rounded-full" />
          {/* the rescue point */}
          <span className="absolute -top-1 bottom-[-4px] left-[10%] w-0.5 rounded-full bg-lime" />
        </div>
      </div>
    </div>
  );
}
