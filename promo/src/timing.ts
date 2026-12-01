/**
 * The whole film's timing, in frames at 30 fps. Shift a beat here and every
 * scene that depends on it follows.
 */
export const FPS = 30;
export const DURATION = 832; // 27.7 s

export const T = {
  // 1 · The fall: cold open on the price line, camera chasing it down.
  hang: 112, // the line perches for a breath before the last plunge
  impact: 126, // it meets the Parry line
  hitStop: 2, // frames held on the line before it is turned away

  // 2 · The mark resolves out of the impact, then the headline lands.
  markStamp: 130,
  markToBug: 152, // the mark flies to the corner and becomes the logo bug
  getHit: 153,
  dontGet: 179,
  wiped: 191,
  headlineOut: 238,

  // 3 · Pull out: the chart was a pane in the terminal all along.
  pull1: 242,
  pull1End: 288,
  chip: 278, // "+$412.50 margin sent"
  healthSnap: 284,
  termCaption: 290,
  termCaptionOut: 372,

  // 4 · Pull out again: where the margin came from.
  pull2: 380,
  pull2End: 424,
  feeStart: 404, // fee particles leave the coin
  poolArrive: 428,
  splitStart: 444,
  topUpArrive: 468,
  queueStart: 466,
  flowCaption1: 416,
  flowCaption1Out: 484,
  flowCaption2: 488,
  flowOut: 548,

  // 5 · Push in on the coin.
  coinPush: 550,
  coinSettle: 588,
  coinLine1: 576,
  coinLine2: 592,
  coinChip: 614,
  coinFoot: 628,
  coinOut: 698,

  // 6 · End card: the coin tips into the lime line, the motif plays once more.
  endLine: 702,
  endImpact: 716,
  endWordmark: 724,
  endTagline: 742,
  endSub: 758,
  endLegal: 764,
} as const;
