import type { ReactNode } from 'react';
import type { Reach } from '@app/shared';

/**
 * The radar's dial, shared by the drawing on the front page and the live
 * board on Radar so the two are one instrument.
 *
 * It is a 560-unit square: centre at 280, bezel at 250. The centre is
 * liquidation. What goes on the dial (rings, blips) is the caller's.
 */

export const SIZE = 560;
export const C = 280;
export const BEZEL = 250;

export const round = (n: number): number => Math.round(n * 10) / 10;

/** A point at a bearing (degrees clockwise from straight up) and a distance from the centre. */
export const at = (deg: number, r: number): [number, number] => {
  const a = (deg * Math.PI) / 180;
  return [round(C + r * Math.sin(a)), round(C - r * Math.cos(a))];
};

/** What the pool can do for a position, as a colour. Green, amber and grey: orange is kept for the Mayday line. */
export const REACH_FILL: Record<Reach, string> = {
  rescue: 'var(--color-up)',
  refund: 'var(--color-warn)',
  none: 'var(--color-chalk-500)',
};

/** Lettering on the dial: mono, with an outline in the dial's colour so it stays readable over rings and blips. */
export const SCOPE_TEXT = {
  fontFamily: 'var(--font-mono)',
  paintOrder: 'stroke' as const,
  stroke: 'var(--color-deep-900)',
  strokeWidth: 4,
  strokeLinejoin: 'round' as const,
};

/** The arm's fading trail, as thin wedges: SVG has no gradient that turns with an angle. */
const TRAIL = Array.from({ length: 14 }, (_, i) => {
  const from = at(-56 + i * 4, BEZEL);
  const to = at(-52 + i * 4, BEZEL);
  return {
    d: `M${C} ${C}L${from[0]} ${from[1]}A${BEZEL} ${BEZEL} 0 0 1 ${to[0]} ${to[1]}Z`,
    opacity: round(0.24 * ((i + 1) / 14) ** 1.7 * 100) / 100,
  };
});

const TICKS = Array.from({ length: 72 }, (_, i) => {
  const deg = i * 5;
  const outer = at(deg, BEZEL);
  const inner = at(deg, deg % 30 === 0 ? BEZEL - 12 : BEZEL - 6);
  return { deg, x1: outer[0], y1: outer[1], x2: inner[0], y2: inner[1] };
});

/** The face of the dial and the ticks round its bezel. `id` keeps its gradients apart from any other dial on the page. */
export function ScopeFace({ id }: { id: string }) {
  return (
    <>
      <defs>
        <radialGradient id={`${id}-bg`} cx="50%" cy="50%" r="50%">
          <stop offset="0" stopColor="var(--color-deep-800)" />
          <stop offset="1" stopColor="var(--color-deep-900)" />
        </radialGradient>
        <radialGradient id={`${id}-core`} cx="50%" cy="50%" r="50%">
          <stop offset="0" stopColor="var(--color-down)" stopOpacity="0.4" />
          <stop offset="1" stopColor="var(--color-down)" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx={C} cy={C} r={BEZEL} fill={`url(#${id}-bg)`} stroke="var(--color-deep-600)" />
      <g stroke="var(--color-chalk-400)" strokeOpacity="0.45">
        {TICKS.map((t) => (
          <line key={t.deg} x1={t.x1} y1={t.y1} x2={t.x2} y2={t.y2} strokeWidth={t.deg % 30 === 0 ? 1.4 : 0.8} />
        ))}
      </g>
    </>
  );
}

/** The cross-hairs through the centre. */
export function ScopeAxes() {
  return (
    <path
      d={`M${C} ${C - BEZEL + 14}V${C + BEZEL - 14}M${C - BEZEL + 14} ${C}H${C + BEZEL - 14}`}
      fill="none"
      stroke="var(--color-chalk-400)"
      strokeOpacity="0.2"
      strokeDasharray="2 7"
    />
  );
}

/** Liquidation: the centre of the dial, glowing red. Takes the same `id` as the face. */
export function ScopeCore({ id, glow = 46 }: { id: string; glow?: number }) {
  return (
    <>
      <circle cx={C} cy={C} r={glow} fill={`url(#${id}-core)`} />
      <circle cx={C} cy={C} r="4" fill="var(--color-down)" />
    </>
  );
}

/** The arm, turning once every six seconds. */
export function ScopeArm() {
  return (
    <g className="scope-sweep" pointerEvents="none">
      {TRAIL.map((w) => (
        <path key={w.d} d={w.d} fill="var(--color-signal)" fillOpacity={w.opacity} />
      ))}
      <line x1={C} y1={C} x2={C} y2={C - BEZEL} stroke="var(--color-signal)" strokeWidth="1.5" strokeOpacity="0.85" />
    </g>
  );
}

/**
 * When a blip at this bearing should start its six-second cycle so that it
 * is at its brightest as the arm passes over it.
 */
export const seenDelay = (deg: number): string => `${round((deg / 360) * 6 - 6)}s`;

/** One entry of the key under a dial. */
export function ScopeKey({ color, ring, children }: { color: string; ring?: boolean; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <span
        aria-hidden="true"
        className="h-2 w-2 shrink-0 rounded-full"
        style={ring ? { boxShadow: `inset 0 0 0 1.5px ${color}` } : { background: color }}
      />
      {children}
    </span>
  );
}
