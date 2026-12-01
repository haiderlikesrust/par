import { C, RGB, mixRgb, rgba } from '../theme';
import { E, clamp, hash } from '../lib/math';

/**
 * A burst of sparks thrown up off a horizontal line at the local origin.
 * Drawn as SVG streaks (each spark is a short line along its own velocity,
 * which reads as motion blur). `t` is frames since the hit; `unit` scales
 * every length, so the same burst works at any zoom.
 */
export const Sparks: React.FC<{
  t: number;
  seed?: number;
  count?: number;
  unit?: number;
  /** Stroke width multiplier (use 1 / zoom inside a scaled group). */
  stroke?: number;
  power?: number;
}> = ({ t, seed = 1, count = 64, unit = 1, stroke = 1, power = 1 }) => {
  if (t < 0 || t > 60) return null;
  const drag = 0.93;
  const g = 1.25 * unit;
  const pos = (i: number, tt: number) => {
    // Mostly up and away, fanned around the two arms of the strike.
    const side = hash(i, seed, 1) < 0.62 ? 1 : -1;
    const spread = (hash(i, seed, 2) - 0.5) * 1.5;
    const base = side > 0 ? -0.92 : -2.1; // radians: up-right or up-left
    const ang = base + spread;
    const v = (14 + hash(i, seed, 3) ** 1.7 * 62) * unit * power;
    const k = (1 - drag ** tt) / (1 - drag);
    let x = Math.cos(ang) * v * k;
    let y = Math.sin(ang) * v * k + 0.5 * g * tt * tt;
    if (y > 0) {
      // Skip off the line once.
      y = -y * 0.32;
      x += side * 4 * unit;
    }
    return { x, y };
  };
  const out: React.ReactNode[] = [];
  for (let i = 0; i < count; i++) {
    const delay = hash(i, seed, 6) * 2.2;
    const tt = t - delay;
    if (tt <= 0) continue;
    const life = 12 + hash(i, seed, 4) * 34;
    if (tt > life) continue;
    const a = pos(i, tt);
    const b = pos(i, Math.max(0, tt - 1.15));
    const k = tt / life;
    const alpha = clamp(1 - k * k);
    const hot = clamp(1 - tt / 7);
    const warm = hash(i, seed, 5) < 0.2;
    const base = warm ? RGB.warn : RGB.lime;
    const col = mixRgb(base, RGB.white, hot * 0.85);
    const w = (1.4 + hash(i, seed, 7) * 3.2) * stroke * (1 - k * 0.6);
    out.push(
      <line
        key={i}
        x1={a.x}
        y1={a.y}
        x2={b.x}
        y2={b.y}
        stroke={rgba(col, alpha)}
        strokeWidth={w}
        strokeLinecap="round"
      />,
    );
  }
  return <g>{out}</g>;
};

/** Expanding shockwave rings at the local origin. */
export const Shock: React.FC<{ t: number; unit?: number; stroke?: number; color?: string }> = ({
  t,
  unit = 1,
  stroke = 1,
  color = C.lime,
}) => {
  if (t < 0 || t > 34) return null;
  const rings = [
    { d: 0, dur: 20, r: 760, w: 12 },
    { d: 3, dur: 26, r: 520, w: 6 },
    { d: 1, dur: 12, r: 240, w: 22 },
  ];
  return (
    <g>
      {rings.map((ring, i) => {
        const k = (t - ring.d) / ring.dur;
        if (k <= 0 || k >= 1) return null;
        const e = E.outQuint(k);
        return (
          <circle
            key={i}
            r={(30 + ring.r * e) * unit}
            fill="none"
            stroke={i === 2 ? '#ffffff' : color}
            strokeOpacity={(1 - k) ** 1.5 * (i === 2 ? 0.8 : 0.9)}
            strokeWidth={Math.max(0.6, ring.w * (1 - e) + 1) * stroke}
          />
        );
      })}
    </g>
  );
};

/** Full-frame radial flash centred on a point (pane pixels). */
export const Flash: React.FC<{ t: number; x: number; y: number; size?: number }> = ({ t, x, y, size = 1600 }) => {
  if (t < 0 || t > 12) return null;
  const k = t / 12;
  const a = (1 - k) ** 2;
  const s = size * (0.5 + 0.7 * E.out(k));
  return (
    <div
      style={{
        position: 'absolute',
        left: x - s / 2,
        top: y - s / 2,
        width: s,
        height: s,
        borderRadius: '50%',
        background: `radial-gradient(closest-side, rgba(255,255,255,${0.95 * a}) 0%, ${rgba(RGB.lime, 0.7 * a)} 18%, ${rgba(RGB.lime, 0.22 * a)} 45%, ${rgba(RGB.lime, 0)} 100%)`,
        mixBlendMode: 'screen',
        pointerEvents: 'none',
      }}
    />
  );
};
