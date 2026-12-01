import { COPY, MOCK } from '../copy';
import { Flash, Shock, Sparks } from '../components/fx';
import { HealthBar } from '../components/HealthBar';
import { Haze } from '../components/Haze';
import { E, SPRING, clamp, fmt, hash, lerp, noise, ramp, shake, sp, usd } from '../lib/math';
import { pointAt, slice, toPath } from '../lib/polyline';
import { C, F, H, RGB, W, body, eyebrow, mixRgb, mono, rgba } from '../theme';
import { T } from '../timing';
import {
  FALL,
  LIQ_PRICE,
  LIQ_Y,
  PATH,
  RISE,
  START,
  TRIGGER,
  type WorldCam,
  fallDist,
  head,
  healthAtY,
  priceAt,
  project,
  riseDist,
  unproject,
  worldCam,
  worldTransform,
} from './price';

/** How far the liquidation line is pushed away once margin arrives (world px). */
export const LIQ_SHIFT = 200;
export const liqShift = (f: number): number => LIQ_SHIFT * sp(f, T.chip + 2, { damping: 15, stiffness: 120, mass: 1 });

/** Camera with the impact shake folded in. */
export const shakenCam = (f: number): WorldCam => {
  const c = worldCam(f);
  const ti = f - T.impact;
  const hit = shake(ti, 30, 4.5, 3);
  // A rumble that builds through the plunge.
  const r = ramp(f, T.hang + 3, T.impact) * (f < T.impact ? 1 : 0);
  return {
    ...c,
    sx: c.sx + hit.x + (hash(f, 71) - 0.5) * 9 * r,
    sy: c.sy + hit.y + (hash(f, 72) - 0.5) * 9 * r,
  };
};

/** A soft glow built from stacked strokes: cheap, and it scales with the line. */
const GLOW: [number, number][] = [
  [9, 0.2],
  [15, 0.12],
  [24, 0.075],
  [38, 0.045],
  [60, 0.025],
];
const Glow: React.FC<{ d: string; stroke: string; unit: number; gain?: number }> = ({ d, stroke, unit, gain = 1 }) => (
  <>
    {GLOW.map(([w, a]) => (
      <path
        key={w}
        d={d}
        fill="none"
        stroke={stroke}
        strokeOpacity={a * gain}
        strokeWidth={w * unit}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    ))}
  </>
);

const PRE_PATH = toPath(PATH.pre.pts);

const lineColorAt = (p: number): number[] =>
  p < 0.55 ? mixRgb(RGB.text2, RGB.warn, p / 0.55) : mixRgb(RGB.warn, RGB.down, (p - 0.55) / 0.45);

/**
 * The chart world: the price line, the two lines it is falling toward, and
 * everything that happens when they meet. It fills a 1920x1080 pane. In the
 * first act the pane *is* the frame; later it is the chart inside the
 * terminal, which is why stroke weights and type scale with `ui`.
 */
export const ChartWorld: React.FC<{
  frame: number;
  /** Multiplier for stroke weights and label sizes (the pane is shown smaller later). */
  ui?: number;
  /** 0 = full-frame film, 1 = chart pane inside the terminal. */
  term?: number;
}> = ({ frame: f, ui = 1, term = 0 }) => {
  const cam = shakenCam(f);
  const prev = shakenCam(f - 1);
  const z = cam.zoom;
  const px = (n: number) => (n * ui) / z;
  const ti = f - T.impact;
  const t0 = T.impact + T.hitStop;
  const falling = f <= t0;

  // ---- what is in view ----------------------------------------------------
  const corners = [
    unproject(cam, { x: 0, y: 0 }),
    unproject(cam, { x: W, y: 0 }),
    unproject(cam, { x: W, y: H }),
    unproject(cam, { x: 0, y: H }),
  ];
  const minX = Math.min(...corners.map((c) => c.x)) - 80;
  const maxX = Math.max(...corners.map((c) => c.x)) + 80;
  const minY = Math.min(...corners.map((c) => c.y)) - 80;
  const maxY = Math.max(...corners.map((c) => c.y)) + 80;

  // ---- grid: time every 160, price every $100 ------------------------------
  const VX = 160;
  const PRICE_STEP = 100;
  const yOfPrice = (p: number) => (MOCK.parryPrice - p) / MOCK.usdPerWorldPx;
  let minor = '';
  let major = '';
  for (let x = Math.ceil(minX / VX) * VX; x <= maxX; x += VX) {
    const seg = `M${x} ${minY.toFixed(0)}V${maxY.toFixed(0)}`;
    if (Math.round(x / VX) % 4 === 0) major += seg;
    else minor += seg;
  }
  const pHi = priceAt(minY);
  const pLo = priceAt(maxY);
  const priceLines: { y: number; p: number; major: boolean }[] = [];
  for (let p = Math.ceil(pLo / PRICE_STEP) * PRICE_STEP; p <= pHi; p += PRICE_STEP) {
    const y = yOfPrice(p);
    const isMajor = p % 500 === 0;
    priceLines.push({ y, p, major: isMajor });
    const seg = `M${minX.toFixed(0)} ${y.toFixed(1)}H${maxX.toFixed(0)}`;
    if (isMajor) major += seg;
    else minor += seg;
  }
  const minorFade = lerp(0.35, 1, ramp(z, 0.4, 0.8));

  // ---- the line -----------------------------------------------------------
  const fd = fallDist(f);
  const rd = riseDist(f);
  const h = head(f);
  const fallProgress = fd / FALL.length;
  const headRgb = falling ? lineColorAt(fallProgress) : RGB.lime;
  const speed = falling ? fd - fallDist(f - 1) : rd - riseDist(f - 1);
  const tailLen = speed * 2.6 + 10;
  const tail = falling ? slice(FALL, fd - tailLen, fd) : slice(RISE, rd - tailLen, rd);
  const fallPath = toPath(slice(FALL, 0, fd));
  const prePath = PRE_PATH;
  const risePts = falling ? [] : slice(RISE, 0, rd);
  const risePath = risePts.length > 1 ? toPath(risePts) : '';
  const areaPath =
    risePts.length > 1 ? `${risePath}L${risePts[risePts.length - 1].x.toFixed(1)} 0L0 0Z` : '';

  // ---- the two lines ------------------------------------------------------
  const liqY = LIQ_Y + liqShift(f) * term;
  const labelX = unproject(cam, { x: 44 * ui, y: project(cam, { x: 0, y: 0 }).y }).x;
  const flare = ti >= 0 ? Math.exp(-ti / 5) : 0;
  const armed = ti < 0 ? 0.5 + 0.5 * Math.sin(f * 0.55) : 0;
  const danger = clamp(1 - healthAtY(h.y) / 0.5) * (falling ? 1 : Math.exp(-(f - t0) / 8));

  // Light running along the Parry line: one hard pulse at the hit, then a heartbeat.
  const pulses: { x: number; a: number; len: number }[] = [];
  if (ti >= 0 && ti < 26) {
    const x = 120 + 230 * ti;
    pulses.push({ x, a: (1 - ti / 26) ** 1.2, len: 460 });
  }
  if (ti >= 30) {
    const tp = (ti - 30) % 54;
    if (tp < 40) pulses.push({ x: 60 + 96 * tp, a: 0.55 * (1 - tp / 40), len: 300 });
  }

  // ---- candles (terminal) -------------------------------------------------
  const candles: React.ReactNode[] = [];
  if (term > 0.001) {
    const segs: { a: { x: number; y: number }; b: { x: number; y: number }; live: boolean }[] = [];
    for (let i = 1; i < PATH.fallMacro.length; i++) {
      segs.push({ a: PATH.fallMacro[i - 1], b: PATH.fallMacro[i], live: false });
    }
    for (let i = 1; i < PATH.riseMacro.length; i++) {
      const a = PATH.riseMacro[i - 1];
      const b = PATH.riseMacro[i];
      if (h.x <= a.x) break;
      if (h.x < b.x) segs.push({ a, b: { x: b.x, y: h.y }, live: true });
      else segs.push({ a, b, live: false });
    }
    segs.forEach((s, i) => {
      const grow = sp(f, T.pull1 + 6 + i * 1.3, SPRING.snap);
      if (grow <= 0.001) return;
      const down = s.b.y > s.a.y;
      const col = down ? RGB.down : RGB.up;
      const cx = (s.a.x + s.b.x) / 2;
      const w = Math.min(Math.abs(s.b.x - s.a.x) * 0.5, 120);
      const yEnd = lerp(s.a.y, s.b.y, grow);
      const top = Math.min(s.a.y, yEnd);
      const bot = Math.max(s.a.y, yEnd);
      const wickUp = (24 + hash(i, 41) * 70) * grow;
      const wickDn = (24 + hash(i, 42) * 70) * grow;
      const a = term * (s.live ? 0.95 : 0.8);
      candles.push(
        <g key={i}>
          <line
            x1={cx}
            x2={cx}
            y1={top - wickUp}
            y2={bot + wickDn}
            stroke={rgba(col, a * 0.8)}
            strokeWidth={px(2)}
          />
          <rect
            x={cx - w / 2}
            y={top}
            width={w}
            height={Math.max(px(2), bot - top)}
            fill={rgba(col, a * 0.26)}
            stroke={rgba(col, a)}
            strokeWidth={px(1.6)}
          />
        </g>,
      );
    });
  }

  // ---- pane-space overlays --------------------------------------------------
  const impact = project(cam, { x: 0, y: 0 });
  const headPane = project(cam, h);
  const mark = priceAt(h.y) + noise(f * 0.9, 5) * 1.6;
  const pnl = (mark - MOCK.entry) * MOCK.size;
  const toLiq = ((mark - LIQ_PRICE) / mark) * 100;
  const health = healthAtY(h.y);

  // HUD: slides in on the cold open, is blown off the frame by the hit.
  const blow = E.out(ramp(ti, 1, 11));
  const hudIn = (i: number) => E.out(ramp(f, -5 + i * 2, 7 + i * 2));
  const vel = { x: cam.sx - prev.sx + (prev.fx - cam.fx) * z, y: cam.sy - prev.sy + (prev.fy - cam.fy) * z };
  const drift = { x: clamp(vel.x * 0.16, -16, 16), y: clamp(vel.y * 0.16, -16, 16) };
  const hudStyle = (i: number, dir: [number, number]): React.CSSProperties => ({
    position: 'absolute',
    opacity: hudIn(i) * (1 - blow),
    transform: `translate(${drift.x + dir[0] * (220 * blow + 30 * (1 - hudIn(i)))}px, ${drift.y + dir[1] * (220 * blow + 30 * (1 - hudIn(i)))}px) skewX(${-blow * dir[0] * 8}deg)`,
  });
  const showHud = term < 0.999 && blow < 0.999;
  const liqRgb = mixRgb(RGB.text, toLiq < 1.2 ? RGB.down : RGB.warn, ramp(toLiq, 2.6, 0.6));

  // Price axis labels down the right edge.
  const axisFade = E.out(ramp(f, -5, 9));
  const axisStep = z < 0.7 ? 200 : 100;
  const axis = priceLines
    .filter((l) => l.p % axisStep === 0)
    .map((l) => ({ p: l.p, y: project(cam, { x: unproject(cam, { x: W - 60, y: H / 2 }).x, y: l.y }).y }))
    .filter((l) => l.y > 16 && l.y < H - 16);

  // Near layer: dust streaks, smeared by how fast the camera is travelling.
  const travel = { x: cam.fx * z * 1.7, y: cam.fy * z * 1.7 };
  const smear = { x: (cam.fx - prev.fx) * z * 1.7, y: (cam.fy - prev.fy) * z * 1.7 };
  const smearLen = Math.hypot(smear.x, smear.y);
  const streaks: React.ReactNode[] = [];
  if (smearLen > 1.5 && term < 1) {
    const TW = W + 400;
    const TH = H + 400;
    for (let i = 0; i < 34; i++) {
      const bx = hash(i, 91) * TW;
      const by = hash(i, 92) * TH;
      const x = ((((bx - travel.x) % TW) + TW) % TW) - 200;
      const y = ((((by - travel.y) % TH) + TH) % TH) - 200;
      const depth = 0.5 + hash(i, 93) * 1.1;
      const a = clamp(smearLen / 60) * (0.1 + hash(i, 94) * 0.28) * (1 - term);
      streaks.push(
        <line
          key={i}
          x1={x}
          y1={y}
          x2={x + smear.x * depth * 0.9}
          y2={y + smear.y * depth * 0.9}
          stroke={rgba(RGB.text2, a)}
          strokeWidth={(1 + depth * 1.6) * ui}
          strokeLinecap="round"
        />,
      );
    }
  }

  // Far layer: a second, slower grid for depth.
  const farZoom = 0.55 + z * 0.18;
  const farT = `translate(${cam.sx} ${cam.sy}) rotate(${cam.rot}) scale(${farZoom}) translate(${-cam.fx * 0.32} ${-cam.fy * 0.32})`;
  const FAR = 520;
  const fx0 = cam.fx * 0.32;
  const fy0 = cam.fy * 0.32;
  const farHalfW = W / farZoom;
  const farHalfH = H / farZoom;
  let far = '';
  for (let x = Math.floor((fx0 - farHalfW) / FAR) * FAR; x <= fx0 + farHalfW; x += FAR)
    far += `M${x} ${(fy0 - farHalfH).toFixed(0)}V${(fy0 + farHalfH).toFixed(0)}`;
  for (let y = Math.floor((fy0 - farHalfH) / FAR) * FAR; y <= fy0 + farHalfH; y += FAR)
    far += `M${(fx0 - farHalfW).toFixed(0)} ${y}H${(fx0 + farHalfW).toFixed(0)}`;

  const ghostNumIn = E.out(ramp(f, -8, 8)) * (1 - ramp(f, T.getHit - 6, T.getHit + 10));
  const ghostX = -260 * ramp(f, 0, T.impact);
  const chip = sp(f, T.chip, SPRING.pop) * term;
  const chipPulse = ramp(f, T.chip, T.chip + 22);
  const dotIn = sp(f, T.impact + 6, SPRING.pop);
  const ringT = ti > 30 ? ((ti - 30) % 54) / 30 : 2;
  const ghostDraw = ramp(ti, 1, 13);
  const ghostA = ti < 0 ? 0 : lerp(0.9, 0.32, ramp(ti, 12, 60));

  return (
    <div style={{ position: 'absolute', left: 0, top: 0, width: W, height: H, overflow: 'hidden', background: C.page }}>
      {/* depth: a soft pool of light that follows the action */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: `radial-gradient(900px 700px at ${impact.x}px ${impact.y}px, ${rgba(RGB.lime, 0.05 + 0.1 * flare + (ti > 0 ? 0.03 : 0))}, transparent 70%), radial-gradient(1200px 900px at ${headPane.x}px ${headPane.y}px, ${rgba(headRgb, 0.07)}, transparent 70%)`,
        }}
      />
      {/* fog in the depths: colourless on the way down, lime once the line has been turned */}
      <Haze
        which="b"
        frame={f}
        opacity={(0.5 + 0.25 * flare) * (1 - 0.6 * term)}
        grey={1 - ramp(ti, 0, 10)}
        x={-cam.fx * z * 0.03}
        y={clamp(-cam.fy * z * 0.05, -80, 220)}
        scale={1.35}
      />
      {/* the price, enormous and faint, drifting behind everything */}
      {term < 1 && (
        <div
          style={mono(520, {
            position: 'absolute',
            left: -40 - cam.fx * z * 0.05 + ghostX,
            top: 250 - cam.fy * z * 0.04,
            fontWeight: 700,
            letterSpacing: '-0.06em',
            color: rgba(headRgb, (0.038 + 0.02 * danger) * (1 - term) * ghostNumIn),
            transform: `rotate(${cam.rot}deg)`,
          })}
        >
          {fmt(mark, 1)}
        </div>
      )}
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ position: 'absolute', inset: 0 }}>
        <defs>
          <linearGradient id="cw-fall" gradientUnits="userSpaceOnUse" x1={START.x} y1={START.y} x2={0} y2={0}>
            <stop offset="0" stopColor={C.text2} />
            <stop offset="0.55" stopColor={C.warn} />
            <stop offset="1" stopColor={C.down} />
          </linearGradient>
          <linearGradient id="cw-lime-band" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={C.lime} stopOpacity={0} />
            <stop offset="0.5" stopColor={C.lime} stopOpacity={1} />
            <stop offset="1" stopColor={C.lime} stopOpacity={0} />
          </linearGradient>
          <linearGradient id="cw-red-band" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={C.down} stopOpacity={0} />
            <stop offset="0.5" stopColor={C.down} stopOpacity={1} />
            <stop offset="1" stopColor={C.down} stopOpacity={0} />
          </linearGradient>
          <linearGradient id="cw-area-x" gradientUnits="userSpaceOnUse" x1={0} y1={0} x2={Math.max(1, h.x)} y2={0}>
            <stop offset="0" stopColor="#fff" stopOpacity={1} />
            <stop offset="0.55" stopColor="#fff" stopOpacity={0.75} />
            <stop offset="1" stopColor="#fff" stopOpacity={0} />
          </linearGradient>
          <mask id="cw-area-mask" maskUnits="userSpaceOnUse" x={-10} y={h.y - 400} width={Math.max(1, h.x) + 20} height={-h.y + 420}>
            <rect x={-10} y={h.y - 400} width={Math.max(1, h.x) + 20} height={-h.y + 420} fill="url(#cw-area-x)" />
          </mask>
          <linearGradient id="cw-area" gradientUnits="userSpaceOnUse" x1={0} y1={h.y} x2={0} y2={0}>
            <stop offset="0" stopColor={C.lime} stopOpacity={0.24} />
            <stop offset="1" stopColor={C.lime} stopOpacity={0} />
          </linearGradient>
        </defs>

        <g transform={farT}>
          <path d={far} fill="none" stroke="#ffffff" strokeOpacity={0.04} strokeWidth={2 / farZoom} />
        </g>

        <g transform={worldTransform(cam)}>
          <path d={minor} fill="none" stroke="#ffffff" strokeOpacity={0.05 * minorFade} strokeWidth={px(1)} />
          <path d={major} fill="none" stroke="#ffffff" strokeOpacity={0.1} strokeWidth={px(1)} />

          {areaPath && <path d={areaPath} fill="url(#cw-area)" mask="url(#cw-area-mask)" opacity={ramp(f, t0 + 4, t0 + 22)} />}
          {candles}

          {/* where the liquidation line was, once it has been pushed away */}
          {term > 0 && liqY - LIQ_Y > 2 && (
            <line
              x1={minX}
              x2={maxX}
              y1={LIQ_Y}
              y2={LIQ_Y}
              stroke={C.down}
              strokeOpacity={0.22}
              strokeWidth={px(1.5)}
              strokeDasharray={`${px(4)} ${px(12)}`}
            />
          )}
          {/* liquidation */}
          <rect
            x={minX}
            y={liqY - px(26 + 30 * danger)}
            width={maxX - minX}
            height={px(52 + 60 * danger)}
            fill="url(#cw-red-band)"
            opacity={0.16 + 0.3 * danger}
          />
          <line
            x1={minX}
            x2={maxX}
            y1={liqY}
            y2={liqY}
            stroke={C.down}
            strokeOpacity={0.9}
            strokeWidth={px(2.5)}
            strokeDasharray={`${px(14)} ${px(12)}`}
            strokeDashoffset={-f * px(1.4)}
          />
          <text
            x={labelX}
            y={liqY + px(30)}
            fill={C.down}
            style={{ fontFamily: `'${F.mono}'`, fontWeight: 600, fontSize: px(17), letterSpacing: '0.14em' }}
          >
            {COPY.chart.liquidation}
          </text>

          {/* the Parry line */}
          <rect
            x={minX}
            y={-px(70 + 150 * flare)}
            width={maxX - minX}
            height={px(140 + 300 * flare)}
            fill="url(#cw-lime-band)"
            opacity={0.12 + 0.3 * flare + 0.05 * armed}
          />
          <rect
            x={minX}
            y={-px(14 + 26 * flare)}
            width={maxX - minX}
            height={px(28 + 52 * flare)}
            fill="url(#cw-lime-band)"
            opacity={0.5 + 0.4 * flare + 0.15 * armed}
          />
          <line x1={minX} x2={maxX} y1={0} y2={0} stroke={C.lime} strokeWidth={px(3 + 7 * flare)} />
          {pulses.map((p, i) => (
            <g key={i}>
              {[1, -1].map((dir) => (
                <line
                  key={dir}
                  x1={dir * p.x}
                  x2={dir * (p.x + p.len)}
                  y1={0}
                  y2={0}
                  stroke="#ffffff"
                  strokeOpacity={p.a}
                  strokeWidth={px(5)}
                  strokeLinecap="round"
                />
              ))}
            </g>
          ))}
          <text
            x={labelX}
            y={-px(16)}
            fill={C.lime}
            style={{ fontFamily: `'${F.mono}'`, fontWeight: 600, fontSize: px(17), letterSpacing: '0.14em' }}
          >
            {COPY.chart.parryLine}
          </text>

          {/* where it was heading */}
          {ti > 0 && (
            <path
              d={toPath(slice(PATH.ghost, 0, PATH.ghost.length * ghostDraw))}
              fill="none"
              stroke={C.down}
              strokeOpacity={ghostA * (1 - 0.6 * term)}
              strokeWidth={px(3)}
              strokeDasharray={`${px(4)} ${px(11)}`}
              strokeLinecap="round"
            />
          )}

          {/* the fall */}
          <Glow d={prePath} stroke={C.text2} unit={px(1)} gain={0.9} />
          <path d={prePath} fill="none" stroke={C.text2} strokeWidth={px(5.5)} strokeLinejoin="round" strokeLinecap="round" />
          <Glow d={fallPath} stroke="url(#cw-fall)" unit={px(1)} gain={0.9} />
          <path d={fallPath} fill="none" stroke="url(#cw-fall)" strokeWidth={px(5.5)} strokeLinejoin="round" strokeLinecap="round" />

          {/* the rise */}
          {risePath && (
            <>
              <Glow d={risePath} stroke={C.lime} unit={px(1)} gain={1.15} />
              <path d={risePath} fill="none" stroke={C.lime} strokeWidth={px(6)} strokeLinejoin="round" strokeLinecap="round" />
            </>
          )}

          {/* the head: a comet whose tail is as long as it is fast */}
          {tail.length > 1 && (
            <>
              <Glow d={toPath(tail)} stroke={rgba(headRgb, 1)} unit={px(1.5)} gain={1.6} />
              <path d={toPath(tail)} fill="none" stroke={rgba(mixRgb(headRgb, RGB.white, 0.8), 0.98)} strokeWidth={px(7)} strokeLinejoin="round" strokeLinecap="round" />
            </>
          )}
          <circle cx={h.x} cy={h.y} r={px(46)} fill={rgba(headRgb, 0.08)} />
          <circle cx={h.x} cy={h.y} r={px(26)} fill={rgba(headRgb, 0.2)} />
          <circle cx={h.x} cy={h.y} r={px(9)} fill="#ffffff" />

          {/* impact */}
          <Shock t={ti} stroke={ui / z} />
          <Sparks t={ti} seed={7} stroke={ui / z} />
          {ti > 2 && (
            <>
              {ringT < 1 && (
                <circle r={px(12 + 60 * E.out(ringT))} fill="none" stroke={C.lime} strokeOpacity={0.7 * (1 - ringT)} strokeWidth={px(2.5)} />
              )}
              <circle r={px(10) * dotIn} fill={C.lime} stroke={C.panel} strokeWidth={px(4)} />
            </>
          )}
        </g>

        {/* near dust */}
        <g>{streaks}</g>
      </svg>

      {/* danger closing in from the edges */}
      {danger > 0.01 && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: `radial-gradient(ellipse at center, transparent 45%, ${rgba(RGB.down, 0.3 * danger * (0.8 + 0.2 * noise(f * 0.8, 3)))} 100%)`,
          }}
        />
      )}

      <Flash t={ti} x={impact.x} y={impact.y} />
      {ti >= 0 && ti < 3 && (
        <div style={{ position: 'absolute', inset: 0, background: rgba(RGB.lime, ti === 0 ? 0.38 : ti === 1 ? 0.2 : 0.08), mixBlendMode: 'screen' }} />
      )}

      {/* price axis */}
      <div style={{ position: 'absolute', inset: 0, opacity: axisFade }}>
        {axis.map((l) => (
          <span
            key={l.p}
            style={mono(15 * ui, {
              position: 'absolute',
              right: 22 * ui,
              top: l.y - 8 * ui,
              color: l.p % 500 === 0 ? C.text2 : C.text3,
              opacity: l.p % 500 === 0 ? 0.9 : 0.7,
            })}
          >
            {fmt(l.p, 0)}
          </span>
        ))}
        <span
          style={mono(16 * ui, {
            position: 'absolute',
            right: 12 * ui,
            top: clamp(headPane.y, 20, H - 20) - 15 * ui,
            padding: `${7 * ui}px ${10 * ui}px`,
            borderRadius: 6 * ui,
            fontWeight: 700,
            background: rgba(headRgb, 1),
            color: falling && fallProgress > 0.5 ? C.page : C.limeInk,
            boxShadow: `0 0 ${18 * ui}px ${rgba(headRgb, 0.5)}`,
          })}
        >
          {fmt(mark, 1)}
        </span>
      </div>

      {/* what Parry did */}
      {chip > 0.001 && (
        <div
          style={{
            position: 'absolute',
            left: impact.x,
            top: impact.y + 30 * ui,
            transform: `translate(-50%, 0) scale(${chip})`,
            transformOrigin: '50% -20%',
          }}
        >
          <div
            style={{
              position: 'absolute',
              left: '50%',
              top: -30 * ui,
              width: 3 * ui,
              height: 30 * ui,
              marginLeft: -1.5 * ui,
              background: C.lime,
            }}
          />
          <div
            style={{
              position: 'absolute',
              inset: 0,
              borderRadius: 999,
              border: `${3 * ui}px solid ${C.lime}`,
              opacity: (1 - chipPulse) * 0.9,
              transform: `scale(${1 + chipPulse * 0.35}, ${1 + chipPulse * 0.9})`,
            }}
          />
          <div
            style={mono(34 * ui, {
              position: 'relative',
              fontWeight: 700,
              color: C.limeInk,
              background: C.lime,
              padding: `${17 * ui}px ${30 * ui}px`,
              borderRadius: 999,
              boxShadow: `0 0 ${50 * ui}px ${rgba(RGB.lime, 0.45)}, 0 ${10 * ui}px ${30 * ui}px rgba(0,0,0,0.5)`,
            })}
          >
            {COPY.chart.chip}
          </div>
        </div>
      )}

      {/* the HUD of the cold open */}
      {showHud && (
        <>
          {/* shade behind the readouts so the line never fights the numbers */}
          <div
            style={{
              position: 'absolute',
              inset: 0,
              opacity: 1 - blow,
              background: `radial-gradient(760px 420px at 250px 170px, ${rgba([9, 10, 12], 0.78)} 0%, ${rgba([9, 10, 12], 0.5)} 50%, transparent 100%), radial-gradient(900px 260px at 380px 1010px, ${rgba([9, 10, 12], 0.7)} 0%, transparent 100%)`,
            }}
          />
          <div style={{ ...hudStyle(0, [-1, -0.5]), left: 72, top: 60 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
              <span style={body(32, { fontWeight: 600, color: C.text })}>{COPY.chart.market}</span>
              <span
                style={mono(17, {
                  fontWeight: 600,
                  color: C.lime,
                  background: rgba(RGB.lime, 0.12),
                  padding: '7px 10px',
                  borderRadius: 5,
                  letterSpacing: '0.04em',
                })}
              >
                {COPY.chart.side}
              </span>
              <span
                style={eyebrow(13, {
                  color: C.text3,
                  border: `1px solid ${C.borderStrong}`,
                  padding: '7px 9px',
                  borderRadius: 5,
                })}
              >
                {COPY.chart.example}
              </span>
            </div>
            <div style={eyebrow(14, { color: C.text3, marginTop: 30 })}>{COPY.chart.mark}</div>
            <div
              style={mono(92, {
                fontWeight: 600,
                marginTop: 10,
                letterSpacing: '-0.03em',
                color: rgba(mixRgb(RGB.text, RGB.down, danger * 0.75), 1),
              })}
            >
              {fmt(mark, 1)}
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 14, marginTop: 20 }}>
              <span style={eyebrow(14, { color: C.text3 })}>{COPY.chart.pnl}</span>
              <span style={mono(30, { fontWeight: 600, color: C.down })}>{usd(pnl, 2)}</span>
            </div>
          </div>

          <div style={{ ...hudStyle(1, [1, -0.5]), right: 150, top: 64, textAlign: 'right' }}>
            <div style={eyebrow(14, { color: C.text3 })}>{COPY.chart.toLiq}</div>
            <div style={mono(56, { fontWeight: 600, marginTop: 12, color: rgba(liqRgb, 1), letterSpacing: '-0.02em' })}>
              {toLiq.toFixed(2)}%
            </div>
          </div>

          <div style={{ ...hudStyle(2, [-0.4, 1]), left: 72, bottom: 58 }}>
            <HealthBar health={health} trigger={TRIGGER} width={760} />
          </div>
        </>
      )}
    </div>
  );
};

/** Head of the line in pane pixels (used by layers outside the pane). */
export const headInPane = (f: number) => project(shakenCam(f), head(f));
export const impactInPane = (f: number) => project(shakenCam(f), { x: 0, y: 0 });
export { pointAt };
