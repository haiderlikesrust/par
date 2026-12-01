import { COPY } from '../copy';
import { HealthBar } from '../components/HealthBar';
import { E, SPRING, clamp, ramp, sp } from '../lib/math';
import { C, RGB, display, eyebrow, rgba } from '../theme';
import { T } from '../timing';
import { TRIGGER } from '../world/price';
import { termHealth } from './Terminal';

const SIZE = 62;

/** "The pool tops up your margin before liquidation", stacked beside the terminal. */
export const TerminalCaption: React.FC<{ frame: number }> = ({ frame: f }) => {
  if (f < T.pull1 + 20 || f > T.termCaptionOut + 22) return null;
  const lime: readonly number[] = COPY.terminal.captionLime;
  const eb = sp(f, T.termCaption - 6, SPRING.snap);
  const ebOut = E.in(ramp(f, T.termCaptionOut, T.termCaptionOut + 8));
  const drift = (f - T.termCaption) * 0.1;
  const bar = sp(f, T.pull1 + 22, SPRING.snap);
  const barOut = E.in(ramp(f, T.termCaptionOut + 6, T.termCaptionOut + 15));
  const snapFlash = clamp(1 - (f - T.healthSnap) / 16) * (f >= T.healthSnap ? 1 : 0);
  const kick = snapFlash * 0.05;
  return (
    <div style={{ position: 'absolute', left: 104, top: 318, transform: `translateY(${-drift}px)` }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          marginBottom: 30,
          opacity: clamp(eb) * (1 - ebOut),
          transform: `translateX(${(1 - eb) * -30 - ebOut * 200}px)`,
        }}
      >
        <span style={{ width: 28, height: 3, background: C.lime, boxShadow: `0 0 12px ${rgba(RGB.lime, 0.8)}` }} />
        <span style={eyebrow(19, { color: C.lime, fontWeight: 600 })}>{COPY.terminal.eyebrow}</span>
      </div>
      {COPY.terminal.caption.map((line, i) => {
        const s = sp(f, T.termCaption + i * 3.2, SPRING.slam);
        const outAt = T.termCaptionOut + i * 1.6;
        const o = E.in(ramp(f, outAt, outAt + 9));
        return (
          <div key={i} style={{ height: SIZE * 0.99, ...display(SIZE, { color: lime.includes(i) ? C.lime : C.text }) }}>
            <span
              style={{
                display: 'inline-block',
                transform: `translateX(${(1 - s) * -160 - o * 760}px) skewX(${(1 - s) * 18 + o * 20}deg)`,
                transformOrigin: '0% 80%',
                opacity: clamp(s * 2.5) * (1 - o),
              }}
            >
              {line}
            </span>
          </div>
        );
      })}
      <div
        style={{
          marginTop: 54,
          opacity: clamp(bar) * (1 - barOut),
          transform: `translateX(${(1 - bar) * -80 - barOut * 500}px) scale(${1 + kick})`,
          transformOrigin: '0% 50%',
        }}
      >
        <HealthBar health={termHealth(f)} trigger={TRIGGER} width={470} flash={snapFlash} />
      </div>
    </div>
  );
};
