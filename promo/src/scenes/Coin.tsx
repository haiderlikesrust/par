import { Freeze, OffthreadVideo, staticFile } from 'remotion';
import { COPY } from '../copy';
import { E, SPRING, clamp, hash, lerp, ramp, sp, track } from '../lib/math';
import { COIN, stageCam, toScreen } from '../stage';
import { C, H, RGB, W, body, display, mono, rgba } from '../theme';
import { FPS, T } from '../timing';
import { END_LINE_Y } from './EndCard';

/** The generated clip: the coin turning through ~50 degrees on pure black. */
const CLIP = { src: 'hf/coin-turn.mp4', fps: 25, frames: 106, coinFraction: 0.775 };


/** Which moment of the clip to show: a slow sway, quicker once the coin is the subject. */
const clipTime = (f: number): number => {
  const phase = 0.5 + 0.043 * (f - T.pull2) + 0.022 * Math.max(0, f - T.coinSettle);
  const centre = 2.08;
  const t = centre + 1.92 * Math.sin(phase);
  const frame = clamp(Math.round(t * CLIP.fps), 2, CLIP.frames - 3);
  return frame / CLIP.fps;
};

/** Screen placement of the coin: centre and diameter. */
export const coinOnScreen = (f: number) => {
  const cam = stageCam(f);
  const c = toScreen(cam, COIN);
  const bob = Math.sin(f * 0.085) * 0.02;
  // At the end it glides to the middle of the frame and tips over into the line.
  const tip = E.inOut(ramp(f, T.coinOut - 6, T.endLine));
  return {
    x: lerp(c.x, W / 2, tip),
    y: lerp(c.y + bob * COIN.size * cam.zoom, END_LINE_Y, tip),
    d: COIN.size * cam.zoom * lerp(1, 0.8, tip),
    tip,
  };
};

/**
 * The coin, composited from the clip. It lives in screen space (placed by
 * the stage camera) so it can blend straight onto the backdrop: the clip's
 * black background disappears under `lighten`.
 */
export const CoinLayer: React.FC<{ frame: number }> = ({ frame: f }) => {
  if (f < T.pull2 + 2 || f > T.endLine + 8) return null;
  const { x, y, d, tip } = coinOnScreen(f);
  const reveal = ramp(f, T.pull2 + 6, T.pull2 + 22);
  const hero = ramp(f, T.coinPush, T.coinSettle);

  // A fast spin as the camera arrives, settling into the clip's real turn.
  const spinAngle = track(f, [
    [T.coinPush + 4, 0],
    [T.coinSettle + 8, Math.PI * 4, E.outQuint],
  ]);
  const ang = spinAngle;
  const sx = Math.abs(Math.cos(ang));
  const spinning = Math.abs(Math.sin(ang));
  // At the end it tips forward about its horizontal axis until it is a line.
  const squash = 1 - E.in(ramp(f, T.endLine - 9, T.endLine + 1)) * 0.985;
  const stretch = 1 + E.in(ramp(f, T.endLine - 9, T.endLine + 1)) * 2.2;
  const gone = ramp(f, T.endLine, T.endLine + 3);

  const box = d / CLIP.coinFraction;
  const tilt = Math.sin(f * 0.05) * 2.2 * (1 - tip);
  const glow = 0.5 + 0.5 * Math.sin(f * 0.12);
  const beat = (at: number) => Math.exp(-Math.max(0, f - at) / 9) * (f >= at ? 1 : 0);
  const pulse = beat(T.coinLine1 + 3) + beat(T.coinLine2 + 3) + beat(T.coinChip + 2);

  // Orbiting fee particles: behind the coin on the far half of the ellipse.
  const orbit: { x: number; y: number; r: number; a: number; front: boolean }[] = [];
  const rings = [
    { n: 9, rx: 0.64, ry: 0.17, rot: -0.32, speed: 0.052, seed: 1 },
    { n: 7, rx: 0.7, ry: 0.24, rot: 0.42, speed: -0.037, seed: 2 },
  ];
  rings.forEach((ring) => {
    for (let i = 0; i < ring.n; i++) {
      const a = f * ring.speed + (i / ring.n) * Math.PI * 2 + hash(i, ring.seed) * 0.5;
      const ex = Math.cos(a) * ring.rx * d;
      const ey = Math.sin(a) * ring.ry * d;
      const px = ex * Math.cos(ring.rot) - ey * Math.sin(ring.rot);
      const py = ex * Math.sin(ring.rot) + ey * Math.cos(ring.rot);
      const front = Math.sin(a) > 0;
      const inside = Math.hypot(px, py) < d * 0.5;
      if (!front && inside) continue;
      const depth = 0.5 + 0.5 * Math.sin(a);
      orbit.push({ x: px, y: py, r: (2 + 4 * depth) * (0.6 + hero * 0.7), a: (0.25 + 0.75 * depth) * hero, front });
    }
  });

  const rings2 = [T.coinLine1 + 3, T.coinLine2 + 3, T.coinChip + 2].map((at) => (f - at) / 24);

  return (
    <>
      {/* light behind the coin: a ring, dark in the middle so the coin stays solid */}
      <div
        style={{
          position: 'absolute',
          left: x - d * 1.6,
          top: y - d * 1.6,
          width: d * 3.2,
          height: d * 3.2,
          borderRadius: '50%',
          background: `radial-gradient(closest-side, ${rgba(RGB.lime, 0.16 * Math.max(1 - sx, 1 - squash) ** 2)} 0%, ${rgba(RGB.lime, 0.16 * Math.max(1 - sx, 1 - squash) ** 2)} 30%, ${rgba(RGB.lime, (0.12 + 0.06 * glow + 0.2 * pulse) * (0.4 + 0.6 * hero))} 36%, ${rgba(RGB.lime, 0.05 * (0.4 + 0.6 * hero))} 62%, transparent 100%)`,
          opacity: reveal * (1 - gone),
          transform: `scaleY(${squash})`,
        }}
      />
      <svg width={W} height={H} style={{ position: 'absolute', inset: 0, opacity: reveal * (1 - tip) }}>
        {rings2.map((k, i) =>
          k > 0 && k < 1 ? (
            <circle key={i} cx={x} cy={y} r={d * (0.52 + 0.55 * E.out(k))} fill="none" stroke={C.lime} strokeOpacity={(1 - k) * 0.6} strokeWidth={3 * (1 - k) + 1} />
          ) : null,
        )}
        {orbit
          .filter((o) => !o.front)
          .map((o, i) => (
            <circle key={i} cx={x + o.x} cy={y + o.y} r={o.r} fill={C.lime} opacity={o.a * 0.7} />
          ))}
      </svg>

      {/* the coin */}
      <div
        style={{
          position: 'absolute',
          left: x - box / 2,
          top: y - box / 2,
          width: box,
          height: box,
          transform: `rotate(${tilt}deg) scale(${sx * stretch}, ${squash})`,
          mixBlendMode: 'lighten',
          opacity: reveal * (1 - gone),
          filter: `brightness(${1 + 0.5 * pulse + 2 * (1 - squash)})${spinning * (1 - sx) > 0.25 ? ` blur(${(spinning * 5).toFixed(1)}px)` : ''}`,
          WebkitMaskImage: 'radial-gradient(closest-side, #000 92%, transparent 100%)',
          maskImage: 'radial-gradient(closest-side, #000 92%, transparent 100%)',
        }}
      >
        <Freeze frame={clipTime(f) * FPS}>
          <OffthreadVideo src={staticFile(CLIP.src)} muted style={{ width: '100%', height: '100%', display: 'block' }} />
        </Freeze>
      </div>
      {/* the rim, for the instants the coin is edge-on */}
      {sx < 0.3 && squash > 0.5 && (
        <div
          style={{
            position: 'absolute',
            left: x - d * 0.035,
            top: y - d * 0.49,
            width: d * 0.07,
            height: d * 0.98,
            borderRadius: d,
            background: `linear-gradient(90deg, #050505, #2a2d2a 40%, ${rgba(RGB.lime, 0.5)} 52%, #151515 70%, #050505)`,
            opacity: clamp((0.3 - sx) / 0.2) * reveal,
            transform: `rotate(${tilt}deg)`,
          }}
        />
      )}

      <svg width={W} height={H} style={{ position: 'absolute', inset: 0, opacity: reveal * (1 - tip) }}>
        {orbit
          .filter((o) => o.front)
          .map((o, i) => (
            <g key={i}>
              <circle cx={x + o.x} cy={y + o.y} r={o.r * 3} fill={C.lime} opacity={o.a * 0.14} />
              <circle cx={x + o.x} cy={y + o.y} r={o.r} fill={C.lime} opacity={o.a} />
            </g>
          ))}
      </svg>
    </>
  );
};

const Line: React.FC<{ text: string; f: number; at: number; size: number; color: string; limeWord?: string }> = ({
  text,
  f,
  at,
  size,
  color,
  limeWord,
}) => {
  const out = T.coinOut - 14;
  return (
    <div style={{ display: 'flex', gap: size * 0.24, ...display(size, { color }) }}>
      {text.split(' ').map((w, i, all) => {
        const s = sp(f, at + i * 3, SPRING.slam);
        // Leave to the right, last word first, so nothing runs over its neighbour.
        const od = (all.length - 1 - i) * 2;
        const o = E.in(ramp(f, out + od, out + 9 + od));
        return (
          <span
            key={i}
            style={{
              display: 'inline-block',
              color: w.includes(limeWord ?? '\u0000') ? C.lime : undefined,
              // The overshoot goes into scale, not position: words never run into each other.
              transform: `translate(${Math.max(0, 1 - s) * 120 + o * 700}px, 0) skewX(${Math.max(0, 1 - s) * -18 - o * 20}deg) scale(${1 + (1 - s) * 0.22})`,
              transformOrigin: '0% 80%',
              opacity: clamp(s * 2.5) * (1 - o),
            }}
          >
            {w}
          </span>
        );
      })}
    </div>
  );
};

/** The words beside the coin. */
export const CoinText: React.FC<{ frame: number }> = ({ frame: f }) => {
  if (f < T.coinLine1 - 2 || f > T.endLine + 6) return null;
  const chip = sp(f, T.coinChip, SPRING.loose);
  const foot = sp(f, T.coinFoot, SPRING.snap);
  const out = E.in(ramp(f, T.coinOut - 12, T.coinOut - 3));
  const drift = (f - T.coinLine1) * 0.14;
  return (
    <div style={{ position: 'absolute', left: 985 - drift, top: 262 }}>
      <Line text={COPY.coin.line1} f={f} at={T.coinLine1} size={98} color={C.text} limeWord="$PARRY" />
      <div style={{ height: 34 }} />
      <Line text={COPY.coin.line2a} f={f} at={T.coinLine2} size={78} color={C.lime} />
      <div style={{ height: 6 }} />
      <Line text={COPY.coin.line2b} f={f} at={T.coinLine2 + 5} size={78} color={C.lime} />
      <div style={{ height: 46 }} />
      <div
        style={{
          display: 'inline-block',
          transform: `translateX(${out * 700}px) rotate(${-10 + 7 * chip}deg) scale(${0.4 + 0.6 * chip})`,
          transformOrigin: '0% 50%',
          opacity: clamp(chip * 3) * (1 - out),
          ...mono(34, {
            color: C.limeInk,
            background: C.lime,
            fontWeight: 700,
            padding: '16px 26px',
            borderRadius: 12,
            letterSpacing: '0.02em',
            textTransform: 'uppercase',
            boxShadow: `0 0 50px ${rgba(RGB.lime, 0.35)}`,
          }),
        }}
      >
        {COPY.coin.chip}
      </div>
      <div
        style={{
          marginTop: 44,
          transform: `translate(${out * 700}px, ${(1 - foot) * 24}px)`,
          opacity: clamp(foot) * (1 - out),
          ...body(31, { color: C.text2 }),
        }}
      >
        {COPY.coin.foot}
      </div>
    </div>
  );
};
