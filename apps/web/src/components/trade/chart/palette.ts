import type { Theme } from '@/lib/theme-script';

/**
 * The chart's fixed colours, for the light page and the dark one. A canvas
 * cannot read the stylesheet's names, so they are spelt out here, once, and
 * the legend's chips use the same values.
 *
 * Indicator colours are a fixed set in a fixed order; none is generated.
 * Iris is the lift line's and is never used for an indicator or a drawing.
 */
export interface ChartPalette {
  /** Moving average slots 1, 2 and 3. */
  ma: readonly [string, string, string];
  bb: string;
  bbFill: string;
  vwap: string;
  rsi: string;
  macd: string;
  macdSignal: string;
  /** Volume takes each candle's own colour, so its chip is neutral. */
  volumeChip: string;

  /** Line, area: the price itself. */
  price: string;
  priceFill: string;

  drawing: string;
  drawingSelected: string;
  drawingFill: string;

  /** The tile behind the chart, for hollow candles and for screenshots. */
  page: string;
  /** A raised surface and its edge, for labels drawn on the canvas. */
  plate: string;
  plateEdge: string;
  plateText: string;

  up: string;
  down: string;
  rule: string;
  guide: string;
  text: string;
  /** The line under a picture's caption, and the caption. */
  caption: string;
  grid: string;
  separatorHover: string;

  /** The terminal's own price levels. `quiet` is the lift line of a wallet with no cover. */
  level: { entry: string; liquidation: string; lift: string; quiet: string };
}

const LIGHT: ChartPalette = {
  ma: ['#2f80d0', '#c27c0e', '#c2477a'],
  bb: '#9a9389',
  bbFill: 'rgba(154, 147, 137, 0.08)',
  vwap: '#54504a',
  rsi: '#8a6fd1',
  macd: '#2f80d0',
  macdSignal: '#c27c0e',
  volumeChip: '#a39d92',
  price: '#1f1c18',
  priceFill: 'rgba(31, 28, 24, 0.05)',
  drawing: '#6f695f',
  drawingSelected: '#1f1c18',
  drawingFill: 'rgba(111, 105, 95, 0.08)',
  page: '#ffffff',
  plate: '#ffffff',
  plateEdge: '#ddd8cf',
  plateText: '#37332d',
  up: '#0f8456',
  down: '#cf3b54',
  rule: '#ebe7e0',
  guide: '#c6bfb3',
  text: '#7f796e',
  caption: '#54504a',
  grid: 'rgba(31, 28, 24, 0.035)',
  separatorHover: 'rgba(31, 28, 24, 0.06)',
  level: { entry: '#7f796e', liquidation: '#cf3b54', lift: '#5b5bd6', quiet: '#a39d92' },
};

const DARK: ChartPalette = {
  ma: ['#5aa2ea', '#dc9c3c', '#e07aa6'],
  bb: '#a39b8e',
  bbFill: 'rgba(163, 155, 142, 0.08)',
  vwap: '#d3cbbe',
  rsi: '#ae98ec',
  macd: '#5aa2ea',
  macdSignal: '#dc9c3c',
  volumeChip: '#9d9589',
  price: '#f3efe8',
  priceFill: 'rgba(243, 239, 232, 0.06)',
  drawing: '#aba396',
  drawingSelected: '#f3efe8',
  drawingFill: 'rgba(171, 163, 150, 0.1)',
  page: '#201d19',
  plate: '#2a2621',
  plateEdge: '#474039',
  plateText: '#ddd7cd',
  up: '#4cc38f',
  down: '#f27f91',
  rule: '#352f29',
  guide: '#6a6157',
  text: '#9d9589',
  caption: '#c2baae',
  grid: 'rgba(243, 239, 232, 0.035)',
  separatorHover: 'rgba(243, 239, 232, 0.06)',
  level: { entry: '#aba396', liquidation: '#f27f91', lift: '#a0a0f5', quiet: '#7d756a' },
};

export function paletteOf(theme: Theme): ChartPalette {
  return theme === 'dark' ? DARK : LIGHT;
}

/** The colour that stands for an indicator in the legend and the menu. */
export function chipOf(p: ChartPalette, id: 'ma0' | 'ma1' | 'ma2' | 'bb' | 'vwap' | 'volume' | 'rsi' | 'macd'): string {
  switch (id) {
    case 'ma0':
      return p.ma[0];
    case 'ma1':
      return p.ma[1];
    case 'ma2':
      return p.ma[2];
    case 'volume':
      return p.volumeChip;
    default:
      return p[id];
  }
}
