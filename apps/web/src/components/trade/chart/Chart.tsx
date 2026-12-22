'use client';

import { BRAND } from '@app/shared';
import { useOrderStream, useWS } from '@orderly.network/hooks';
import { OrderStatus } from '@orderly.network/types';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Spinner } from '@/components/ui/Button';
import { ORDERLY_API } from '@/lib/env';
import { cx, fmtDuration, fmtPct, fmtPx, fmtSize } from '@/lib/format';
import { useMounted } from '@/lib/hooks';
import { usePositions } from '@/lib/keeper';
import { useTheme, type Theme } from '@/lib/theme';
import { useTradingAccount } from '@/lib/venue/account';
import { useWallet } from '@/lib/wallet';
import { NO_DRAWINGS, clicksFor, toolLabel, useDrawings, type Drawing, type Measurement, type Tool } from './drawings';
import { ChartEngine, createView } from './engine';
import { CandleFeed, type FeedStatus, type HistoryQuery } from './feed';
import { TrashIcon } from './icons';
import { Legend } from './Legend';
import { liqLevelsOf, liqTotals, type LiqLevel } from './liquidations';
import { LiquidationLayer } from './LiquidationLayer';
import { orderLines } from './orders';
import { OthersLayer } from './OthersLayer';
import { blipsOf, type Blip } from './others';
import { paletteOf } from './palette';
import { captionDate, composePicture, fileStamp, savePicture } from './picture';
import { useChartPrefs } from './prefs';
import { Toolbar } from './Toolbar';
import { intervalOf, type ChartLine } from './types';
import { useOthersTrades } from './useOthers';

/**
 * The terminal's chart: candles for one market, with a toolbar, a legend,
 * indicators, drawings, the terminal's own price levels and, when asked for,
 * other traders' trades and where they would be liquidated.
 *
 * This file only joins the parts. The candles come from `feed`, the picture
 * is `engine`, the choices are kept in `prefs` and `drawings`, and the
 * toolbar and legend are their own components.
 */

export interface ChartProps {
  /** Orderly's name for the market, for example `PERP_BTC_USDC`. */
  symbol: string;
  /** Decimals to show on the price axis. */
  precision: number;
  /** Price levels to mark: entry, liquidation, the lift line. */
  lines: ChartLine[];
}

const NO_LINES: readonly ChartLine[] = [];
const NO_BLIPS: readonly Blip[] = [];
const NO_LEVELS: readonly LiqLevel[] = [];
/** How many open positions the liquidation map is made from: the largest ones, as many as the keeper hands out at once. */
const MAP_POSITIONS = 200;

async function fetchHistory(q: HistoryQuery): Promise<unknown> {
  const url =
    `${ORDERLY_API}/v1/tv/history?symbol=${encodeURIComponent(q.symbol)}` +
    `&resolution=${encodeURIComponent(q.resolution)}&from=${q.from}&to=${q.to}&countback=${q.countback}`;
  const res = await fetch(url, { signal: q.signal });
  if (!res.ok) throw new Error(`history ${res.status}`);
  return res.json();
}

/** The two lines of a measurement's label. The change is written with the market's own decimals. */
function describeMeasurement(m: Measurement, precision: number): string[] {
  const sign = m.change > 0 ? '+' : m.change < 0 ? '-' : '';
  const candles = Math.abs(m.bars);
  return [
    `${sign}${fmtPx(Math.abs(m.change), precision)}  (${fmtPct(m.percent, 2, true)})`,
    `${candles} ${candles === 1 ? 'candle' : 'candles'}, ${fmtDuration(Math.abs(m.ms))}`,
  ];
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
}

/** `PERP_BTC_USDC` → `BTC`. */
function coinOfSymbol(symbol: string): string {
  return symbol.replace(/^PERP_/, '').replace(/_USDC$/, '');
}

export function Chart(props: ChartProps) {
  // The visitor's choices live in the browser. Until the page is running there, the server and the
  // browser both draw the same empty box, so the two never disagree.
  const mounted = useMounted();
  const theme = useTheme();
  if (!mounted) return <div className="h-full min-h-0" />;
  // A chart is painted in one theme for life: changing the theme makes a new one.
  return <LiveChart key={theme} theme={theme} {...props} />;
}

interface Loaded {
  key: string;
  status: FeedStatus;
  loadingOlder: boolean;
}

function LiveChart({ symbol, precision, lines, theme }: ChartProps & { theme: Theme }) {
  const palette = paletteOf(theme);
  const ws = useWS();
  const account = useTradingAccount();
  const ready = account.stage === 'ready';
  // The same request the positions panel makes, so the two share one answer.
  const [openOrders] = useOrderStream({ status: OrderStatus.INCOMPLETE });

  const interval = useChartPrefs((s) => s.interval);
  const type = useChartPrefs((s) => s.type);
  const scale = useChartPrefs((s) => s.scale);
  const tz = useChartPrefs((s) => s.tz);
  const ma = useChartPrefs((s) => s.ma);
  const bb = useChartPrefs((s) => s.bb);
  const vwap = useChartPrefs((s) => s.vwap);
  const volume = useChartPrefs((s) => s.volume);
  const rsi = useChartPrefs((s) => s.rsi);
  const macd = useChartPrefs((s) => s.macd);
  const indicators = useMemo(() => ({ ma, bb, vwap, volume, rsi, macd }), [ma, bb, vwap, volume, rsi, macd]);
  const spec = intervalOf(interval);
  const coin = coinOfSymbol(symbol);

  const drawings = useDrawings((s) => s.bySymbol[symbol] ?? NO_DRAWINGS);
  const [tool, setTool] = useState<Tool>('cursor');
  // Tagged with its market, so changing market deselects without anything having to notice the change.
  const [picked, setPicked] = useState<{ symbol: string; id: string } | null>(null);
  const selected = picked && picked.symbol === symbol ? (drawings.find((d) => d.id === picked.id) ?? null) : null;
  const selectedId = selected?.id ?? null;
  const [expanded, setExpanded] = useState(false);

  const orders = useMemo(
    // Open orders are drawn in the colours of their side.
    () => (ready ? orderLines(openOrders, symbol, { buy: palette.up, sell: palette.down, size: (q) => fmtSize(q) }) : NO_LINES),
    [ready, openOrders, symbol, palette],
  );

  // Other traders' trades, asked for only while the visitor has them switched on. The wallet's own are left out.
  const othersOn = useChartPrefs((s) => s.others);
  const me = useWallet().address;
  const othersFeed = useOthersTrades(othersOn).data;
  const others = useMemo(
    () => (othersOn && othersFeed ? blipsOf(othersFeed.items, coin, me) : NO_BLIPS),
    [othersOn, othersFeed, coin, me],
  );

  // Where they would be liquidated, likewise only while the map is on.
  const mapOn = useChartPrefs((s) => s.liquidations);
  const positions = usePositions(MAP_POSITIONS, mapOn).data;
  const liquidations = useMemo(
    () => (mapOn && positions ? liqLevelsOf(positions.items, coin, me) : NO_LEVELS),
    [mapOn, positions, coin, me],
  );
  const liqSum = useMemo(() => liqTotals(liquidations), [liquidations]);
  const sample = positions?.mode === 'demo';

  const [view] = useState(createView);
  const host = useRef<HTMLDivElement>(null);
  const engine = useRef<ChartEngine | null>(null);
  const feed = useRef<CandleFeed | null>(null);

  // The outcome of the last load, tagged with what it was for: anything else on screen is still loading.
  const feedKey = `${symbol}:${spec.id}`;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const current = loaded?.key === feedKey ? loaded : null;
  const status: FeedStatus = current?.status ?? 'loading';

  const onNeedOlder = useEffectEvent(() => feed.current?.loadOlder());
  const onPlaced = useEffectEvent((drawing: Drawing) => {
    useDrawings.getState().add(symbol, drawing);
    setTool('cursor');
    setPicked({ symbol, id: drawing.id });
  });
  const onPicked = useEffectEvent((id: string | null) => setPicked(id ? { symbol, id } : null));

  // The chart itself, made once.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const made = new ChartEngine(
      el,
      view,
      { needOlder: () => onNeedOlder(), placed: (d) => onPlaced(d), picked: (id) => onPicked(id) },
      describeMeasurement,
      palette,
    );
    engine.current = made;
    return () => {
      engine.current = null;
      made.destroy();
    };
  }, [view, palette]);

  // Every setting, handed over together: the chart changes only what differs.
  useEffect(() => {
    engine.current?.update({
      spec,
      type,
      scale,
      tz,
      precision,
      indicators,
      lines,
      orders,
      drawings,
      selected: selectedId,
      tool,
      others,
      liquidations,
      sample,
    });
  }, [spec, type, scale, tz, precision, indicators, lines, orders, drawings, selectedId, tool, others, liquidations, sample]);

  // Candles: history, then the live stream.
  useEffect(() => {
    const key = `${symbol}:${spec.id}`;
    engine.current?.setBars([], 'reset', 0);
    const made = new CandleFeed(
      symbol,
      spec,
      {
        history: fetchHistory,
        subscribe: (topic, onMessage) => {
          const off = ws.subscribe(topic, { onMessage });
          return () => off?.();
        },
        now: () => Date.now(),
        visible: () => document.visibilityState === 'visible',
        onVisibility: (callback) => {
          document.addEventListener('visibilitychange', callback);
          return () => document.removeEventListener('visibilitychange', callback);
        },
      },
      (snap, change) => {
        engine.current?.setBars(snap.bars, change, snap.firstChanged);
        setLoaded((prev) =>
          prev && prev.key === key && prev.status === snap.status && prev.loadingOlder === snap.loadingOlder
            ? prev
            : { key, status: snap.status, loadingOlder: snap.loadingOlder },
        );
      },
    );
    feed.current = made;
    made.start();
    return () => {
      made.stop();
      if (feed.current === made) feed.current = null;
    };
  }, [symbol, spec, ws]);

  const removeSelected = () => {
    if (!selectedId) return;
    useDrawings.getState().remove(symbol, selectedId);
    setPicked(null);
  };

  // Escape backs out one step at a time; Delete removes the selected drawing.
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (e.key === 'Escape') {
      if (engine.current?.cancelDraft()) return;
      if (tool !== 'cursor') setTool('cursor');
      else if (selectedId) setPicked(null);
      else if (expanded) setExpanded(false);
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId && !isTyping(e.target)) {
      e.preventDefault();
      removeSelected();
    }
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  // Filling the window is a matter of position, so the page behind must not scroll under it.
  useEffect(() => {
    if (!expanded) return;
    const before = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = before;
    };
  }, [expanded]);

  const takePicture = () => {
    const el = host.current;
    const shot = engine.current?.screenshot();
    if (!el || !shot) return;
    const now = Date.now();
    const sans = getComputedStyle(el).getPropertyValue('--font-jakarta').trim();
    const caption = `${coin} perpetual · ${spec.id} · ${captionDate(now, tz === 'utc')}`;
    const picture = composePicture(shot, el.clientWidth, caption, `${sans ? `${sans}, ` : ''}system-ui, sans-serif`, palette);
    savePicture(picture, `${BRAND.name.toLowerCase()}-${coin}-${spec.id}-${fileStamp(now)}.png`);
  };

  return (
    <div
      data-chart={expanded ? 'expanded' : 'docked'}
      className={cx('flex min-h-0 flex-col bg-paper-850', expanded ? 'fixed inset-0 z-[45] p-2' : 'h-full')}
    >
      <Toolbar
        tool={tool}
        onTool={setTool}
        drawingCount={drawings.length}
        onClearDrawings={() => {
          useDrawings.getState().clear(symbol);
          setPicked(null);
        }}
        expanded={expanded}
        onToggleExpand={() => setExpanded((v) => !v)}
        onReset={() => engine.current?.resetView()}
        onPicture={takePicture}
      />
      {/* Set in from the tile's rounded corners, so the axes are never clipped by them. */}
      <div className="relative mx-2 mb-2 min-h-0 flex-1">
        <div ref={host} className="absolute inset-0 isolate" />
        <Legend view={view} coin={coin} spec={spec} precision={precision} />
        <OthersLayer view={view} coin={coin} precision={precision} interactive={tool === 'cursor'} />
        {mapOn && positions && <LiquidationLayer view={view} coin={coin} precision={precision} {...liqSum} />}

        {(tool !== 'cursor' || selected) && (
          <div className="pointer-events-none absolute inset-x-0 bottom-9 z-20 flex justify-center px-2">
            {tool !== 'cursor' ? (
              <div className="rounded-full border border-paper-700/80 bg-paper-850 px-3.5 py-1.5 text-center text-[12px] text-ink-300 shadow-surface">
                {toolLabel(tool)}: {clicksFor(tool) === 1 ? 'click where it goes' : 'click its two points'}.{' '}
                <span className="text-ink-500">Esc to cancel.</span>
              </div>
            ) : selected ? (
              <div className="pointer-events-auto flex h-8 items-center gap-1 rounded-full border border-paper-700/80 bg-paper-850 pr-1 pl-3.5 text-[12px] font-medium text-ink-200 shadow-surface">
                {toolLabel(selected.kind)}
                <button
                  type="button"
                  title="Remove this drawing (Delete)"
                  aria-label="Remove this drawing"
                  onClick={removeSelected}
                  className="flex h-6 w-6 items-center justify-center rounded-full text-ink-400 transition-colors hover:bg-paper-750 hover:text-ink-100 pointer-coarse:h-7 pointer-coarse:w-7"
                >
                  <TrashIcon size={13} />
                </button>
              </div>
            ) : null}
          </div>
        )}

        {current?.loadingOlder && (
          <div className="pointer-events-none absolute bottom-16 left-2 z-20 flex items-center gap-1.5 text-[11px] text-ink-500">
            <Spinner className="text-ink-500" />
            Older candles
          </div>
        )}

        {status !== 'ready' && (
          <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2.5 px-6 text-center text-[12.5px] text-ink-500">
            {status === 'loading' ? (
              <Spinner className="text-ink-500" />
            ) : status === 'empty' ? (
              'No trades in this market yet at this candle size.'
            ) : (
              <>
                Could not load candles from Orderly.
                <button
                  type="button"
                  onClick={() => feed.current?.retry()}
                  className="pointer-events-auto h-8 rounded-full bg-paper-750 px-3.5 text-[12px] font-medium text-ink-200 transition-colors hover:bg-paper-700 hover:text-ink-100"
                >
                  Try again
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
