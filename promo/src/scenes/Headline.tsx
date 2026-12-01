import { COPY } from '../copy';
import { E, SPRING, clamp, ramp, shake, sp } from '../lib/math';
import { RGB, display, rgba } from '../theme';
import { T } from '../timing';

type Word = { text: string; at: number; lime: boolean; heavy: boolean; line: number };

const WORDS: Word[] = (() => {
  const [get, hit] = COPY.headline.line1.split(' ');
  const [dont, get2] = COPY.headline.line2a.split(' ');
  return [
    { text: get, at: T.getHit, lime: false, heavy: false, line: 0 },
    { text: hit, at: T.getHit + 6, lime: false, heavy: true, line: 0 },
    { text: dont, at: T.dontGet, lime: true, heavy: false, line: 1 },
    { text: get2, at: T.dontGet + 5, lime: true, heavy: false, line: 1 },
    { text: COPY.headline.line2b, at: T.wiped, lime: true, heavy: true, line: 2 },
  ];
})();

/** Frames at which a heavy word lands: the rest of the frame feels it. */
export const HEADLINE_HITS = WORDS.filter((w) => w.heavy).map((w) => w.at + 3);

/** Shake the whole frame takes from the headline landing. */
export const headlineShake = (f: number) => {
  let x = 0;
  let y = 0;
  HEADLINE_HITS.forEach((hit, i) => {
    const s = shake(f - hit, 11, 3.2, 40 + i);
    x += s.x;
    y += s.y;
  });
  return { x, y };
};

const SIZE = 154;

const WordEl: React.FC<{ w: Word; f: number; index: number }> = ({ w, f, index }) => {
  const cfg = w.heavy ? SPRING.slam : SPRING.pop;
  const pose = (frame: number) => {
    const s = sp(frame, w.at, cfg);
    const from = w.heavy ? 2.7 : 1.9;
    // Land hard, squash a little past the mark, recover: never shrink far below size.
    const over = Math.max(0, s - 1);
    return {
      s,
      scale: from + (1 - from) * Math.min(s, 1) - over * 0.45,
      y: (1 - s) * (w.heavy ? -40 : 70),
      rot: (1 - s) * (w.heavy ? -5 : 4),
      skew: (1 - s) * -14,
    };
  };
  const p = pose(f);
  const visible = f >= w.at;
  const land = f - (w.at + 3);
  const hot = w.heavy ? clamp(1 - land / 7) * (land >= 0 ? 1 : 0) : 0;
  const baseRgb = w.lime ? RGB.lime : RGB.text;
  const color = rgba([baseRgb[0] + (255 - baseRgb[0]) * hot, baseRgb[1] + (255 - baseRgb[1]) * hot, baseRgb[2] + (255 - baseRgb[2]) * hot], 1);

  // Exit: thrown off to the left, leftmost word first so none runs over its neighbour.
  const outAt = T.headlineOut + index * 1.4;
  const out = E.in(ramp(f, outAt, outAt + 9));
  const exitX = -out * 900;

  const tf = (q: { scale: number; y: number; rot: number; skew: number }) =>
    `translate(${exitX}px, ${q.y}px) scale(${q.scale}) rotate(${q.rot}deg) skewX(${q.skew - out * 22}deg)`;

  const ghosts = [1, 2]
    .map((k) => ({ k, q: pose(f - k * 0.6) }))
    .filter(({ q }) => f - w.at < 5 && Math.abs(q.scale - p.scale) > 0.03);

  return (
    <span style={{ position: 'relative', display: 'inline-block' }}>
      {visible &&
        ghosts.map(({ k, q }) => (
          <span
            key={k}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              color: rgba(baseRgb, 0.22 / k),
              transform: tf(q),
              transformOrigin: '30% 70%',
            }}
          >
            {w.text}
          </span>
        ))}
      <span
        style={{
          display: 'inline-block',
          color,
          opacity: visible ? clamp((f - w.at + 1) / 2) * (1 - out) : 0,
          transform: tf(p),
          transformOrigin: '30% 70%',
          textShadow: hot > 0.02 ? `0 0 ${60 * hot}px ${rgba(baseRgb, 0.9 * hot)}` : w.lime ? `0 0 44px ${rgba(RGB.lime, 0.22)}` : undefined,
        }}
      >
        {w.text}
      </span>
    </span>
  );
};

/**
 * GET HIT. / DON'T GET / WIPED. Each word is thrown at the frame and lands on
 * a spring; the two heavy words flash and kick the camera.
 */
export const Headline: React.FC<{ frame: number }> = ({ frame: f }) => {
  if (f < T.getHit - 2 || f > T.headlineOut + 22) return null;
  const scrim = ramp(f, T.getHit - 2, T.getHit + 14) * (1 - ramp(f, T.headlineOut, T.headlineOut + 14));
  const drift = (f - T.getHit) * 0.16;
  const lines = [0, 1, 2].map((l) => WORDS.map((w, i) => ({ w, i })).filter(({ w }) => w.line === l));
  // The impact line under each heavy word.
  return (
    <>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: `linear-gradient(90deg, ${rgba([9, 10, 12], 0.86)} 0%, ${rgba([9, 10, 12], 0.7)} 42%, ${rgba([9, 10, 12], 0)} 66%)`,
          opacity: scrim,
        }}
      />
      <div
        style={{
          position: 'absolute',
          left: 116,
          top: 296,
          transform: `translate(${drift}px, 0) scale(${1 + (f - T.getHit) * 0.00022})`,
          transformOrigin: '0% 50%',
          ...display(SIZE, { lineHeight: 0.93 }),
        }}
      >
        {lines.map((ws, l) => (
          <div key={l} style={{ display: 'flex', gap: SIZE * 0.2, height: SIZE * 0.93 }}>
            {ws.map(({ w, i }) => (
              <WordEl key={i} w={w} f={f} index={i} />
            ))}
          </div>
        ))}
      </div>
    </>
  );
};
