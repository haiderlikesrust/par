'use client';

import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import { useEffect, useRef, useState } from 'react';
import { Spinner } from '@/components/ui/Button';
import { cx } from '@/lib/format';
import { info, n, subs } from '@/lib/hl/client';

const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
export type Interval = (typeof INTERVALS)[number];

const INTERVAL_MS: Record<Interval, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

const UP = '#bdf23c';
const DOWN = '#ff5470';

export interface ChartLine {
  id: string;
  price: number;
  title: string;
  color: string;
  dashed?: boolean;
}

interface RawCandle {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
}

const toCandle = (c: RawCandle): CandlestickData<UTCTimestamp> => ({
  time: Math.floor(c.t / 1000) as UTCTimestamp,
  open: n(c.o),
  high: n(c.h),
  low: n(c.l),
  close: n(c.c),
});

const toVolume = (c: RawCandle): HistogramData<UTCTimestamp> => ({
  time: Math.floor(c.t / 1000) as UTCTimestamp,
  value: n(c.v),
  color: n(c.c) >= n(c.o) ? 'rgb(189 242 60 / 0.28)' : 'rgb(255 84 112 / 0.28)',
});

export function Chart({
  coin,
  precision,
  lines,
}: {
  coin: string;
  /** Decimals to show on the price axis. */
  precision: number;
  /** Price levels to mark: entry, liquidation, the Parry line. */
  lines: ChartLine[];
}) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volume = useRef<ISeriesApi<'Histogram'> | null>(null);
  const priceLines = useRef<Map<string, IPriceLine>>(new Map());
  const [interval, setIntervalId] = useState<Interval>('15m');
  // The outcome of the last load, tagged with what it was for: anything
  // else on screen is still loading.
  const feed = `${coin}:${interval}`;
  const [loaded, setLoaded] = useState<{ feed: string; ok: boolean } | null>(null);
  const status = loaded?.feed !== feed ? 'loading' : loaded.ok ? 'ready' : 'error';

  // Create the chart once.
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: '#7c858d',
        fontFamily: 'var(--font-geist-mono), ui-monospace, monospace',
        fontSize: 11,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: 'rgb(255 255 255 / 0.035)' },
        horzLines: { color: 'rgb(255 255 255 / 0.035)' },
      },
      rightPriceScale: { borderColor: '#21262c', scaleMargins: { top: 0.08, bottom: 0.22 } },
      timeScale: { borderColor: '#21262c', timeVisible: true, secondsVisible: false, rightOffset: 6 },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#47505a', labelBackgroundColor: '#21262c' },
        horzLine: { color: '#47505a', labelBackgroundColor: '#21262c' },
      },
    });
    const cs = c.addSeries(CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      borderVisible: false,
    });
    const vs = c.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'vol',
      lastValueVisible: false,
      priceLineVisible: false,
    });
    c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    chart.current = c;
    candles.current = cs;
    volume.current = vs;
    const lineMap = priceLines.current;
    return () => {
      lineMap.clear();
      chart.current = null;
      candles.current = null;
      volume.current = null;
      c.remove();
    };
  }, []);

  useEffect(() => {
    candles.current?.applyOptions({
      priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision },
    });
  }, [precision]);

  // History, then live candles.
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    const feed = `${coin}:${interval}`;
    candles.current?.setData([]);
    volume.current?.setData([]);

    const end = Date.now();
    const start = end - INTERVAL_MS[interval] * 500;

    info()
      .candleSnapshot({ coin, interval, startTime: start, endTime: end })
      .then((raw) => {
        if (cancelled || !candles.current || !volume.current) return;
        const rows = (raw as unknown as RawCandle[]).slice().sort((a, b) => a.t - b.t);
        candles.current.setData(rows.map(toCandle));
        volume.current.setData(rows.map(toVolume));
        chart.current?.timeScale().scrollToRealTime();
        setLoaded({ feed, ok: true });
        return subs().candle({ coin, interval }, (c) => {
          if (cancelled) return;
          const row = c as unknown as RawCandle;
          try {
            candles.current?.update(toCandle(row));
            volume.current?.update(toVolume(row));
          } catch {
            // An out-of-order candle after a reconnect; the next one corrects it.
          }
        });
      })
      .then((sub) => {
        if (!sub) return;
        if (cancelled) void sub.unsubscribe().catch(() => undefined);
        else unsubscribe = () => void sub.unsubscribe().catch(() => undefined);
      })
      .catch(() => {
        if (!cancelled) setLoaded({ feed, ok: false });
      });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [coin, interval]);

  // Keep price lines in step with the position.
  useEffect(() => {
    const series = candles.current;
    if (!series) return;
    const map = priceLines.current;
    const wanted = new Set(lines.map((l) => l.id));
    for (const [id, line] of map) {
      if (!wanted.has(id)) {
        series.removePriceLine(line);
        map.delete(id);
      }
    }
    for (const l of lines) {
      const options = {
        price: l.price,
        color: l.color,
        title: l.title,
        lineWidth: 1 as const,
        lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: true,
      };
      const existing = map.get(l.id);
      if (existing) existing.applyOptions(options);
      else map.set(l.id, series.createPriceLine(options));
    }
  }, [lines]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-ink-700 px-2">
        {INTERVALS.map((i) => (
          <button
            key={i}
            onClick={() => setIntervalId(i)}
            aria-pressed={i === interval}
            className={cx(
              'num h-6 rounded-xs px-2 text-[11px] transition-colors',
              i === interval ? 'bg-ink-700 text-fog-100' : 'text-fog-500 hover:text-fog-200',
            )}
          >
            {i}
          </button>
        ))}
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={el} className="absolute inset-0" />
        {status !== 'ready' && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-fog-500">
            {status === 'loading' ? (
              <Spinner className="text-fog-500" />
            ) : (
              'Could not load candles from Hyperliquid.'
            )}
          </div>
        )}
      </div>
    </div>
  );
}
