import { COPY, MOCK } from '../copy';
import { HealthBar } from '../components/HealthBar';
import { E, SPRING, clamp, fmt, hash, lerp, noise, ramp, sp, track, usd } from '../lib/math';
import { PANEL } from '../stage';
import { C, RGB, body, eyebrow, mixRgb, mono, rgba } from '../theme';
import { T } from '../timing';
import { LIQ_SHIFT, liqShift } from '../world/ChartWorld';
import { LIQ_Y, TRIGGER, head, priceAt } from '../world/price';

/** Health in the positions row: at the rescue point until the margin lands, then it snaps back. */
export const termHealth = (f: number): number => {
  const snap = sp(f, T.healthSnap, { damping: 9, stiffness: 190, mass: 0.7 });
  return lerp(TRIGGER, 0.6 + 0.02 * noise(f * 0.2, 12), snap);
};

const ROWS = 8;
const ROW_H = 50;

const OrderBook: React.FC<{ f: number; mark: number }> = ({ f, mark }) => {
  const tick = Math.floor(f / 2);
  const mid = Math.round(mark * 2) / 2;
  const row = (side: 'ask' | 'bid', i: number) => {
    const s = side === 'ask' ? 1 : 2;
    // Each level re-quotes on its own rhythm, so the book shimmers rather than strobes.
    const period = 2 + Math.floor(hash(i, s, 3) * 5);
    const epoch = Math.floor((tick + i * 3) / period);
    const size = 0.08 + hash(i, s, epoch) ** 2 * 6.4 + (i === 3 && side === 'bid' ? 4 : 0);
    const age = (tick + i * 3) % period;
    const changed = age === 0 ? 1 - ((f % 2) * 0.5) : 0;
    const price = side === 'ask' ? mid + 0.5 + i * 0.5 + Math.floor(hash(i, s) * 2) * 0.5 * i : mid - 0.5 - i * 0.5 - Math.floor(hash(i, s) * 2) * 0.5 * i;
    return { size, price, changed };
  };
  const asks = Array.from({ length: ROWS }, (_, i) => row('ask', i));
  const bids = Array.from({ length: ROWS }, (_, i) => row('bid', i));
  const cum = (rows: { size: number }[]) => {
    let t = 0;
    return rows.map((r) => (t += r.size));
  };
  const askCum = cum(asks);
  const bidCum = cum(bids);
  const max = Math.max(askCum[ROWS - 1], bidCum[ROWS - 1]);

  const line = (r: { size: number; price: number; changed: number }, depth: number, side: 'ask' | 'bid', key: number) => {
    const col = side === 'ask' ? RGB.down : RGB.up;
    return (
      <div key={`${side}${key}`} style={{ position: 'relative', height: ROW_H, display: 'flex', alignItems: 'center', padding: '0 28px' }}>
        <div
          style={{
            position: 'absolute',
            right: 0,
            top: 3,
            bottom: 3,
            width: `${(depth / max) * 100}%`,
            background: rgba(col, 0.11 + 0.2 * r.changed),
          }}
        />
        <span style={mono(27, { position: 'relative', flex: 1, color: rgba(col, 1), fontWeight: 500 })}>{fmt(r.price, 1)}</span>
        <span style={mono(27, { position: 'relative', color: rgba(mixRgb(RGB.text2, RGB.white, r.changed), 1) })}>{r.size.toFixed(3)}</span>
      </div>
    );
  };

  return (
    <div style={{ position: 'absolute', left: 1980, top: PANEL.pane.y, width: 690, height: PANEL.pane.h, borderRadius: 16, border: `2px solid ${C.border}`, background: C.page, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 74, padding: '0 28px', borderBottom: `2px solid ${C.border}` }}>
        <span style={eyebrow(22, { color: C.text2 })}>{COPY.terminal.orderBook}</span>
        <span style={eyebrow(18, { color: C.text3 })}>0.5</span>
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', height: 50, alignItems: 'center', padding: '0 28px' }}>
        <span style={eyebrow(17, { color: C.text3 })}>Price</span>
        <span style={eyebrow(17, { color: C.text3 })}>Size</span>
      </div>
      {asks
        .map((r, i) => line(r, askCum[i], 'ask', i))
        .reverse()}
      <div style={{ height: 96, display: 'flex', alignItems: 'center', gap: 18, padding: '0 28px', borderTop: `2px solid ${C.border}`, borderBottom: `2px solid ${C.border}`, background: C.panel }}>
        <span style={mono(44, { color: C.lime, fontWeight: 600 })}>{fmt(mark, 1)}</span>
        <svg width={24} height={20} viewBox="0 0 24 20">
          <path d="M12 1 23 19H1z" fill={C.lime} />
        </svg>
        <span style={eyebrow(17, { color: C.text3, marginLeft: 'auto' })}>{COPY.chart.mark}</span>
      </div>
      {bids.map((r, i) => line(r, bidCum[i], 'bid', i))}
    </div>
  );
};

const COLS = [
  { key: 'market', label: 'Market', x: 40 },
  { key: 'size', label: 'Size', x: 470 },
  { key: 'entry', label: 'Entry', x: 720 },
  { key: 'mark', label: 'Mark', x: 990 },
  { key: 'liq', label: 'Liq. price', x: 1260 },
  { key: 'margin', label: 'Margin', x: 1540 },
  { key: 'pnl', label: 'PnL', x: 1820 },
  { key: 'health', label: 'Margin health', x: 2090 },
] as const;

const Positions: React.FC<{ f: number; mark: number }> = ({ f, mark }) => {
  const sent = sp(f, T.chip + 2, { damping: 16, stiffness: 110, mass: 1 });
  const flash = clamp(1 - (f - T.chip) / 26) * (f >= T.chip ? 1 : 0);
  const margin = MOCK.margin + MOCK.topUp * clamp(sent);
  const liq = priceAt(LIQ_Y + liqShift(f));
  const pnl = (mark - MOCK.entry) * MOCK.size;
  const health = termHealth(f);
  const snapFlash = clamp(1 - (f - T.healthSnap) / 18) * (f >= T.healthSnap ? 1 : 0);
  const cell = (x: number, node: React.ReactNode, key: string) => (
    <div key={key} style={{ position: 'absolute', left: x, top: 0, height: '100%', display: 'flex', alignItems: 'center' }}>
      {node}
    </div>
  );
  const num = (v: string, color: string = C.text, hot = 0) => (
    <span
      style={mono(36, {
        color: hot > 0.02 ? rgba(mixRgb(RGB.text, RGB.lime, hot), 1) : color,
        fontWeight: 500,
        textShadow: hot > 0.02 ? `0 0 ${24 * hot}px ${rgba(RGB.lime, 0.8 * hot)}` : undefined,
      })}
    >
      {v}
    </span>
  );
  const toast = sp(f, T.chip + 8, SPRING.snap);

  return (
    <div style={{ position: 'absolute', left: 30, top: 1250, width: 2640, height: 420, borderRadius: 16, border: `2px solid ${C.border}`, background: C.page, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 54, height: 84, padding: '0 40px', borderBottom: `2px solid ${C.border}` }}>
        <span style={{ ...eyebrow(22, { color: C.text }), display: 'flex', alignItems: 'center', height: '100%', boxShadow: `inset 0 -4px 0 ${C.lime}` }}>
          {COPY.terminal.positions}
          <span style={mono(19, { marginLeft: 12, color: C.limeInk, background: C.lime, borderRadius: 6, padding: '4px 9px', fontWeight: 700 })}>1</span>
        </span>
        <span style={eyebrow(22, { color: C.text3 })}>Open orders</span>
        <span style={eyebrow(22, { color: C.text3 })}>Trade history</span>
        <span style={eyebrow(17, { color: C.text3, marginLeft: 'auto', border: `2px solid ${C.borderStrong}`, borderRadius: 6, padding: '7px 10px' })}>
          {COPY.terminal.exampleTag}
        </span>
      </div>
      <div style={{ position: 'relative', height: 62 }}>
        {COLS.map((c) => cell(c.x, <span style={eyebrow(20, { color: C.text3 })}>{c.label}</span>, c.key))}
      </div>
      <div style={{ position: 'relative', height: 150, background: rgba(RGB.lime, 0.05 * flash) }}>
        {cell(
          COLS[0].x,
          <span style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <span style={{ width: 6, height: 62, borderRadius: 3, background: C.up }} />
            <span style={body(38, { fontWeight: 600, color: C.text })}>{COPY.chart.market}</span>
            <span style={mono(22, { color: C.lime, background: rgba(RGB.lime, 0.12), padding: '7px 10px', borderRadius: 6, fontWeight: 600 })}>{COPY.chart.side}</span>
          </span>,
          'market',
        )}
        {cell(COLS[1].x, num(`${MOCK.size.toFixed(2)} BTC`), 'size')}
        {cell(COLS[2].x, num(fmt(MOCK.entry, 1), C.text2), 'entry')}
        {cell(COLS[3].x, num(fmt(mark, 1)), 'mark')}
        {cell(COLS[4].x, num(fmt(liq, 1), C.down, flash * 0.9), 'liq')}
        {cell(COLS[5].x, num(usd(margin, 2, false), C.text, flash), 'margin')}
        {cell(COLS[6].x, num(usd(pnl, 2), pnl < 0 ? C.down : C.up), 'pnl')}
        {cell(COLS[7].x, <HealthBar health={health} trigger={TRIGGER} width={500} k={1.7} title={false} flash={snapFlash} />, 'health')}
      </div>
      <div style={{ position: 'relative', height: 120, borderTop: `2px solid ${C.border}`, overflow: 'hidden' }}>
        <div style={{ position: 'absolute', left: 40, top: 0, height: '100%', display: 'flex', alignItems: 'center', gap: 20, opacity: clamp(toast), transform: `translateY(${(1 - toast) * 70}px)` }}>
          <span style={{ width: 16, height: 16, borderRadius: 8, background: C.lime, boxShadow: `0 0 18px ${C.lime}` }} />
          <span style={eyebrow(22, { color: C.lime })}>{COPY.terminal.eyebrow}</span>
          <span style={mono(30, { color: C.text, fontWeight: 500 })}>{COPY.chart.chip}</span>
          <span style={mono(26, { color: C.text3 })}>{`Liq. price ${fmt(priceAt(LIQ_Y), 1)} to ${fmt(priceAt(LIQ_Y + LIQ_SHIFT), 1)}`}</span>
        </div>
      </div>
    </div>
  );
};

/**
 * The trading terminal, as real markup: header, the chart pane (passed in as
 * children, so the film's first act keeps playing inside it), a live order
 * book and the position row. Drawn at 2700x1700 and scaled by the stage.
 */
export const Terminal: React.FC<{ frame: number; children: React.ReactNode }> = ({ frame: f, children }) => {
  const mark = priceAt(head(f).y) + noise(f * 0.9, 5) * 1.6;
  const chrome = ramp(f, T.pull1, T.pull1 + 6);
  const pulse = 0.5 + 0.5 * Math.sin(f * 0.35);
  const glare = track(f, [
    [T.pull1 + 10, -40],
    [T.pull1End + 20, 130, E.inOut],
    [T.pull2 - 40, 130],
    [T.pull2 + 10, 300, E.inOut],
  ]);
  const paneRadius = 16 * chrome;
  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: PANEL.w,
        height: PANEL.h,
        borderRadius: 30,
        background: C.panel,
        border: `2px solid ${C.borderStrong}`,
        boxShadow: `0 60px 160px rgba(0,0,0,0.7), 0 0 0 1px rgba(255,255,255,0.03), 0 0 240px ${rgba(RGB.lime, 0.07)}`,
      }}
    >
      {/* header */}
      <div style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: PANEL.pane.y, display: 'flex', alignItems: 'center', padding: '0 46px', gap: 26 }}>
        <span style={body(52, { fontWeight: 600, color: C.text })}>{COPY.chart.market}</span>
        <span style={mono(27, { color: C.lime, background: rgba(RGB.lime, 0.12), padding: '9px 13px', borderRadius: 8, fontWeight: 600 })}>{COPY.chart.side}</span>
        <div style={{ width: 2, height: 62, background: C.border, margin: '0 18px' }} />
        <div>
          <div style={eyebrow(17, { color: C.text3 })}>{COPY.chart.mark}</div>
          <div style={mono(38, { color: C.lime, marginTop: 9, fontWeight: 600 })}>{fmt(mark, 1)}</div>
        </div>
        <div style={{ marginLeft: 40 }}>
          <div style={eyebrow(17, { color: C.text3 })}>Entry</div>
          <div style={mono(38, { color: C.text2, marginTop: 9 })}>{fmt(MOCK.entry, 1)}</div>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 16 }}>
          <span style={{ width: 18, height: 18, borderRadius: 9, background: C.lime, opacity: 0.55 + 0.45 * pulse, boxShadow: `0 0 ${10 + 22 * pulse}px ${C.lime}` }} />
          <span style={body(34, { color: C.lime, fontWeight: 600 })}>{COPY.chart.shielded}</span>
        </div>
      </div>

      {/* the chart pane */}
      <div
        style={{
          position: 'absolute',
          left: PANEL.pane.x,
          top: PANEL.pane.y,
          width: PANEL.pane.w,
          height: PANEL.pane.h,
          borderRadius: paneRadius,
          overflow: 'hidden',
          boxShadow: `0 0 0 2px ${C.border}`,
        }}
      >
        {children}
      </div>

      <OrderBook f={f} mark={mark} />
      <Positions f={f} mark={mark} />

      {/* a band of light crossing the glass */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          borderRadius: 30,
          background: `linear-gradient(105deg, transparent ${glare - 22}%, rgba(255,255,255,0.055) ${glare}%, transparent ${glare + 22}%)`,
          pointerEvents: 'none',
        }}
      />
    </div>
  );
};
