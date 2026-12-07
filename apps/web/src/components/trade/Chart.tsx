/**
 * The terminal's chart. Its parts live in `./chart/`: the candle feed, the
 * indicator maths, the drawing tools, the toolbar and the legend. This file is
 * the one place the rest of the app imports it from.
 */
export { Chart } from './chart/Chart';
export type { ChartProps } from './chart/Chart';
export type { ChartLine } from './chart/types';
