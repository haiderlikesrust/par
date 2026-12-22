'use client';

import type { ReactNode, SVGProps } from 'react';
import { cx } from '@/lib/format';
import { TOOLS, type Tool } from './drawings';
import {
  AreaIcon,
  BarsIcon,
  BaselineIcon,
  CameraIcon,
  CandlesIcon,
  ChevronIcon,
  CollapseIcon,
  CursorIcon,
  BlipsIcon,
  ExpandIcon,
  HeikinIcon,
  HLineIcon,
  HollowIcon,
  IndicatorsIcon,
  LiftIcon,
  LineIcon,
  LiqMapIcon,
  MeasureIcon,
  MoreIcon,
  RectIcon,
  ResetIcon,
  TrashIcon,
  TrendIcon,
} from './icons';
import { IndicatorsPanel } from './IndicatorMenu';
import { MenuDivider, MenuHeading, MenuItem, Popover } from './Menu';
import { useChartPrefs } from './prefs';
import { CHART_TYPES, INTERVALS, SCALE_MODES, intervalOf, isDaily, type ChartType, type IntervalId } from './types';

/**
 * One row above the chart: candle size, chart type, indicators, drawing
 * tools and what is shown of other traders on the left; price scale, time zone, reset,
 * picture and full window on the right.
 *
 * The chart's column can be narrow even on a wide screen (it sits between two
 * side panels), so the row adapts to its own width, not the window's: with
 * room to spare the common candle sizes and the right-hand controls are laid
 * out as buttons; without it they fold into menus.
 */

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function TypeIcon({ type, ...rest }: IconProps & { type: ChartType }): ReactNode {
  switch (type) {
    case 'hollow':
      return <HollowIcon {...rest} />;
    case 'heikin':
      return <HeikinIcon {...rest} />;
    case 'bars':
      return <BarsIcon {...rest} />;
    case 'line':
      return <LineIcon {...rest} />;
    case 'area':
      return <AreaIcon {...rest} />;
    case 'baseline':
      return <BaselineIcon {...rest} />;
    default:
      return <CandlesIcon {...rest} />;
  }
}

function ToolIcon({ tool, ...rest }: IconProps & { tool: Tool }): ReactNode {
  switch (tool) {
    case 'hline':
      return <HLineIcon {...rest} />;
    case 'trend':
      return <TrendIcon {...rest} />;
    case 'rect':
      return <RectIcon {...rest} />;
    case 'measure':
      return <MeasureIcon {...rest} />;
    default:
      return <CursorIcon {...rest} />;
  }
}

/** The sizes offered as buttons when there is room. The menu beside them has all ten. */
const QUICK: readonly IntervalId[] = ['1m', '5m', '15m', '1h', '4h', '1D'];

/** A soft pill button on the tile. */
const BUTTON =
  'flex h-8 shrink-0 items-center justify-center gap-1 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors pointer-coarse:h-9 pointer-coarse:min-w-9';
const IDLE = 'text-ink-400 hover:bg-paper-750 hover:text-ink-100';
const ACTIVE = 'bg-paper-750 text-ink-100';

/** The candle sizes sit in a soft track of their own; the chosen one is a white pill inside it. */
const SEG =
  'flex h-7 shrink-0 items-center justify-center gap-1 rounded-full px-2 text-[12px] font-medium whitespace-nowrap transition-colors pointer-coarse:h-8 pointer-coarse:min-w-8';
const SEG_IDLE = 'text-ink-500 hover:text-ink-100';
const SEG_ACTIVE = 'bg-raised text-ink-100 shadow-soft';
/** Active where the row is narrow, idle where it is wide: for the size menu when the buttons beside it show the size. */
const SEG_ACTIVE_WHEN_NARROW =
  'bg-raised text-ink-100 shadow-soft @xl:bg-transparent @xl:text-ink-500 @xl:shadow-none @xl:hover:text-ink-100';

/** Room between groups, in place of a rule. */
function Gap() {
  return <span aria-hidden className="w-1.5 shrink-0" />;
}

export function Toolbar({
  tool,
  onTool,
  drawingCount,
  onClearDrawings,
  expanded,
  onToggleExpand,
  onReset,
  onPicture,
}: {
  tool: Tool;
  onTool: (tool: Tool) => void;
  drawingCount: number;
  onClearDrawings: () => void;
  expanded: boolean;
  onToggleExpand: () => void;
  onReset: () => void;
  onPicture: () => void;
}) {
  const interval = useChartPrefs((s) => s.interval);
  const type = useChartPrefs((s) => s.type);
  const scale = useChartPrefs((s) => s.scale);
  const tz = useChartPrefs((s) => s.tz);
  const setInterval = useChartPrefs((s) => s.setInterval);
  const setType = useChartPrefs((s) => s.setType);
  const setScale = useChartPrefs((s) => s.setScale);
  const setTz = useChartPrefs((s) => s.setTz);
  const others = useChartPrefs((s) => s.others);
  const setOthers = useChartPrefs((s) => s.setOthers);
  const liquidations = useChartPrefs((s) => s.liquidations);
  const setLiquidations = useChartPrefs((s) => s.setLiquidations);
  const lifts = useChartPrefs((s) => s.lifts);
  const setLifts = useChartPrefs((s) => s.setLifts);

  const quick = QUICK.includes(interval);
  const scaleShort = SCALE_MODES.find((m) => m.id === scale)?.short ?? 'Auto';
  const utc = tz === 'utc';

  const scaleItems = SCALE_MODES.map((m) => (
    <MenuItem key={m.id} checked={m.id === scale} onSelect={() => setScale(m.id)}>
      {m.label}
    </MenuItem>
  ));

  // What other traders are doing, each part switched on its own.
  const traderItems = (
    <>
      <MenuHeading>Other traders</MenuHeading>
      <MenuItem icon={<BlipsIcon />} checked={others} toggle onSelect={() => setOthers(!others)}>
        Their trades
      </MenuItem>
      <MenuItem icon={<LiqMapIcon />} checked={liquidations} toggle onSelect={() => setLiquidations(!liquidations)}>
        Liquidation map
      </MenuItem>
      <MenuItem icon={<LiftIcon />} checked={lifts} toggle onSelect={() => setLifts(!lifts)}>
        Rescue pop-ups
      </MenuItem>
    </>
  );

  return (
    <div className="@container shrink-0">
      <div className="no-scrollbar flex h-12 items-center gap-0.5 overflow-x-auto px-2.5 pt-1">
        {/* Candle size */}
        <div className="flex shrink-0 items-center gap-0.5 rounded-full bg-paper-750 p-0.5">
          <div className="hidden items-center gap-0.5 @xl:flex">
            {QUICK.map((id) => (
              <button
                key={id}
                type="button"
                title={intervalOf(id).words}
                aria-pressed={id === interval}
                onClick={() => setInterval(id)}
                className={cx(SEG, 'num min-w-8', id === interval ? SEG_ACTIVE : SEG_IDLE)}
              >
                {id}
              </button>
            ))}
          </div>
          <Popover
            title="Candle size"
            width={200}
            className={cx(SEG, 'num', quick ? SEG_ACTIVE_WHEN_NARROW : SEG_ACTIVE)}
            label={
              <>
                {/* With the buttons on show, the menu only names the size when it is one they do not offer. */}
                <span className={cx(quick && '@xl:hidden')}>{interval}</span>
                <ChevronIcon size={12} />
              </>
            }
          >
            <MenuHeading>Candle size</MenuHeading>
            {INTERVALS.map((i) => (
              <MenuItem key={i.id} checked={i.id === interval} onSelect={() => setInterval(i.id)}>
                <span className="num inline-block w-9">{i.id}</span>
                <span className="text-ink-500">{i.words}</span>
              </MenuItem>
            ))}
          </Popover>
        </div>

        <Gap />

        {/* Chart type */}
        <Popover
          title="Chart type"
          width={208}
          className={cx(BUTTON, IDLE)}
          label={
            <>
              <TypeIcon type={type} />
              <ChevronIcon size={12} />
            </>
          }
        >
          <MenuHeading>Chart type</MenuHeading>
          {CHART_TYPES.map((t) => (
            <MenuItem key={t.id} icon={<TypeIcon type={t.id} />} checked={t.id === type} onSelect={() => setType(t.id)}>
              {t.label}
            </MenuItem>
          ))}
        </Popover>

        {/* Indicators */}
        <Popover
          title="Indicators"
          kind="dialog"
          width={384}
          className={cx(BUTTON, IDLE)}
          label={
            <>
              <IndicatorsIcon />
              <span className="hidden @2xl:inline">Indicators</span>
            </>
          }
        >
          <IndicatorsPanel intraday={!isDaily(intervalOf(interval))} />
        </Popover>

        {/* Drawing tools */}
        <Popover
          title="Drawing tools"
          width={232}
          className={cx(BUTTON, tool === 'cursor' ? IDLE : ACTIVE)}
          label={
            <>
              <ToolIcon tool={tool} />
              <ChevronIcon size={12} />
            </>
          }
        >
          <MenuHeading>Draw</MenuHeading>
          {TOOLS.map((t) => (
            <MenuItem key={t.id} icon={<ToolIcon tool={t.id} />} checked={t.id === tool} onSelect={() => onTool(t.id)}>
              {t.label}
            </MenuItem>
          ))}
          <MenuDivider />
          <MenuItem
            icon={<TrashIcon />}
            disabled={drawingCount === 0}
            hint={drawingCount > 0 ? drawingCount : undefined}
            onSelect={onClearDrawings}
          >
            Remove all drawings
          </MenuItem>
        </Popover>

        {/* Other traders: washed in a tint while any of them is on the chart. Where the row is narrow these are in the menu at the end instead. */}
        <div className="hidden shrink-0 @xl:block">
          <Popover
            title="Other traders on the chart"
            width={232}
            className={cx(BUTTON, others || liquidations ? 'bg-sky text-sky-ink hover:bg-sky' : IDLE)}
            label={
              <>
                <BlipsIcon />
                <span className="hidden @2xl:inline">Traders</span>
                <ChevronIcon size={12} />
              </>
            }
          >
            {traderItems}
          </Popover>
        </div>

        <span className="min-w-2 flex-1" />

        {/* With room: scale, time zone, reset and picture as buttons. */}
        <div className="hidden items-center gap-0.5 @3xl:flex">
          <Popover
            title="Price scale"
            align="end"
            width={184}
            className={cx(BUTTON, scale === 'auto' ? IDLE : ACTIVE)}
            label={
              <>
                {scaleShort}
                <ChevronIcon size={12} />
              </>
            }
          >
            <MenuHeading>Price scale</MenuHeading>
            {scaleItems}
          </Popover>
          <button
            type="button"
            title={utc ? 'Times are in UTC. Switch to your local time' : 'Times are in your local time. Switch to UTC'}
            aria-label="Show times in UTC"
            aria-pressed={utc}
            onClick={() => setTz(utc ? 'local' : 'utc')}
            className={cx(BUTTON, utc ? ACTIVE : IDLE)}
          >
            UTC
          </button>
          <button type="button" title="Reset the view" aria-label="Reset the view" onClick={onReset} className={cx(BUTTON, IDLE)}>
            <ResetIcon />
          </button>
          <button
            type="button"
            title="Save a picture of the chart"
            aria-label="Save a picture of the chart"
            onClick={onPicture}
            className={cx(BUTTON, IDLE)}
          >
            <CameraIcon />
          </button>
        </div>

        {/* Without room: the same four in one menu. Where there is no room for the traders' menu either, it is on top. */}
        <div className="flex items-center @3xl:hidden">
          <Popover
            title="More chart options"
            align="end"
            width={216}
            className={cx(BUTTON, scale !== 'auto' || utc || others || liquidations ? ACTIVE : IDLE)}
            label={<MoreIcon />}
          >
            {traderItems}
            <MenuDivider />
            <MenuHeading>Price scale</MenuHeading>
            {scaleItems}
            <MenuDivider />
            <MenuHeading>Times</MenuHeading>
            <MenuItem checked={!utc} onSelect={() => setTz('local')}>
              Local time
            </MenuItem>
            <MenuItem checked={utc} onSelect={() => setTz('utc')}>
              UTC
            </MenuItem>
            <MenuDivider />
            <MenuItem icon={<ResetIcon />} onSelect={onReset}>
              Reset the view
            </MenuItem>
            <MenuItem icon={<CameraIcon />} onSelect={onPicture}>
              Save a picture
            </MenuItem>
          </Popover>
        </div>

        <button
          type="button"
          title={expanded ? 'Back to the terminal (Esc)' : 'Fill the window'}
          aria-label={expanded ? 'Back to the terminal' : 'Fill the window'}
          aria-pressed={expanded}
          onClick={onToggleExpand}
          className={cx(BUTTON, expanded ? ACTIVE : IDLE)}
        >
          {expanded ? <CollapseIcon /> : <ExpandIcon />}
        </button>
      </div>
    </div>
  );
}
