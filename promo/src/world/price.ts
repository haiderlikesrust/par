import { MOCK } from '../copy';
import { E, type Pt, clamp, lerp, rng, track } from '../lib/math';
import { type Polyline, pointAt, polyline } from '../lib/polyline';
import { T } from '../timing';

/**
 * The price line, in world pixels. The impact point is the origin: the Parry
 * line is y = 0, liquidation is below it (y > 0), and the line arrives from
 * the upper left and leaves to the upper right.
 *
 * The last stretch in and the first stretch out follow the two arms of the
 * logo's strike, so the impact *is* the mark.
 */
const norm = (x: number, y: number, len: number): Pt => {
  const l = Math.hypot(x, y);
  return { x: (x / l) * len, y: (y / l) * len };
};

/** Direction of the strike's short arm (coming down) and long arm (going up). */
export const ARM_IN = norm(9.2, 14.8, 1);
export const ARM_OUT = norm(15.2, -19.8, 1);

export const PLUNGE_LEN = 900;
export const DEFLECT_LEN = 980;
export const LIQ_Y = MOCK.liqGapWorldPx;

const R = rng(20261);
const r = (a: number, b: number) => a + (b - a) * R();

/** Add small price-like jitter between two macro points. Endpoints stay exact. */
const detail = (a: Pt, b: Pt, amp: number, out: Pt[]) => {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(1, Math.round(len / 64));
  const nx = -(b.y - a.y) / len;
  const ny = (b.x - a.x) / len;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    if (i === n) {
      out.push(b);
      break;
    }
    const j = (R() * 2 - 1) * amp + (i % 2 === 0 ? amp * 0.5 : -amp * 0.5);
    // Slide a little along the segment too, so the steps are uneven.
    const tt = clamp(t + (R() - 0.5) * (0.5 / n));
    out.push({ x: lerp(a.x, b.x, tt) + nx * j, y: lerp(a.y, b.y, tt) + ny * j });
  }
};

const build = () => {
  // --- the fall, built backwards from the impact so the origin is exact ---
  const steps: Pt[] = [];
  for (let i = 0; i < 6; i++) {
    steps.push({ x: r(200, 285), y: r(390, 520) }); // drop
    steps.push({ x: r(130, 185), y: -r(95, 165) }); // bounce
  }
  // the last bounce is the perch before the plunge: a little hopeful
  steps[steps.length - 1] = { x: 170, y: -120 };
  const plunge = norm(ARM_IN.x, ARM_IN.y, PLUNGE_LEN);
  steps.push(plunge);

  const total = steps.reduce((acc, s) => ({ x: acc.x + s.x, y: acc.y + s.y }), { x: 0, y: 0 });
  const fallMacro: Pt[] = [{ x: -total.x, y: -total.y }];
  for (const s of steps) {
    const p = fallMacro[fallMacro.length - 1];
    fallMacro.push({ x: p.x + s.x, y: p.y + s.y });
  }
  fallMacro[fallMacro.length - 1] = { x: 0, y: 0 };

  const fallPts: Pt[] = [fallMacro[0]];
  for (let i = 1; i < fallMacro.length; i++) {
    const last = i === fallMacro.length - 1;
    detail(fallMacro[i - 1], fallMacro[i], last ? 5 : 13, fallPts);
  }

  // --- the rise ---
  const riseMacro: Pt[] = [{ x: 0, y: 0 }];
  const deflect = norm(ARM_OUT.x, ARM_OUT.y, DEFLECT_LEN);
  riseMacro.push(deflect);
  for (let i = 0; i < 9; i++) {
    const p = riseMacro[riseMacro.length - 1];
    const dip = { x: p.x + r(70, 110), y: p.y + r(60, 110) };
    riseMacro.push(dip);
    riseMacro.push({ x: dip.x + r(95, 150), y: dip.y - r(230, 330) });
  }
  const risePts: Pt[] = [riseMacro[0]];
  for (let i = 1; i < riseMacro.length; i++) {
    detail(riseMacro[i - 1], riseMacro[i], i === 1 ? 5 : 11, risePts);
  }

  // Where it was heading: on through the liquidation line.
  const ghostPts: Pt[] = [{ x: 0, y: 0 }];
  {
    const g = norm(ARM_IN.x, ARM_IN.y, 1);
    let p = { x: 0, y: 0 };
    const legs = [150, 70, 190, 60, 210];
    legs.forEach((len, i) => {
      const down = i % 2 === 0;
      p = down
        ? { x: p.x + g.x * len, y: p.y + g.y * len }
        : { x: p.x + len * 0.9, y: p.y - len * 0.35 };
      ghostPts.push(p);
    });
  }

  // Where it had already come from before the film starts: the line is
  // in the frame, mid-fall, from the very first frame.
  const start = fallMacro[0];
  const preMacro: Pt[] = [
    { x: start.x - 800, y: start.y - 650 },
    { x: start.x - 560, y: start.y - 215 },
    { x: start.x - 400, y: start.y - 335 },
    { x: start.x - 155, y: start.y + 115 },
    start,
  ];
  const prePts: Pt[] = [preMacro[0]];
  for (let i = 1; i < preMacro.length; i++) detail(preMacro[i - 1], preMacro[i], 13, prePts);

  return {
    fallMacro,
    riseMacro,
    preMacro,
    pre: polyline(prePts),
    fall: polyline(fallPts),
    rise: polyline(risePts),
    ghost: polyline(ghostPts),
  };
};

export const PATH = build();
export const FALL: Polyline = PATH.fall;
export const RISE: Polyline = PATH.rise;
export const START: Pt = PATH.fallMacro[0];
export const PERCH: Pt = PATH.fallMacro[PATH.fallMacro.length - 2];

const PERCH_DIST = FALL.length - PLUNGE_LEN;

/** Distance travelled along the fall at a frame. */
export const fallDist = (f: number): number =>
  track(f, [
    [0, 0],
    [30, PERCH_DIST * 0.31, E.linear],
    [T.hang, PERCH_DIST - 14, E.linear],
    [T.hang + 4, PERCH_DIST + 6, E.linear], // the hang: it barely moves
    [T.impact, FALL.length, E.in],
  ]);

/** Distance travelled along the rise at a frame. */
export const riseDist = (f: number): number => {
  const t0 = T.impact + T.hitStop;
  return track(f, [
    [t0, 0],
    [t0 + 13, DEFLECT_LEN, E.out],
    [T.pull1, DEFLECT_LEN + 560, E.linear],
    [T.pull2, DEFLECT_LEN + 1180, E.linear],
    [T.coinPush, DEFLECT_LEN + 1700, E.linear],
  ]);
};

/** The head of the line. */
export const head = (f: number): Pt =>
  f <= T.impact + T.hitStop ? pointAt(FALL, fallDist(f)) : pointAt(RISE, riseDist(f));

/** World y to illustrative price. */
export const priceAt = (y: number): number => MOCK.parryPrice - y * MOCK.usdPerWorldPx;
export const LIQ_PRICE = priceAt(LIQ_Y);
export const START_PRICE = priceAt(START.y);

/**
 * Margin health, 0 (liquidation) to 1 (safe). Illustrative: it reaches the
 * rescue point exactly as the line reaches the Parry line.
 */
export const TRIGGER = 0.1;
export const healthAtY = (y: number): number => {
  if (y >= 0) return clamp(TRIGGER * (1 - y / LIQ_Y));
  return TRIGGER + 0.76 * clamp(y / START.y);
};

// ---------------------------------------------------------------------------
// The camera that looks at the chart world.
// ---------------------------------------------------------------------------
export type WorldCam = {
  /** World point being looked at. */
  fx: number;
  fy: number;
  /** Where that point sits in the pane, in pane pixels. */
  sx: number;
  sy: number;
  zoom: number;
  /** Degrees. */
  rot: number;
};

const followPoint = (f: number): Pt => {
  // A moving average of the head: the camera pursues, it does not jitter.
  let x = 0;
  let y = 0;
  let n = 0;
  for (let k = -7; k <= 5; k++) {
    const p = head(Math.max(0, f + k));
    x += p.x;
    y += p.y;
    n++;
  }
  return { x: x / n, y: y / n };
};

export const worldCam = (f: number): WorldCam => {
  const fp = followPoint(Math.min(f, T.impact));
  // The camera gets to the impact point before the line does.
  const b = track(f, [
    [T.hang - 14, 0],
    [T.impact - 3, 1, E.inOut],
  ]);
  const fx = lerp(fp.x, 0, b);
  const fy = lerp(fp.y, 0, b);

  const sx = track(f, [
    [0, 1230],
    [T.hang - 14, 1130, E.linear],
    [T.impact - 3, 1130, E.inOut],
    [T.impact, 1120, E.linear],
    [T.markToBug, 950, E.outQuint],
    [T.getHit + 24, 1480, E.camera],
    [T.pull1, 1450, E.linear],
    [T.pull1End, 1240, E.camera],
    [T.pull2, 1200, E.linear],
  ]);
  const sy = track(f, [
    [0, 540],
    [T.hang - 14, 520, E.linear],
    [T.impact - 3, 724, E.inOut],
    [T.impact, 722, E.linear],
    [T.markToBug, 660, E.outQuint],
    [T.getHit + 24, 800, E.camera],
    [T.pull1, 812, E.linear],
    [T.pull1End, 800, E.camera],
    [T.pull2, 790, E.linear],
  ]);
  const zoom = track(f, [
    [0, 1.3],
    [44, 1.08, E.out],
    [T.hang - 14, 0.9, E.linear],
    [T.hang + 2, 0.7, E.inOut], // pull back: both lines and the perch in one frame
    [T.impact - 1, 0.74, E.linear],
    [T.impact + 3, 1.24, E.outExpo], // the hit
    [T.markToBug, 1.12, E.out],
    [T.getHit + 24, 0.47, E.camera],
    [T.pull1, 0.43, E.linear],
    [T.pull1End, 0.4, E.camera],
    [T.pull2, 0.37, E.linear],
    [T.coinPush, 0.35, E.linear],
  ]);
  const rot = track(f, [
    [0, -6],
    [T.hang - 14, -3, E.linear],
    [T.impact - 2, -1.2, E.inOut],
    [T.impact + 2, 1.6, E.out],
    [T.impact + 16, 0, E.inOut],
  ]);
  return { fx, fy, sx, sy, zoom, rot };
};

/** World point to pane pixels. */
export const project = (c: WorldCam, p: Pt): Pt => {
  const a = (c.rot * Math.PI) / 180;
  const dx = (p.x - c.fx) * c.zoom;
  const dy = (p.y - c.fy) * c.zoom;
  return {
    x: c.sx + dx * Math.cos(a) - dy * Math.sin(a),
    y: c.sy + dx * Math.sin(a) + dy * Math.cos(a),
  };
};

/** Pane pixels to world point. */
export const unproject = (c: WorldCam, p: Pt): Pt => {
  const a = (-c.rot * Math.PI) / 180;
  const dx = p.x - c.sx;
  const dy = p.y - c.sy;
  return {
    x: c.fx + (dx * Math.cos(a) - dy * Math.sin(a)) / c.zoom,
    y: c.fy + (dx * Math.sin(a) + dy * Math.cos(a)) / c.zoom,
  };
};

export const worldTransform = (c: WorldCam): string =>
  `translate(${c.sx.toFixed(2)} ${c.sy.toFixed(2)}) rotate(${c.rot.toFixed(3)}) scale(${c.zoom.toFixed(4)}) translate(${(-c.fx).toFixed(2)} ${(-c.fy).toFixed(2)})`;
