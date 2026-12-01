import { COPY } from '../copy';
import { BAR, LOCKUP, MARK_H, MARK_W, Mark, STRIKE_TIP, scaleAbout, wordmarkStyle } from '../components/Logo';
import { E, SPRING, clamp, lerp, ramp, sp } from '../lib/math';
import { C, RGB, rgba } from '../theme';
import { T } from '../timing';
import { impactInPane, shakenCam } from '../world/ChartWorld';

/** World pixels per mark unit when the mark is stamped on the impact. */
const STAMP_UNIT = 15;

/** Where the logo bug rests, top left. */
export const BUG = { left: 66, top: 52, height: 34 } as const;

/**
 * The mark resolves out of the impact: the bar grows along the Parry line,
 * the strike thickens out of the V the price line just drew. It holds for a
 * beat, then flies to the corner and becomes the logo bug for the rest of
 * the film.
 */
export const MarkLayer: React.FC<{ frame: number }> = ({ frame: f }) => {
  if (f < T.markStamp || f > T.endLine + 14) return null;

  const cam = shakenCam(f);
  const impact = impactInPane(f);
  const unit = STAMP_UNIT * cam.zoom;

  // Stamped on the world.
  const stamp = {
    h: MARK_H * unit,
    x: impact.x - STRIKE_TIP.x * unit,
    y: impact.y - BAR.cy * unit,
  };
  // Parked in the corner.
  const fly = sp(f, T.markToBug, { damping: 19, stiffness: 110, mass: 0.9 });
  const h = Math.exp(lerp(Math.log(stamp.h), Math.log(BUG.height), fly));
  const x = lerp(stamp.x, BUG.left, fly);
  const y = lerp(stamp.y, BUG.top, fly) - Math.sin(Math.PI * clamp(fly)) * 60;

  const strike = sp(f, T.markStamp, SPRING.slam);
  const bar = sp(f, T.markStamp - 1, SPRING.snap);
  const hot = clamp(1 - (f - T.markStamp) / 9);
  const glow = (1 - fly) * 0.6;

  const word = sp(f, T.markToBug + 15, SPRING.snap);
  const out = E.in(ramp(f, T.endLine, T.endLine + 10));
  const fontSize = BUG.height / LOCKUP.markRatio;
  const markW = (BUG.height * MARK_W) / MARK_H;

  return (
    <div style={{ position: 'absolute', inset: 0, opacity: 1 - out, transform: `translateY(${-out * 50}px)` }}>
      <Mark
        height={h}
        color={rgba([RGB.lime[0] + (255 - RGB.lime[0]) * hot, 255, RGB.lime[2] + (255 - RGB.lime[2]) * hot], 1)}
        style={{
          position: 'absolute',
          left: x,
          top: y,
          transform: `rotate(${cam.rot * (1 - fly)}deg)`,
          transformOrigin: `${(STRIKE_TIP.x / MARK_W) * 100}% ${(BAR.cy / MARK_H) * 100}%`,
          filter: glow > 0.02 ? `drop-shadow(0 0 ${60 * glow}px ${rgba(RGB.lime, 0.75 * glow)})` : undefined,
        }}
        strikeTransform={scaleAbout(STRIKE_TIP.x, STRIKE_TIP.y, 0.25 + 0.75 * strike)}
        strikeOpacity={clamp((f - T.markStamp + 1) / 2)}
        lineTransform={scaleAbout(STRIKE_TIP.x, BAR.cy, Math.max(0.001, bar), 1)}
      />
      {/* the wordmark slides out from behind the mark */}
      <div
        style={{
          position: 'absolute',
          left: BUG.left,
          top: BUG.top,
          display: 'flex',
          alignItems: 'baseline',
          gap: fontSize * LOCKUP.gapEm,
        }}
      >
        <div style={{ width: markW, height: BUG.height }} />
        <div style={{ overflow: 'hidden', paddingRight: 8 }}>
          <span
            style={{
              ...wordmarkStyle(fontSize),
              display: 'inline-block',
              color: C.text,
              transform: `translateX(${(word - 1) * 105}%)`,
              opacity: clamp(word * 2),
            }}
          >
            {COPY.brand}
          </span>
        </div>
      </div>
    </div>
  );
};
