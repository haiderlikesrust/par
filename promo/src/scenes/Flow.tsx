import { COPY } from '../copy';
import { E, SPRING, clamp, hash, ramp, sp, usd } from '../lib/math';
import { type Polyline, flatten, pointAt, slice, toPath } from '../lib/polyline';
import { COIN, PANEL, POOL, QUEUE } from '../stage';
import { C, H, RGB, W, display, eyebrow, mono, rgba } from '../theme';
import { T } from '../timing';

// ---------------------------------------------------------------------------
// Pipes: where the money runs, in stage pixels.
// ---------------------------------------------------------------------------
const poolL = POOL.x - POOL.w / 2;
const poolR = POOL.x + POOL.w / 2;
const panelL = PANEL.cx - (PANEL.w * PANEL.scale) / 2;
const queueFrontY = QUEUE.y + QUEUE.cardH / 2;
const coinR = COIN.x + COIN.size * 0.43;

const PIPE_FEES = flatten([
  [
    { x: coinR, y: COIN.y },
    { x: coinR + 130, y: COIN.y - 90 },
    { x: poolL - 130, y: POOL.y + 90 },
    { x: poolL - 4, y: POOL.y },
  ],
]);
const JX = poolR + 96;
const PIPE_TOPUP = flatten([
  [
    { x: poolR + 4, y: POOL.y },
    { x: JX, y: POOL.y },
    { x: JX, y: PANEL.cy },
    { x: panelL - 6, y: PANEL.cy },
  ],
]);
const PIPE_QUEUE = flatten([
  [
    { x: poolR + 4, y: POOL.y },
    { x: JX, y: POOL.y },
    { x: JX, y: queueFrontY },
    { x: QUEUE.x - 6, y: queueFrontY },
  ],
]);

type Stream = { pipe: Polyline; start: number; speed: number; spacing: number; size: number; seed: number };
const STREAMS: Record<'fees' | 'topup' | 'queue', Stream> = {
  fees: { pipe: PIPE_FEES, start: T.feeStart, speed: 15, spacing: 21, size: 6.5, seed: 1 },
  topup: { pipe: PIPE_TOPUP, start: T.splitStart, speed: 15, spacing: 20, size: 6.5, seed: 2 },
  queue: { pipe: PIPE_QUEUE, start: T.splitStart, speed: 13, spacing: 46, size: 6, seed: 3 },
};

/** How far the lit front has run along a pipe. */
const front = (s: Stream, f: number) => clamp((f - s.start) * s.speed, 0, s.pipe.length);

const Pipe: React.FC<{ s: Stream; f: number; width: number; reveal: number }> = ({ s, f, width, reveal }) => {
  const lit = front(s, f);
  const d = toPath(s.pipe.pts);
  const litD = lit > 1 ? toPath(slice(s.pipe, 0, lit)) : '';
  // Particles: an endless stream, each one a short comet.
  const travelled = (f - s.start) * s.speed;
  const out: React.ReactNode[] = [];
  if (travelled > 0) {
    const i1 = Math.floor(travelled / s.spacing);
    const i0 = Math.max(0, Math.ceil((travelled - s.pipe.length) / s.spacing));
    for (let i = i0; i <= i1; i++) {
      const jitter = (hash(i, s.seed) - 0.5) * s.spacing * 0.7;
      const dist = travelled - i * s.spacing + jitter;
      if (dist < 0 || dist > s.pipe.length) continue;
      const a = pointAt(s.pipe, dist);
      const b = pointAt(s.pipe, dist - s.speed * 1.5);
      const off = (hash(i, s.seed, 7) - 0.5) * width * 1.6;
      const big = hash(i, s.seed, 9) > 0.8;
      const edge = Math.min(1, dist / 30, (s.pipe.length - dist) / 30);
      out.push(
        <line
          key={i}
          x1={a.x}
          y1={a.y + off}
          x2={b.x}
          y2={b.y + off}
          stroke={big ? '#ffffff' : C.lime}
          strokeOpacity={clamp(edge) * (big ? 0.95 : 0.9)}
          strokeWidth={s.size * (big ? 1.25 : 0.8 + hash(i, s.seed, 4) * 0.5)}
          strokeLinecap="round"
        />,
      );
    }
  }
  const head = lit > 1 && lit < s.pipe.length ? pointAt(s.pipe, lit) : null;
  return (
    <g opacity={reveal}>
      <path d={d} fill="none" stroke={C.border} strokeWidth={width + 10} strokeLinecap="round" />
      <path d={d} fill="none" stroke={C.page} strokeWidth={width + 4} strokeLinecap="round" />
      {litD && (
        <>
          <path d={litD} fill="none" stroke={C.lime} strokeOpacity={0.1} strokeWidth={width + 30} strokeLinecap="round" />
          <path d={litD} fill="none" stroke={C.lime} strokeOpacity={0.22} strokeWidth={width + 6} strokeLinecap="round" />
        </>
      )}
      {out}
      {head && (
        <>
          <circle cx={head.x} cy={head.y} r={26} fill={rgba(RGB.lime, 0.25)} />
          <circle cx={head.x} cy={head.y} r={9} fill="#ffffff" />
        </>
      )}
    </g>
  );
};

// ---------------------------------------------------------------------------
// The pool
// ---------------------------------------------------------------------------
const Pool: React.FC<{ f: number; reveal: number }> = ({ f, reveal }) => {
  const x = POOL.x - POOL.w / 2;
  const y = POOL.y - POOL.h / 2;
  const fill = sp(f, T.poolArrive, { damping: 12, stiffness: 60, mass: 1.2 });
  const drain = 0.06 * ramp(f, T.splitStart, T.splitStart + 30);
  const level = 0.14 + 0.56 * fill - drain + 0.012 * Math.sin(f * 0.21);
  const top = y + POOL.h * (1 - level);
  const arriving = f >= T.poolArrive ? 1 : 0;
  const amp = (3 + 9 * arriving * (0.5 + 0.5 * Math.exp(-(f - T.poolArrive) / 30))) * (1 + 0.3 * Math.sin(f * 0.13));
  let wave = `M${x} ${y + POOL.h}L${x} ${top}`;
  for (let i = 0; i <= 22; i++) {
    const px = x + (POOL.w * i) / 22;
    const py = top + Math.sin(i * 0.9 + f * 0.33) * amp + Math.sin(i * 0.37 - f * 0.21) * amp * 0.6;
    wave += `L${px.toFixed(1)} ${py.toFixed(1)}`;
  }
  wave += `L${x + POOL.w} ${y + POOL.h}Z`;
  const bright = 0.25 + 0.75 * clamp(fill);
  const thump = Math.exp(-Math.max(0, f - T.poolArrive) / 6) * arriving;
  // Bubbles rising through the pool.
  const bubbles: React.ReactNode[] = [];
  for (let i = 0; i < 12; i++) {
    const period = 34 + hash(i, 61) * 30;
    const k = ((f + hash(i, 62) * period) % period) / period;
    const bx = x + 26 + hash(i, 63) * (POOL.w - 52) + Math.sin(f * 0.1 + i) * 6;
    const by = y + POOL.h - 14 - k * (POOL.h * level - 24);
    if (by < top + 10) continue;
    bubbles.push(<circle key={i} cx={bx} cy={by} r={2.5 + hash(i, 64) * 4} fill={C.limeInk} opacity={0.35 * (1 - k) * bright} />);
  }
  return (
    <g opacity={reveal} transform={`translate(${POOL.x} ${POOL.y}) scale(${1 + 0.05 * thump}) translate(${-POOL.x} ${-POOL.y})`}>
      <defs>
        <clipPath id="pool-clip">
          <rect x={x} y={y} width={POOL.w} height={POOL.h} rx={34} />
        </clipPath>
        <linearGradient id="pool-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={C.lime} stopOpacity={0.95} />
          <stop offset="1" stopColor={C.lime} stopOpacity={0.45} />
        </linearGradient>
      </defs>
      <rect x={x - 26} y={y - 26} width={POOL.w + 52} height={POOL.h + 52} rx={56} fill={rgba(RGB.lime, 0.05 * bright + 0.08 * thump)} />
      <rect x={x} y={y} width={POOL.w} height={POOL.h} rx={34} fill={C.panel} />
      <g clipPath="url(#pool-clip)">
        <path d={wave} fill="url(#pool-fill)" opacity={bright} />
        {bubbles}
        <rect x={x + 18} y={y} width={22} height={POOL.h} fill="#ffffff" opacity={0.05} />
      </g>
      <rect x={x} y={y} width={POOL.w} height={POOL.h} rx={34} fill="none" stroke={rgba(RGB.lime, 0.25 + 0.5 * clamp(fill))} strokeWidth={3} />
    </g>
  );
};

// ---------------------------------------------------------------------------
// The refund queue: first in, first out.
// ---------------------------------------------------------------------------
const CYCLE = 31;
const FILL_PART = 0.66;
const amountOf = (id: number) => 180 + Math.round((hash(id, 81) * 760) / 5) * 5;

const Queue: React.FC<{ f: number; reveal: number }> = ({ f, reveal }) => {
  const tau = f - T.queueStart;
  const n = tau < 0 ? 0 : Math.floor(tau / CYCLE);
  const p = tau < 0 ? 0 : (tau % CYCLE) / CYCLE;
  const advance = E.inOut(ramp(p, FILL_PART + 0.1, 1));
  const cards: React.ReactNode[] = [];
  for (let slot = 0; slot <= QUEUE.slots; slot++) {
    const id = n + slot;
    const pos = slot - advance; // moves up one slot as the front card leaves
    const isFront = slot === 0;
    const isNew = slot === QUEUE.slots;
    const progress = isFront && tau >= 0 ? clamp(p / FILL_PART) : 0;
    const paid = isFront && p >= FILL_PART && tau >= 0;
    const leave = isFront ? E.in(ramp(p, FILL_PART + 0.08, 1)) : 0;
    const enter = sp(f, T.pull2 + 16 + slot * 3, SPRING.snap);
    const y = QUEUE.y + (isFront ? 0 : pos) * (QUEUE.cardH + QUEUE.gap);
    const opacity = (isNew ? advance : 1) * (1 - leave) * clamp(enter) * (1 - Math.max(0, pos - 2.4) * 0.5);
    if (opacity <= 0.01) continue;
    const flash = paid ? clamp(1 - (p - FILL_PART) / 0.16) : 0;
    const amount = amountOf(id);
    const shownPos = isFront ? 1 : Math.max(1, Math.round(pos + 1));
    cards.push(
      <div
        key={id}
        style={{
          position: 'absolute',
          left: QUEUE.x + (1 - enter) * 120 + leave * 190,
          top: y,
          width: QUEUE.w,
          height: QUEUE.cardH,
          borderRadius: 14,
          background: paid ? rgba(RGB.lime, 0.16 + 0.5 * flash) : C.panel,
          border: `2px solid ${paid ? C.lime : isFront && tau >= 0 ? rgba(RGB.lime, 0.5) : C.border}`,
          boxShadow: paid ? `0 0 ${40 * (0.4 + flash)}px ${rgba(RGB.lime, 0.5)}` : undefined,
          opacity,
          overflow: 'hidden',
          transform: `scale(${1 + 0.05 * flash})`,
        }}
      >
        {/* fill */}
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: `${progress * 100}%`,
            background: `linear-gradient(90deg, ${rgba(RGB.lime, 0.1)}, ${rgba(RGB.lime, 0.3)})`,
            borderRight: progress > 0.01 && progress < 0.995 ? `3px solid ${C.lime}` : undefined,
          }}
        />
        <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', padding: '0 22px', gap: 18 }}>
          <span style={mono(22, { color: isFront && tau >= 0 ? C.lime : C.text3, fontWeight: 700, width: 44 })}>#{shownPos}</span>
          <span style={mono(25, { color: C.text, fontWeight: 600 })}>
            {isFront && tau >= 0 && !paid ? usd(amount * progress, 2, false) : usd(amount, 2, false)}
            <span style={{ color: C.text3, fontWeight: 500 }}>{isFront && tau >= 0 && !paid ? ` / ${usd(amount, 2, false)}` : ''}</span>
          </span>
          <span style={eyebrow(17, { marginLeft: 'auto', color: paid ? C.lime : C.text3, fontWeight: 700 })}>
            {paid ? COPY.flow.paid : isFront && tau >= 0 ? `${Math.round(progress * 100)}%` : 'Waiting'}
          </span>
        </div>
      </div>,
    );
  }
  return <div style={{ opacity: reveal }}>{cards}</div>;
};

// ---------------------------------------------------------------------------
// Words on the diagram
// ---------------------------------------------------------------------------
const Words: React.FC<{ text: string; f: number; at: number; out: number; size: number; color: string; x: number; y: number }> = ({
  text,
  f,
  at,
  out,
  size,
  color,
  x,
  y,
}) => {
  if (f < at - 1 || f > out + 16) return null;
  const words = text.split(' ');
  return (
    <div style={{ position: 'absolute', left: x, top: y, display: 'flex', gap: size * 0.24, ...display(size, { color }) }}>
      {words.map((w, i) => {
        const s = sp(f, at + i * 2.5, SPRING.pop);
        const o = E.in(ramp(f, out + i * 1.5, out + 8 + i * 1.5));
        return (
          <span key={i} style={{ display: 'inline-block', overflow: 'hidden', padding: `${size * 0.12}px ${size * 0.14}px ${size * 0.1}px 0`, margin: `${-size * 0.12}px 0` }}>
            <span
              style={{
                display: 'inline-block',
                transform: `translateY(${(1 - s) * 110 - o * 120}%) skewX(${(1 - s) * -16}deg)`,
                opacity: clamp(s * 3) * (1 - o),
              }}
            >
              {w}
            </span>
          </span>
        );
      })}
    </div>
  );
};

const Label: React.FC<{ x: number; y: number; f: number; at: number; children: React.ReactNode; align?: 'left' | 'center'; size?: number; color?: string }> = ({
  x,
  y,
  f,
  at,
  children,
  align = 'left',
  size = 22,
  color = C.text2,
}) => {
  const s = sp(f, at, SPRING.snap);
  return (
    <div
      style={{
        position: 'absolute',
        left: x,
        top: y,
        transform: `translate(${align === 'center' ? '-50%' : '0'}, ${(1 - s) * 16}px)`,
        opacity: clamp(s),
        ...eyebrow(size, { color, fontWeight: 600 }),
      }}
    >
      {children}
    </div>
  );
};

const Percent: React.FC<{ x: number; y: number; f: number; value: number }> = ({ x, y, f, value }) => {
  const s = sp(f, T.splitStart + 8, SPRING.pop);
  const count = Math.round(value * clamp(ramp(f, T.splitStart + 6, T.splitStart + 24)));
  return (
    <div
      style={{
        position: 'absolute',
        left: x,
        top: y,
        transform: `scale(${s})`,
        transformOrigin: '0% 100%',
        opacity: clamp(s * 2),
        ...mono(46, { color: C.lime, fontWeight: 700, letterSpacing: '-0.03em', textShadow: `0 0 30px ${rgba(RGB.lime, 0.45)}` }),
      }}
    >
      {count}
      <span style={{ fontSize: 30, marginLeft: 2 }}>%</span>
    </div>
  );
};

/**
 * The money story, as moving matter: fees leave the coin, fill the pool, and
 * the pool splits 70 / 30 into margin top-ups (the terminal we just left)
 * and the refund queue. Everything here is in stage pixels.
 */
export const Flow: React.FC<{ frame: number }> = ({ frame: f }) => {
  if (f < T.pull2 - 2 || f > T.coinSettle + 4) return null;
  const reveal = ramp(f, T.pull2 + 4, T.pull2 + 24) * (1 - ramp(f, T.coinPush + 8, T.coinSettle - 14));
  const arrive = f - T.topUpArrive;
  const arriveRing = arrive >= 0 ? (arrive % 26) / 26 : 2;
  const termL = panelL;
  const topUpsY = PANEL.cy + (PANEL.h * PANEL.scale) / 2 + 40;
  // Once the split is counted, the labels step aside for the big number.
  const pctShift = 112 * sp(f, T.splitStart + 6, SPRING.snap);
  return (
    <div style={{ position: 'absolute', left: 0, top: 0, width: W, height: H }}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ position: 'absolute', inset: 0, overflow: 'visible' }}>
        <Pipe s={STREAMS.fees} f={f} width={9} reveal={reveal} />
        <Pipe s={STREAMS.queue} f={f} width={6} reveal={reveal} />
        <Pipe s={STREAMS.topup} f={f} width={10} reveal={reveal} />
        <Pool f={f} reveal={reveal} />
        {arriveRing < 1 && (
          <circle
            cx={termL - 6}
            cy={PANEL.cy}
            r={10 + 46 * E.out(arriveRing)}
            fill="none"
            stroke={C.lime}
            strokeOpacity={(1 - arriveRing) * 0.8 * reveal}
            strokeWidth={3}
          />
        )}
      </svg>

      <Queue f={f} reveal={reveal} />

      <div style={{ opacity: reveal }}>
        <Label x={COIN.x} y={COIN.y + COIN.size / 2 + 26} f={f} at={T.pull2 + 22} align="center" size={19}>
          <span style={{ color: C.lime }}>{COPY.token}</span>
          {COPY.flow.source.replace(COPY.token, '')}
        </Label>
        <Label x={POOL.x} y={POOL.y - POOL.h / 2 - 50} f={f} at={T.pull2 + 26} align="center" size={22} color={C.text}>
          {COPY.flow.pool}
        </Label>
        <Label x={termL + pctShift} y={topUpsY} f={f} at={T.pull2 + 30} size={22} color={C.text}>
          {COPY.flow.topUps}
        </Label>
        <Label x={QUEUE.x + pctShift} y={QUEUE.y - 44} f={f} at={T.pull2 + 34} size={22} color={C.text}>
          {COPY.flow.queue}
        </Label>
        <Label x={QUEUE.x + QUEUE.w - 96} y={QUEUE.y - 42} f={f} at={T.pull2 + 38} size={15} color={C.text3}>
          <span style={{ border: `1.5px solid ${C.borderStrong}`, borderRadius: 5, padding: '5px 8px' }}>{COPY.flow.exampleTag}</span>
        </Label>
        <Percent x={termL} y={topUpsY - 21} f={f} value={70} />
        <Percent x={QUEUE.x} y={QUEUE.y - 65} f={f} value={30} />
      </div>

      <Words text={COPY.flow.caption1} f={f} at={T.flowCaption1} out={T.flowCaption1Out} size={66} color={C.text} x={112} y={196} />
      <Words text={COPY.flow.caption2a} f={f} at={T.flowCaption2} out={T.flowOut} size={40} color={C.text} x={428} y={850} />
      <Words text={COPY.flow.caption2b} f={f} at={T.flowCaption2 + 9} out={T.flowOut + 3} size={40} color={C.lime} x={428} y={898} />
    </div>
  );
};
