'use client';

import { useId, useState } from 'react';
import type { SeriesPoint } from '@app/shared';
import { fmtUsd, fmtUsdCompact } from '@/lib/format';

const W = 560;
const H = 132;
/** The space between two neighbouring days, in viewBox units. */
const GAP = 5;

const day = (ts: number): string =>
  new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/**
 * One measure per day as soft rounded bars standing on faint stubs, with no
 * axes: the figure beside the title gives the scale, and hovering or focusing
 * a day gives its exact value. The same numbers are there for assistive tech
 * as a table.
 */
export function BarSeries({
  title,
  data,
  color,
  total,
}: {
  title: string;
  data: SeriesPoint[];
  /** Bar fill, any CSS colour. Text never takes it. */
  color: string;
  /** Headline figure shown beside the title. */
  total?: number;
}) {
  const [active, setActive] = useState<number | null>(null);
  const titleId = useId();
  const max = Math.max(0, ...data.map((d) => d.usd));
  const slot = data.length > 0 ? W / data.length : W;
  const barW = Math.max(3, slot - GAP);
  const hovered = active != null ? data[active] : undefined;

  return (
    <figure className="min-w-0">
      <figcaption className="flex items-baseline justify-between gap-3">
        <span id={titleId} className="text-[12.5px] font-medium text-ink-500">
          {title}
        </span>
        <span className="num text-[13px] font-medium whitespace-nowrap text-ink-100">
          {hovered ? (
            <>
              <span className="font-normal text-ink-500">{day(hovered.ts)} · </span>
              {fmtUsd(hovered.usd)}
            </>
          ) : total != null ? (
            fmtUsdCompact(total)
          ) : null}
        </span>
      </figcaption>

      {data.length === 0 ? (
        <div className="mt-3 flex h-[100px] items-center justify-center rounded-[16px] bg-paper-750 text-[12.5px] text-ink-500">
          Nothing recorded yet.
        </div>
      ) : (
        <>
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="mt-3 block h-auto w-full"
            role="img"
            aria-labelledby={titleId}
            onMouseLeave={() => setActive(null)}
          >
            {data.map((d, i) => {
              const x = i * slot + (slot - barW) / 2;
              // A day with anything at all shows at least a round dot of colour.
              const h = d.usd > 0 && max > 0 ? Math.max(barW * 0.9, (d.usd / max) * H) : 0;
              const on = active === i;
              return (
                <g key={d.ts}>
                  {/* the stub: every day has one, so a quiet day still has its place */}
                  <rect x={x} y={0} width={barW} height={H} rx={barW / 2} fill="var(--color-paper-750)" />
                  {h > 0 && (
                    <rect
                      x={x}
                      y={H - h}
                      width={barW}
                      height={h}
                      rx={barW / 2}
                      fill={color}
                      opacity={active == null || on ? 1 : 0.4}
                      style={{ transition: 'opacity 150ms' }}
                    />
                  )}
                  {/* the hit target is the whole column, not just the mark */}
                  <rect
                    x={i * slot}
                    y={0}
                    width={slot}
                    height={H}
                    fill="transparent"
                    tabIndex={0}
                    aria-label={`${day(d.ts)}: ${fmtUsd(d.usd)}`}
                    onMouseEnter={() => setActive(i)}
                    onFocus={() => setActive(i)}
                    onBlur={() => setActive(null)}
                    style={{ outline: 'none' }}
                  />
                </g>
              );
            })}
          </svg>
          <div className="mt-2 flex justify-between text-[11.5px] text-ink-500" aria-hidden="true">
            <span>{day(data[0]?.ts ?? 0)}</span>
            <span>{day(data[data.length - 1]?.ts ?? 0)}</span>
          </div>
        </>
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
