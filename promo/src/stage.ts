import { E, type Pt, track } from './lib/math';
import { H, W } from './theme';
import { T } from './timing';

/**
 * The stage is one flat space that holds everything after the first act:
 * the terminal, the money-flow diagram and the coin. Stage coordinates are
 * the frame's own pixels at zoom 1 (the wide shot of the flow). The stage
 * camera only ever pulls out or pushes in on that one space, so every
 * transition between scenes is a camera move, not a cut.
 */

/** The terminal panel: its own pixel size, and where it lives on the stage. */
export const PANEL = {
  w: 2700,
  h: 1700,
  pane: { x: 30, y: 140, w: 1920, h: 1080 },
  /** Centre of the panel on the stage. */
  cx: 1500,
  cy: 312,
  /** Stage pixels per panel pixel. */
  scale: 500 / 2700,
} as const;

/** The coin, source of the fees. */
export const COIN = { x: 270, y: 560, size: 250 } as const;
/** The pool. */
export const POOL = { x: 860, y: 560, w: 220, h: 290 } as const;
/** The refund queue: top-left of the stack of cards. */
export const QUEUE = { x: 1250, y: 680, w: 500, cardH: 70, gap: 14, slots: 4 } as const;

export type StageCam = { x: number; y: number; zoom: number };

// Camera positions, named for what they frame.
const Z_PANE = 1 / PANEL.scale; // the chart pane fills the frame exactly
const paneCentre = {
  x: PANEL.cx + (PANEL.pane.x + PANEL.pane.w / 2 - PANEL.w / 2) * PANEL.scale,
  y: PANEL.cy + (PANEL.pane.y + PANEL.pane.h / 2 - PANEL.h / 2) * PANEL.scale,
};
const Z_TERM = 0.45 / PANEL.scale;
const termView = { x: PANEL.cx - (1322 - W / 2) / Z_TERM, y: PANEL.cy - (514 - H / 2) / Z_TERM };
const Z_COIN = 2.5;
const coinView = { x: COIN.x - (520 - W / 2) / Z_COIN, y: COIN.y - (540 - H / 2) / Z_COIN };

export const stageCam = (f: number): StageCam => {
  const x = track(f, [
    [T.pull1, paneCentre.x],
    [T.pull1End, termView.x, E.camera],
    [T.pull2, termView.x - 6, E.linear],
    [T.pull2End, W / 2, E.camera],
    [T.flowCaption1Out - 12, W / 2 + 4, E.linear],
    [T.flowCaption2 + 22, 1120, E.inOut],
    [T.coinPush, 1150, E.linear],
    [T.coinSettle, coinView.x, E.whip],
    [T.coinOut, coinView.x - 6, E.linear],
  ]);
  const y = track(f, [
    [T.pull1, paneCentre.y],
    [T.pull1End, termView.y, E.camera],
    [T.pull2, termView.y, E.linear],
    [T.pull2End, H / 2, E.camera],
    [T.flowCaption1Out - 12, H / 2 + 6, E.linear],
    [T.flowCaption2 + 22, 588, E.inOut],
    [T.coinPush, 594, E.linear],
    [T.coinSettle, coinView.y, E.whip],
    [T.coinOut, coinView.y, E.linear],
  ]);
  const logZ = track(f, [
    [T.pull1, Math.log(Z_PANE)],
    [T.pull1End, Math.log(Z_TERM), E.camera],
    [T.pull2, Math.log(Z_TERM * 1.05), E.linear],
    [T.pull2End, Math.log(1), E.camera],
    [T.flowCaption1Out - 12, Math.log(1.03), E.linear],
    [T.flowCaption2 + 22, Math.log(1.2), E.inOut],
    [T.coinPush, Math.log(1.24), E.linear],
    [T.coinSettle, Math.log(Z_COIN), E.whip],
    [T.coinOut, Math.log(Z_COIN * 1.06), E.linear],
  ]);
  return { x, y, zoom: Math.exp(logZ) };
};

/** Stage point to frame pixels. */
export const toScreen = (c: StageCam, p: Pt): Pt => ({
  x: W / 2 + (p.x - c.x) * c.zoom,
  y: H / 2 + (p.y - c.y) * c.zoom,
});

/** CSS transform that places stage space under the camera (origin 0 0). */
export const stageTransform = (c: StageCam): string =>
  `translate(${(W / 2 - c.x * c.zoom).toFixed(2)}px, ${(H / 2 - c.y * c.zoom).toFixed(2)}px) scale(${c.zoom.toFixed(5)})`;

/** 0 while the pane is the whole frame, 1 once it is a pane in the terminal. */
export const termProgress = (f: number): number =>
  track(f, [
    [T.pull1, 0],
    [T.pull1End, 1, E.camera],
  ]);
