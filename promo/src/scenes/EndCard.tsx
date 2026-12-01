import { COPY } from '../copy';
import { Flash, Shock, Sparks } from '../components/fx';
import { BAR, LINE, LOCKUP, MARK_H, MARK_W, STRIKE, STRIKE_TIP, scaleAbout, wordmarkStyle } from '../components/Logo';
import { E, SPRING, clamp, hash, lerp, ramp, shake, sp } from '../lib/math';
import { polyline, slice, toPath } from '../lib/polyline';
import { C, F, H, RGB, W, body, display, eyebrow, rgba } from '../theme';
import { DURATION, T } from '../timing';
import { ARM_IN, ARM_OUT } from '../world/price';

// ---- lockup geometry (wordmark font size S; the mark is 0.94 of it) --------
const S = 190;
const BASE = 530; // baseline of the wordmark = bottom of the mark
const MARK_PX_H = S * LOCKUP.markRatio;
const U = MARK_PX_H / MARK_H; // px per mark unit
const MARK_PX_W = MARK_W * U;
const GAP = S * LOCKUP.gapEm;
const WORD_W = 790; // measured width of PARRY at this size
const LOCKUP_W = MARK_PX_W + GAP + WORD_W;
const X0 = (W - LOCKUP_W) / 2; // left edge of the mark in the finished lockup
const MARK_TOP = BASE - MARK_PX_H;
/** The mark first lands in the middle of the frame, then makes room for the wordmark. */
const CENTRE_SHIFT = W / 2 - (X0 + MARK_PX_W / 2);

/** The line the coin tips into: the centre of the mark's bar. */
export const END_LINE_Y = MARK_TOP + BAR.cy * U;
const LIQ_END_Y = END_LINE_Y + 74;
const BAR_TOP = MARK_TOP + BAR.y0 * U;

// The price line that comes in for the last hit, in frame pixels, relative to the impact.
const fallIn = polyline([
  { x: -ARM_IN.x * 400 - 470, y: -ARM_IN.y * 400 - 250 },
  { x: -ARM_IN.x * 400 - 330, y: -ARM_IN.y * 400 - 80 },
  { x: -ARM_IN.x * 400 - 240, y: -ARM_IN.y * 400 - 150 },
  { x: -ARM_IN.x * 400 - 110, y: -ARM_IN.y * 400 + 40 },
  { x: -ARM_IN.x * 400, y: -ARM_IN.y * 400 },
  { x: -ARM_IN.x * 190 - 6, y: -ARM_IN.y * 190 },
  { x: 0, y: 0 },
]);
const riseOut = polyline([
  { x: 0, y: 0 },
  { x: ARM_OUT.x * 260 + 6, y: ARM_OUT.y * 260 },
  { x: ARM_OUT.x * 560 - 8, y: ARM_OUT.y * 560 },
  { x: ARM_OUT.x * 1000, y: ARM_OUT.y * 1000 },
]);

export const endShake = (f: number) => shake(f - T.endImpact, 22, 4.5, 77);

const Rise: React.FC<{ children: string; f: number; at: number; i: number; color?: string }> = ({ children, f, at, i, color }) => {
  const s = sp(f, at + i * 2.4, SPRING.pop);
  return (
    <span style={{ display: 'inline-block', overflow: 'hidden', padding: '0.12em 0.14em 0.1em 0', margin: '-0.12em 0' }}>
      <span
        style={{
          display: 'inline-block',
          color,
          transform: `translateY(${(1 - s) * 115}%) skewX(${(1 - s) * -16}deg)`,
          opacity: clamp(s * 3),
        }}
      >
        {children}
      </span>
    </span>
  );
};

/**
 * The end card. The coin has tipped over into a lime line; the price line
 * falls on it one last time, is turned away, and that geometry thickens into
 * the mark. The wordmark slides out from behind it, then the tagline.
 */
export const EndCard: React.FC<{ frame: number }> = ({ frame: f }) => {
  if (f < T.endLine) return null;
  const ti = f - T.endImpact;

  // The mark starts centred and slides left as the wordmark arrives.
  const settle = sp(f, T.endWordmark, { damping: 17, stiffness: 120, mass: 0.9 });
  const shift = CENTRE_SHIFT * (1 - settle);
  const markX = X0 + shift;
  const impact = { x: markX + STRIKE_TIP.x * U, y: BAR_TOP };

  // 1 · the line: shoots out from where the coin tipped over.
  const lineGrow = E.outQuint(ramp(f, T.endLine, T.endLine + 8));
  const contract = sp(f, T.endImpact + 2, SPRING.snap); // then gathers into the bar
  const barW = (BAR.x1 - BAR.x0) * U;
  const barH = (BAR.y1 - BAR.y0) * U;
  const flare = ti >= 0 ? Math.exp(-ti / 5) : 0;
  const lineH = lerp(4 + 10 * flare, barH, contract);
  const lineScaleX = lerp((W * 2.4 * lineGrow) / barW, 1, contract);

  // 2 · the price line comes in, hits, is turned away.
  const inDist = fallIn.length * (0.1 + 0.9 * ramp(f, T.endLine, T.endImpact) ** 1.7);
  const outDist = riseOut.length * E.out(ramp(f, T.endImpact + 1, T.endImpact + 10));
  const thin = 1 - 0.8 * ramp(f, T.endImpact + 6, T.endImpact + 18);
  // ...and the motif keeps replaying as light: down the fall, off the bar, up the rise.
  const REPLAY = 46;
  const rp = ti > 26 ? ((ti - 26) % REPLAY) / REPLAY : -1;
  const replayIn = rp >= 0 && rp < 0.42 ? rp / 0.42 : -1;
  const replayOut = rp >= 0.42 && rp < 0.9 ? (rp - 0.42) / 0.48 : -1;
  const replayHit = rp >= 0.42 ? Math.exp(-((rp - 0.42) * REPLAY) / 5) : 0;
  // Once the mark is there, the hairlines stop short of it: they run into its arms, not through them.
  const clear = E.inOut(ramp(f, T.endImpact + 4, T.endImpact + 14));
  const IN_GAP = 165;
  const OUT_GAP = 215;
  const inPts = slice(fallIn, 0, Math.min(inDist, fallIn.length - IN_GAP * clear));
  const tail = slice(fallIn, inDist - 60 - 120 * ramp(f, T.endLine, T.endImpact), inDist);
  const outPts = slice(riseOut, OUT_GAP * clear, outDist);

  // 3 · the strike stamps in and springs back off the bar.
  const strike = sp(f, T.endImpact + 1, SPRING.slam);
  const rebound = sp(f, T.endImpact + 2, { damping: 8, stiffness: 170, mass: 0.7 });
  const strikeLift = (1 - rebound) * (BAR.y0 - STRIKE_TIP.y) * U; // touching the bar at first
  const hot = clamp(1 - (ti - 1) / 10) * (ti >= 1 ? 1 : 0);
  const markCol = rgba([RGB.lime[0] + (255 - RGB.lime[0]) * hot, 255, RGB.lime[2] + (255 - RGB.lime[2]) * hot], 1);

  // 4 · wordmark, tagline, the rest.
  const word = sp(f, T.endWordmark + 2, { damping: 15, stiffness: 150, mass: 0.8 });
  const sub = sp(f, T.endSub, SPRING.snap);
  const legal = sp(f, T.endLegal, SPRING.soft);
  const push = 1 + 0.05 * ramp(f, T.endImpact, DURATION);
  const sh = endShake(f);

  // Heartbeat along the hairline, and embers lifting off it.
  const beatT = ti > 24 ? ((ti - 24) % 50) / 34 : 2;
  const embers: React.ReactNode[] = [];
  if (ti > 4) {
    for (let i = 0; i < 26; i++) {
      const period = 60 + hash(i, 31) * 50;
      const k = ((ti + hash(i, 32) * period) % period) / period;
      const ex = hash(i, 33) * W + Math.sin(ti * 0.05 + i) * 20;
      const ey = END_LINE_Y - k * (120 + hash(i, 34) * 260);
      embers.push(
        <circle key={i} cx={ex} cy={ey} r={1.2 + hash(i, 35) * 2.2} fill={C.lime} opacity={Math.sin(Math.PI * k) * 0.5 * ramp(ti, 4, 30)} />,
      );
    }
  }

  // Before the hit: the dashed line below, and light running out along the lime line.
  const pre = ramp(f, T.endLine, T.endLine + 4) * (1 - ramp(f, T.endImpact + 3, T.endImpact + 14));
  // What is thrown out sideways as the coin flattens into the line.
  const burstT = f - T.endLine;
  const burst: React.ReactNode[] = [];
  if (burstT >= 0 && burstT < 18) {
    for (let i = 0; i < 44; i++) {
      const dir = i % 2 === 0 ? 1 : -1;
      const v = 40 + hash(i, 51) ** 1.5 * 150;
      const life = 8 + hash(i, 52) * 10;
      if (burstT > life) continue;
      const k = (1 - 0.86 ** burstT) / 0.14;
      const k0 = (1 - 0.86 ** Math.max(0, burstT - 1.2)) / 0.14;
      const y = END_LINE_Y + (hash(i, 53) - 0.5) * 30 * (burstT / 6) - (hash(i, 54) > 0.6 ? burstT * burstT * 0.5 : 0);
      burst.push(
        <line
          key={i}
          x1={W / 2 + dir * (150 + v * k)}
          x2={W / 2 + dir * (150 + v * k0)}
          y1={y}
          y2={y}
          stroke={hash(i, 55) > 0.7 ? '#ffffff' : C.lime}
          strokeOpacity={1 - (burstT / life) ** 2}
          strokeWidth={1.5 + hash(i, 56) * 3}
          strokeLinecap="round"
        />,
      );
    }
  }
  const prePulse = f >= T.endLine && f < T.endImpact ? ((f - T.endLine) % 9) / 9 : 2;

  const tag1 = COPY.end.tag1.split(' ');
  const tag2 = COPY.end.tag2.split(' ');

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        transform: `translate(${sh.x}px, ${sh.y}px) scale(${push})`,
        transformOrigin: `50% ${END_LINE_Y}px`,
      }}
    >
      {/* glow under everything */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: `radial-gradient(1100px 620px at ${W / 2}px ${END_LINE_Y}px, ${rgba(RGB.lime, 0.07 * lineGrow + 0.16 * flare)}, transparent 70%)`,
        }}
      />

      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ position: 'absolute', inset: 0, overflow: 'visible' }}>
        <defs>
          <linearGradient id="end-red" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={C.down} stopOpacity={0} />
            <stop offset="0.5" stopColor={C.down} stopOpacity={1} />
            <stop offset="1" stopColor={C.down} stopOpacity={0} />
          </linearGradient>
        </defs>
        {/* a hairline that stays where the line was */}
        <line x1={0} x2={Math.max(0, markX - 36)} y1={END_LINE_Y} y2={END_LINE_Y} stroke={C.lime} strokeOpacity={0.2 * contract} strokeWidth={2} />
        <line x1={markX + LOCKUP_W + 44} x2={W} y1={END_LINE_Y} y2={END_LINE_Y} stroke={C.lime} strokeOpacity={0.2 * contract * settle} strokeWidth={2} />
        {/* the line it must not reach, until the hit */}
        <g opacity={pre}>
          <rect x={0} y={LIQ_END_Y - 26} width={W} height={52} fill="url(#end-red)" opacity={0.3} />
          <line x1={0} x2={W} y1={LIQ_END_Y} y2={LIQ_END_Y} stroke={C.down} strokeOpacity={0.9} strokeWidth={2.5} strokeDasharray="14 12" strokeDashoffset={-f * 1.4} />
          <text x={60} y={LIQ_END_Y + 30} fill={C.down} style={{ fontFamily: `'${F.mono}'`, fontWeight: 600, fontSize: 17, letterSpacing: '0.14em' }}>
            {COPY.chart.liquidation}
          </text>
          <text x={60} y={END_LINE_Y - 18} fill={C.lime} style={{ fontFamily: `'${F.mono}'`, fontWeight: 600, fontSize: 17, letterSpacing: '0.14em' }}>
            {COPY.chart.parryLine}
          </text>
        </g>
        {burst}
        {prePulse < 1 &&
          [1, -1].map((dir) => (
            <line
              key={`p${dir}`}
              x1={W / 2 + dir * (60 + 1100 * prePulse)}
              x2={W / 2 + dir * (60 + 1100 * prePulse + 260)}
              y1={END_LINE_Y}
              y2={END_LINE_Y}
              stroke="#ffffff"
              strokeOpacity={0.9 * (1 - prePulse)}
              strokeWidth={5}
              strokeLinecap="round"
            />
          ))}
        {beatT < 1 &&
          [1, -1].map((dir) => (
            <line
              key={dir}
              x1={W / 2 + dir * (120 + 900 * beatT)}
              x2={W / 2 + dir * (120 + 900 * beatT + 220)}
              y1={END_LINE_Y}
              y2={END_LINE_Y}
              stroke={C.lime}
              strokeOpacity={0.7 * (1 - beatT)}
              strokeWidth={3}
              strokeLinecap="round"
            />
          ))}
        {embers}

        {/* the incoming price line and its deflection */}
        <g transform={`translate(${impact.x} ${impact.y})`} opacity={thin}>
          {inPts.length > 1 && (
            <>
              <path d={toPath(inPts)} fill="none" stroke={C.down} strokeOpacity={0.22} strokeWidth={18} strokeLinecap="round" strokeLinejoin="round" />
              <path d={toPath(inPts)} fill="none" stroke={C.down} strokeWidth={5.5} strokeLinecap="round" strokeLinejoin="round" />
            </>
          )}
          {ti < 0 && tail.length > 1 && (
            <>
              <path d={toPath(tail)} fill="none" stroke="#ffffff" strokeOpacity={0.9} strokeWidth={8} strokeLinecap="round" strokeLinejoin="round" />
              <circle cx={tail[tail.length - 1].x} cy={tail[tail.length - 1].y} r={11} fill="#ffffff" />
            </>
          )}
          {outPts.length > 1 && (
            <>
              <path d={toPath(outPts)} fill="none" stroke={C.lime} strokeOpacity={0.25} strokeWidth={20} strokeLinecap="round" strokeLinejoin="round" />
              <path d={toPath(outPts)} fill="none" stroke={C.lime} strokeWidth={6} strokeLinecap="round" strokeLinejoin="round" />
            </>
          )}
        </g>

        {/* light replaying the hit along the hairlines */}
        <g transform={`translate(${impact.x} ${impact.y})`}>
          {replayIn >= 0 && (
            <path
              d={toPath(slice(fallIn, (fallIn.length - IN_GAP) * replayIn ** 1.5 - 150, (fallIn.length - IN_GAP) * replayIn ** 1.5))}
              fill="none"
              stroke="#ffd0d8"
              strokeOpacity={0.85}
              strokeWidth={4}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          {replayOut >= 0 && (
            <path
              d={toPath(slice(riseOut, Math.max(OUT_GAP, riseOut.length * E.out(replayOut) - 190), Math.max(OUT_GAP, riseOut.length * E.out(replayOut))))}
              fill="none"
              stroke="#f1ffc4"
              strokeOpacity={0.9 * (1 - replayOut)}
              strokeWidth={4}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
        </g>

        {/* the mark: bar first (it is the line), then the strike */}
        <g transform={`translate(${markX} ${MARK_TOP}) scale(${U})`} fill={markCol} style={{ filter: `drop-shadow(0 0 ${(26 + 60 * hot + 30 * replayHit) / U}px ${rgba(RGB.lime, 0.35 + 0.4 * hot + 0.35 * replayHit)})` }}>
          {lineGrow > 0 && <path d={LINE} transform={scaleAbout(STRIKE_TIP.x, BAR.cy, Math.max(0.001, lineScaleX), lineH / barH)} />}
          {ti >= 1 && (
            <path d={STRIKE} transform={`translate(0 ${strikeLift / U}) ${scaleAbout(STRIKE_TIP.x, STRIKE_TIP.y, 0.3 + 0.7 * strike)}`} />
          )}
        </g>

        <g transform={`translate(${impact.x} ${impact.y})`}>
          <Shock t={ti} unit={0.9} />
          <Sparks t={ti} seed={23} unit={0.85} count={72} />
        </g>
      </svg>
      <Flash t={ti} x={impact.x} y={impact.y} size={1500} />

      {/* wordmark: slides out from behind the mark */}
      <div
        style={{
          position: 'absolute',
          left: markX + MARK_PX_W + GAP,
          top: BASE - S,
          height: S * 1.25,
          width: WORD_W + 70,
          overflow: 'hidden',
          whiteSpace: 'nowrap',
          fontSize: 0,
        }}
      >
        {/* a strut S tall puts the baseline exactly at BASE, level with the bottom of the mark */}
        <span style={{ display: 'inline-block', width: 0, height: S }} />
        <span
          style={{
            ...wordmarkStyle(S),
            display: 'inline-block',
            transform: `translateX(${(word - 1) * 104}%) skewX(${(1 - word) * -10}deg)`,
            opacity: f >= T.endWordmark + 2 ? 1 : 0,
          }}
        >
          {COPY.brand}
        </span>
      </div>

      {/* tagline */}
      <div style={{ position: 'absolute', left: 0, right: 0, top: 606, display: 'flex', justifyContent: 'center', gap: 62 * 0.24, ...display(62) }}>
        {tag1.map((w, i) => (
          <Rise key={`a${i}`} f={f} at={T.endTagline} i={i} color={C.text}>
            {w}
          </Rise>
        ))}
        {tag2.map((w, i) => (
          <Rise key={`b${i}`} f={f} at={T.endTagline + 4} i={i + tag1.length} color={C.lime}>
            {w}
          </Rise>
        ))}
      </div>

      {/* Perps on Hyperliquid */}
      <div style={{ position: 'absolute', left: 0, right: 0, top: 724, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 26, opacity: clamp(sub) }}>
        <div style={{ width: 90 * sub, height: 2, background: C.lime, opacity: 0.8 }} />
        <span style={eyebrow(25, { color: C.text2, letterSpacing: `${lerp(0.5, 0.24, clamp(sub))}em`, fontWeight: 500 })}>{COPY.end.sub}</span>
        <div style={{ width: 90 * sub, height: 2, background: C.lime, opacity: 0.8 }} />
      </div>

      {/* the small print */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: 982,
          textAlign: 'center',
          opacity: clamp(legal) * 0.86,
          transform: `translateY(${(1 - legal) * 18}px)`,
          ...body(24, { color: C.text2, fontWeight: 400, letterSpacing: '0.01em' }),
        }}
      >
        {COPY.end.legal}
      </div>
    </div>
  );
};
