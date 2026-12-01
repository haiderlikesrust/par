import { Easing, spring } from 'remotion';
import { FPS } from '../timing';

export type Pt = { x: number; y: number };

export const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
/** 0 at a, 1 at b, clamped. */
export const ramp = (v: number, a: number, b: number) => clamp((v - a) / (b - a));
export const smooth = (t: number) => t * t * (3 - 2 * t);
export const mod = (n: number, m: number) => ((n % m) + m) % m;

/** Deterministic hash of up to three numbers, in [0, 1). */
export const hash = (a: number, b = 0, c = 0): number => {
  let h = Math.imul(Math.floor(a * 1013) ^ 0x9e3779b9, 0x85ebca6b);
  h ^= Math.imul(Math.floor(b * 1013) + 0x7f4a7c15, 0xc2b2ae35);
  h ^= Math.imul(Math.floor(c * 1013) + 0x165667b1, 0x27d4eb2f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
};

/** Seeded generator (mulberry32). */
export const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Smooth 1D value noise in [-1, 1]. */
export const noise = (x: number, seed = 0): number => {
  const i = Math.floor(x);
  const f = x - i;
  const a = hash(i, seed) * 2 - 1;
  const b = hash(i + 1, seed) * 2 - 1;
  return lerp(a, b, smooth(f));
};

export type Ease = (t: number) => number;
export const E = {
  linear: ((t: number) => t) as Ease,
  out: Easing.out(Easing.cubic) as Ease,
  outQuint: Easing.out(Easing.poly(5)) as Ease,
  outExpo: Easing.out(Easing.exp) as Ease,
  in: Easing.in(Easing.cubic) as Ease,
  inQuint: Easing.in(Easing.poly(5)) as Ease,
  inOut: Easing.inOut(Easing.cubic) as Ease,
  inOutQuint: Easing.inOut(Easing.poly(5)) as Ease,
  /** Leaves slowly, arrives with a long, soft settle: for camera moves. */
  camera: Easing.bezier(0.62, 0, 0.12, 1) as Ease,
  /** Quick whip. */
  whip: Easing.bezier(0.7, 0, 0.2, 1) as Ease,
  back: Easing.out(Easing.back(1.6)) as Ease,
};

/**
 * Keyframe track. Each key is [frame, value, easeIntoThisKey?].
 * Before the first key and after the last, the end values hold.
 */
export type Key = [number, number, Ease?];
export const track = (f: number, keys: Key[]): number => {
  if (f <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (f >= last[0]) return last[1];
  for (let i = 1; i < keys.length; i++) {
    const [f1, v1, ease] = keys[i];
    if (f <= f1) {
      const [f0, v0] = keys[i - 1];
      const t = (f - f0) / (f1 - f0);
      return lerp(v0, v1, (ease ?? E.inOut)(t));
    }
  }
  return last[1];
};

type SpringCfg = { damping?: number; stiffness?: number; mass?: number; overshootClamping?: boolean };

/** Spring from 0 to 1 starting at `start`. */
export const sp = (frame: number, start: number, cfg: SpringCfg = {}): number =>
  frame < start
    ? 0
    : spring({
        frame: frame - start,
        fps: FPS,
        config: { damping: 14, stiffness: 170, mass: 0.8, ...cfg },
      });

/** Presets with a point of view. */
export const SPRING = {
  /** Heavy landing with one clear overshoot. */
  slam: { damping: 11, stiffness: 240, mass: 0.9 },
  /** Lively pop. */
  pop: { damping: 10, stiffness: 200, mass: 0.6 },
  /** No overshoot, fast settle. */
  snap: { damping: 22, stiffness: 260, mass: 0.7 },
  /** Soft, long settle. */
  soft: { damping: 20, stiffness: 90, mass: 1 },
  /** Wobbly. */
  loose: { damping: 7, stiffness: 150, mass: 0.7 },
} as const;

/** Decaying shake: returns an offset in px. `t` is frames since the hit. */
export const shake = (t: number, amp: number, decay: number, seed: number): Pt => {
  if (t < 0) return { x: 0, y: 0 };
  const a = amp * Math.exp(-t / decay);
  if (a < 0.15) return { x: 0, y: 0 };
  return { x: (hash(t, seed) * 2 - 1) * a, y: (hash(t, seed + 9) * 2 - 1) * a };
};

/** Thousands separators and fixed decimals. */
export const fmt = (n: number, decimals = 1): string => {
  const neg = n < 0;
  const s = Math.abs(n).toFixed(decimals);
  const [int, dec] = s.split('.');
  const withSep = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${withSep}${dec ? `.${dec}` : ''}`;
};

/** Signed dollars: +$412.50 / −$1,157.50 (true minus sign). */
export const usd = (n: number, decimals = 2, plus = true): string => {
  const sign = n < 0 ? '−' : plus ? '+' : '';
  return `${sign}$${fmt(Math.abs(n), decimals)}`;
};
