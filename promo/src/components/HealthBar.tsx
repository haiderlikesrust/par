import { COPY } from '../copy';
import { clamp, ramp } from '../lib/math';
import { C, RGB, eyebrow, mixRgb, mono, rgba } from '../theme';

/** Green while safe, through amber, to red at the rescue point. */
export const healthColor = (h: number): number[] => {
  if (h > 0.46) return mixRgb(RGB.warn, RGB.up, ramp(h, 0.46, 0.6));
  return mixRgb(RGB.down, RGB.warn, ramp(h, 0.13, 0.3));
};

/**
 * Margin health from liquidation (left) to safe (right), with the Parry
 * line: the point where the pool steps in. Same idea as the site's
 * HealthMeter, drawn for video.
 */
export const HealthBar: React.FC<{
  health: number;
  trigger: number;
  width: number;
  /** Scales bar thickness and type. */
  k?: number;
  /** 0..1 lime flash on the fill (used when it snaps back). */
  flash?: number;
  labels?: boolean;
  title?: boolean;
}> = ({ health, trigger, width, k = 1, flash = 0, labels = true, title = true }) => {
  const h = clamp(health);
  const col = mixRgb(healthColor(h), RGB.white, flash * 0.6);
  const barH = 14 * k;
  return (
    <div style={{ width }}>
      {title && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 12 * k }}>
          <span style={eyebrow(15 * k, { color: C.text3 })}>{COPY.chart.health}</span>
          <span style={mono(26 * k, { color: rgba(col, 1), fontWeight: 600 })}>{Math.round(h * 100)}%</span>
        </div>
      )}
      <div style={{ position: 'relative', height: barH, borderRadius: barH, background: C.border }}>
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: `${Math.max(1.5, h * 100)}%`,
            borderRadius: barH,
            background: rgba(col, 1),
            boxShadow: `0 0 ${(14 + flash * 30) * k}px ${rgba(col, 0.45 + flash * 0.4)}`,
          }}
        />
        {/* the Parry line */}
        <div
          style={{
            position: 'absolute',
            left: `${trigger * 100}%`,
            top: -7 * k,
            bottom: -7 * k,
            width: 3 * k,
            marginLeft: -1.5 * k,
            borderRadius: 2 * k,
            background: C.lime,
            boxShadow: `0 0 ${10 * k}px ${rgba(RGB.lime, 0.8)}`,
          }}
        />
      </div>
      {labels && (
        <div style={{ position: 'relative', height: 18 * k, marginTop: 12 * k }}>
          <span style={eyebrow(13 * k, { position: 'absolute', left: 0, color: C.down })}>{COPY.chart.healthLiq}</span>
          <span
            style={eyebrow(13 * k, {
              position: 'absolute',
              left: `max(${(trigger * 100).toFixed(2)}%, ${52 * k}px)`,
              color: C.lime,
            })}
          >
            {COPY.chart.healthParry}
          </span>
          <span style={eyebrow(13 * k, { position: 'absolute', right: 0, color: C.text3 })}>{COPY.chart.healthSafe}</span>
        </div>
      )}
    </div>
  );
};
