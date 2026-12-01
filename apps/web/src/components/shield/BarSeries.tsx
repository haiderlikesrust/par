'use client';

import { useId, useState } from 'react';
import type { SeriesPoint } from '@parry/shared';
import { fmtUsd, fmtUsdCompact } from '@/lib/format';

const W = 560;
const H = 180;
const PAD = { top: 12, right: 8, bottom: 22, left: 44 };

const day = (ts: number): string =>
  new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** A "nice" axis maximum at or above the data maximum. */
function niceMax(v: number): number {
  if (v <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(v));
  const f = v / pow;
  const step = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return step * pow;
}

/**
 * One measure per day as thin bars: a single series, so the title names it
 * and no legend is needed. Hover or focus a bar for its exact value; the
 * same numbers are available to assistive tech as a table.
 */
export function BarSeries({
  title,
  data,
  color,
  total,
}: {
  title: string;
  data: SeriesPoint[];
  /** Bar fill. Text never takes this color. */
  color: string;
  /** Headline figure shown beside the title. */
  total?: number;
}) {
  const [active, setActive] = useState<number | null>(null);
  const titleId = useId();
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const max = niceMax(Math.max(0, ...data.map((d) => d.usd)));
  const slot = data.length > 0 ? innerW / data.length : innerW;
  const barW = Math.max(2, slot - 2); // 2px surface gap between neighbours
  const y = (v: number): number => PAD.top + innerH - (v / max) * innerH;
  const ticks = [0, max / 2, max];
  const labelEvery = Math.max(1, Math.ceil(data.length / 5));
  const hovered = active != null ? data[active] : undefined;

  return (
    <figure className="min-w-0">
      <figcaption className="flex items-baseline justify-between gap-3">
        <span id={titleId} className="text-[13px] font-medium text-fog-200">
          {title}
        </span>
        <span className="num text-[13px] text-fog-100">
          {hovered ? (
            <>
              <span className="text-fog-500">{day(hovered.ts)} · </span>
              {fmtUsd(hovered.usd)}
            </>
          ) : total != null ? (
            fmtUsdCompact(total)
          ) : null}
        </span>
      </figcaption>

      {data.length === 0 ? (
        <div className="mt-3 flex h-[150px] items-center justify-center rounded-md border border-dashed border-ink-600 text-xs text-fog-500">
          Nothing recorded yet.
        </div>
      ) : (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="mt-3 block w-full"
          role="img"
          aria-labelledby={titleId}
          onMouseLeave={() => setActive(null)}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} stroke="#ffffff" strokeOpacity={t === 0 ? 0.14 : 0.05} />
              <text x={PAD.left - 8} y={y(t) + 3.5} textAnchor="end" fontSize="10" fill="#7c858d" fontFamily="var(--font-mono)">
                {fmtUsdCompact(t).replace('.00', '')}
              </text>
            </g>
          ))}

          {data.map((d, i) => {
            const x = PAD.left + i * slot + (slot - barW) / 2;
            const top = y(d.usd);
            const h = Math.max(0, PAD.top + innerH - top);
            const r = Math.min(4, barW / 2, h);
            const on = active === i;
            return (
              <g key={d.ts}>
                {/* rounded at the data end, square at the baseline */}
                {h > 0 && (
                  <path
                    d={`M${x} ${top + h} V${top + r} Q${x} ${top} ${x + r} ${top} H${x + barW - r} Q${x + barW} ${top} ${x + barW} ${top + r} V${top + h} Z`}
                    fill={color}
                    opacity={active == null || on ? 1 : 0.45}
                  />
                )}
                {/* the hit target is the whole column, not just the mark */}
                <rect
                  x={PAD.left + i * slot}
                  y={PAD.top}
                  width={slot}
                  height={innerH}
                  fill="transparent"
                  tabIndex={0}
                  aria-label={`${day(d.ts)}: ${fmtUsd(d.usd)}`}
                  onMouseEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                  style={{ outline: 'none' }}
                />
                {i % labelEvery === 0 && (
                  <text x={x + barW / 2} y={H - 6} textAnchor="middle" fontSize="10" fill="#7c858d" fontFamily="var(--font-mono)">
                    {day(d.ts)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}

      <table className="sr-only">
        <caption>{title}</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">USD</th>
          </tr>
        </thead>
        <tbody>
          {data.map((d) => (
            <tr key={d.ts}>
              <td>{day(d.ts)}</td>
              <td>{fmtUsd(d.usd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
