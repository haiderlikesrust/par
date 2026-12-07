/**
 * The chart's fixed colours. A canvas cannot read the stylesheet's names, so
 * they are spelt out here, once, and the legend's chips use the same values.
 *
 * Indicator colours are a fixed set in a fixed order; none is generated.
 * Orange is the Mayday line's and is never used for an indicator or a drawing.
 */

/** Moving average slots 1, 2 and 3. */
export const MA_COLORS = ['#3987e5', '#c98500', '#d55181'] as const;

export const BB_COLOR = '#929db0';
export const BB_FILL = 'rgba(146, 157, 176, 0.06)';
export const VWAP_COLOR = '#d7dde7';
export const RSI_COLOR = '#9085e9';
export const MACD_COLOR = '#3987e5';
export const MACD_SIGNAL_COLOR = '#c98500';
/** Volume takes each candle's own colour, so its chip is neutral. */
export const VOLUME_CHIP = '#7c89a0';

/** Line, area: the price itself. */
export const PRICE_COLOR = '#eef1f6';
export const PRICE_FILL = 'rgba(238, 241, 246, 0.06)';

export const DRAWING_COLOR = '#b5bfcd';
export const DRAWING_SELECTED = '#eef1f6';
export const DRAWING_FILL = 'rgba(181, 191, 205, 0.08)';

/** The page behind the chart, for hollow candles and for screenshots. */
export const PAGE = '#0d1118';
/** A raised surface and its edge, for labels drawn on the canvas. */
export const PLATE = '#12171f';
export const PLATE_EDGE = '#2c3647';
export const PLATE_TEXT = '#d7dde7';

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
  up: '#2fd9a4',
  down: '#ff4d6d',
  rule: '#212937',
  guide: '#404d63',
  text: '#7c89a0',
} as const;
