/**
 * Every word that appears on screen. Only claims the product makes; the
 * figures in the terminal mock are illustrative and labelled as an example.
 */
export const COPY = {
  brand: 'PARRY',
  token: '$PARRY',

  headline: {
    line1: 'Get hit.',
    line2a: "Don’t get",
    line2b: 'wiped.',
  },

  chart: {
    liquidation: 'LIQUIDATION',
    parryLine: 'PARRY LINE',
    market: 'BTC-PERP',
    side: '25× LONG',
    example: 'Example position',
    mark: 'Mark',
    pnl: 'Unrealized PnL',
    toLiq: 'To liquidation',
    health: 'Margin health',
    healthLiq: 'Liq.',
    healthParry: 'Parry steps in',
    healthSafe: 'Safe',
    shielded: 'Shielded',
    chip: '+$412.50 margin sent',
  },

  terminal: {
    eyebrow: 'The rescue',
    caption: ['The pool', 'tops up', 'your margin', 'before', 'liquidation'],
    captionLime: [1, 2], // indexes of the lines set in lime
    orderBook: 'Order book',
    positions: 'Positions',
    exampleTag: 'Example',
  },

  flow: {
    source: '$PARRY trades · 3% fee',
    pool: 'The pool',
    topUps: 'Margin top-ups',
    queue: 'Refund queue',
    caption1: 'Funded by trading fees',
    caption2a: 'Liquidated anyway?',
    caption2b: 'You join the refund queue.',
    paid: 'Refunded',
    exampleTag: 'Example',
  },

  coin: {
    line1: 'Hold $PARRY.',
    line2a: 'Cover starts',
    line2b: 'immediately.',
    chip: 'No weekly limit.',
    foot: 'Works on Parry or on Hyperliquid directly',
  },

  end: {
    tag1: 'Get hit.',
    tag2: "Don’t get wiped.",
    sub: 'Perps on Hyperliquid',
    legal: 'Rescues are best-effort. Refunds are paid as fees arrive.',
  },
} as const;

/** Illustrative numbers for the mock position. Not claims. */
export const MOCK = {
  entry: 64250.0,
  size: 2.75, // BTC
  leverage: 25,
  margin: 7067.5,
  topUp: 412.5,
  parryPrice: 61935.0,
  usdPerWorldPx: 0.75,
  liqGapWorldPx: 150,
} as const;
