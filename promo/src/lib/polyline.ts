import type { Pt } from './math';

/** A polyline you can walk along by distance. */
export type Polyline = {
  pts: Pt[];
  cum: number[];
  length: number;
};

export const polyline = (pts: Pt[]): Polyline => {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  return { pts, cum, length: cum[cum.length - 1] };
};

const segAt = (p: Polyline, d: number): number => {
  // Index i such that cum[i] <= d < cum[i + 1].
  let lo = 0;
  let hi = p.cum.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (p.cum[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};

export const pointAt = (p: Polyline, dist: number): Pt => {
  const d = Math.min(p.length, Math.max(0, dist));
  const i = segAt(p, d);
  const a = p.pts[i];
  const b = p.pts[i + 1];
  const span = p.cum[i + 1] - p.cum[i] || 1;
  const t = (d - p.cum[i]) / span;
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
};

/** The part of the polyline between two distances, as points. */
export const slice = (p: Polyline, from: number, to: number): Pt[] => {
  const a = Math.min(p.length, Math.max(0, from));
  const b = Math.min(p.length, Math.max(0, to));
  if (b <= a) return [pointAt(p, a)];
  const out: Pt[] = [pointAt(p, a)];
  const i0 = segAt(p, a) + 1;
  const i1 = segAt(p, b);
  for (let i = i0; i <= i1; i++) out.push(p.pts[i]);
  out.push(pointAt(p, b));
  return out;
};

export const toPath = (pts: Pt[]): string =>
  pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join('');

/** Cubic bezier point. */
export const bez = (p0: Pt, p1: Pt, p2: Pt, p3: Pt, t: number): Pt => {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
};

/** Flatten a chain of cubic beziers into an evenly walkable polyline. */
export const flatten = (segments: [Pt, Pt, Pt, Pt][], steps = 28): Polyline => {
  const pts: Pt[] = [];
  segments.forEach((s, si) => {
    for (let i = si === 0 ? 0 : 1; i <= steps; i++) pts.push(bez(s[0], s[1], s[2], s[3], i / steps));
  });
  return polyline(pts);
};
