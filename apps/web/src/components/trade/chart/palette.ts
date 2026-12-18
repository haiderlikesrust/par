/**
 * The chart's fixed colours. A canvas cannot read the stylesheet's names, so
 * they are spelt out here, once, and the legend's chips use the same values.
 *
 * Indicator colours are a fixed set in a fixed order; none is generated.
 * Iris is the lift line's and is never used for an indicator or a drawing.
 */

/** Moving average slots 1, 2 and 3. */
export const MA_COLORS = ['#2f80d0', '#c27c0e', '#c2477a'] as const;

export const BB_COLOR = '#9a9389';
export const BB_FILL = 'rgba(154, 147, 137, 0.08)';
export const VWAP_COLOR = '#54504a';
export const RSI_COLOR = '#8a6fd1';
export const MACD_COLOR = '#2f80d0';
export const MACD_SIGNAL_COLOR = '#c27c0e';
/** Volume takes each candle's own colour, so its chip is neutral. */
export const VOLUME_CHIP = '#a39d92';

/** Line, area: the price itself. */
export const PRICE_COLOR = '#1f1c18';
export const PRICE_FILL = 'rgba(31, 28, 24, 0.05)';

export const DRAWING_COLOR = '#6f695f';
export const DRAWING_SELECTED = '#1f1c18';
export const DRAWING_FILL = 'rgba(111, 105, 95, 0.08)';

/** The page behind the chart, for hollow candles and for screenshots. */
export const PAGE = '#ffffff';
/** A raised surface and its edge, for labels drawn on the canvas. */
export const PLATE = '#ffffff';
export const PLATE_EDGE = '#ddd8cf';
export const PLATE_TEXT = '#37332d';

/** The colour that stands for an indicator in the legend and the menu. */
export function chipOf(id: 'ma0' | 'ma1' | 'ma2' | 'bb' | 'vwap' | 'volume' | 'rsi' | 'macd'): string {
  switch (id) {
    case 'ma0':
      return MA_COLORS[0];
    case 'ma1':
      return MA_COLORS[1];
    case 'ma2':
      return MA_COLORS[2];
    case 'bb':
      return BB_COLOR;
    case 'vwap':
      return VWAP_COLOR;
    case 'volume':
      return VOLUME_CHIP;
    case 'rsi':
      return RSI_COLOR;
    default:
      return MACD_COLOR;
  }
}

/** Fallbacks for tokens read from the stylesheet at run time. */
export const FALLBACK = {
  up: '#0f8456',
  down: '#cf3b54',
  rule: '#ebe7e0',
  guide: '#c6bfb3',
  text: '#7f796e',
} as const;
