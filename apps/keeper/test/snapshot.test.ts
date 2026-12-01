import { accountView, marginRatio, type HlClearinghouseState } from '@parry/shared';
import { describe, expect, it } from 'vitest';
import { classifyTreasury, selfOutflowUsd } from '../src/core/ledger';
import { buildSnapshot, modeSupported, parseMode, positionRefs, storedMode } from '../src/core/snapshot';
import type { HlSpotState } from '../src/ports';
import { addr, cross, makeWorld } from './helpers';

const WALLET = addr(0x3001);

/**
 * A unified account as Hyperliquid reports it: the perp side shows only the
 * margin being held, and the collateral sits in spot USDC.
 */
const unifiedState: HlClearinghouseState = {
  marginSummary: { accountValue: '350.0', totalNtlPos: '12000.0', totalRawUsd: '350.0', totalMarginUsed: '350.0' },
  crossMarginSummary: { accountValue: '250.0', totalNtlPos: '10000.0', totalRawUsd: '250.0', totalMarginUsed: '250.0' },
  crossMaintenanceMarginUsed: '125.0',
  withdrawable: '0.0',
  assetPositions: [
    {
      type: 'oneWay',
      position: {
        coin: 'BTC',
        szi: '0.1666',
        entryPx: '60000.0',
        positionValue: '10000.0',
        unrealizedPnl: '4.0',
        returnOnEquity: '0.016',
        liquidationPx: '51000.0',
        marginUsed: '250.0',
        maxLeverage: 40,
        leverage: { type: 'cross', value: 40 },
      },
    },
    {
      type: 'oneWay',
      position: {
        coin: 'ETH',
        szi: '-1.0',
        entryPx: '2000.0',
        positionValue: '2000.0',
        unrealizedPnl: '0.0',
        returnOnEquity: '0.0',
        liquidationPx: '2090.0',
        marginUsed: '100.0',
        maxLeverage: 25,
        leverage: { type: 'isolated', value: 20, rawUsd: '2100.0' },
      },
    },
  ],
  time: 1_800_000_000_000,
};

const unifiedSpot: HlSpotState = {
  balances: [
    { coin: 'USDC', token: 0, total: '2439.671631', hold: '350.0', entryNtl: '0.0' },
    { coin: 'HYPE', token: 150, total: '12.5', hold: '0.0', entryNtl: '800.0' },
  ],
};

const build = (mode: Parameters<typeof buildSnapshot>[0]['mode'], policy: 'cover' | 'exclude' = 'cover', spot: HlSpotState | null = unifiedSpot) =>
  buildSnapshot({ address: WALLET, mode, state: unifiedState, spot, unifiedPolicy: policy, fetchedAt: 10, receivedAt: 20 });

describe('account modes', () => {
  it('maps the exchange answer to a mode', () => {
    expect(parseMode('disabled')).toBe('standard');
    expect(parseMode('default')).toBe('standard');
    expect(parseMode('unifiedAccount')).toBe('unified');
    expect(parseMode('portfolioMargin')).toBe('portfolioMargin');
    expect(parseMode('dexAbstraction')).toBe('dexAbstraction');
    expect(parseMode('somethingNew')).toBe('unknown');
    expect(storedMode('unified')).toBe('unified');
    expect(storedMode(null)).toBeNull();
    expect(storedMode('garbage')).toBeNull();
  });

  it('supports standard always, unified by policy, and nothing else', () => {
    expect(modeSupported('standard', 'exclude')).toBe(true);
    expect(modeSupported('unified', 'cover')).toBe(true);
    expect(modeSupported('unified', 'exclude')).toBe(false);
    expect(modeSupported('portfolioMargin', 'cover')).toBe(false);
    expect(modeSupported('dexAbstraction', 'cover')).toBe(false);
    expect(modeSupported('unknown', 'cover')).toBe(false);
    expect(modeSupported(null, 'cover')).toBe(false);
  });
});

describe('unified-account snapshot', () => {
  it('uses spot USDC less isolated margin as the account value', () => {
    const s = build('unified');
    // 2439.671631 spot USDC, less the 100 locked in the isolated ETH position.
    expect(s.cross.accountValue).toBeCloseTo(2339.671631, 6);
    expect(s.cross.maintenanceMargin).toBe(125);
    expect(s.cross.notional).toBe(10_000);
    expect(s.spotUsdc).toBeCloseTo(2439.671631, 6);
    expect(s.view.isolatedMargin).toBe(100);
    expect(s.ratio).toBeCloseTo(125 / 2339.671631, 9);
    expect(s.buffer).toBeCloseTo((2339.671631 - 125) / 10_000, 9);
    expect(s.supported).toBe(true);
    expect(s.view.crossPositions.map((p) => p.coin)).toEqual(['BTC']);
    expect(s.view.isolatedPositions.map((p) => p.coin)).toEqual(['ETH']);
    expect(s.serverTime).toBe(1_800_000_000_000);
    expect(s.fetchedAt).toBe(10);
  });

  it('is nothing like the perp-only reading, which is why the mode matters', () => {
    const asStandard = build('standard');
    expect(asStandard.cross).toEqual(accountView(unifiedState).cross);
    expect(asStandard.cross.accountValue).toBe(250);
    // Read as a standard account this wallet looks half-way to liquidation; it is nowhere near.
    expect(marginRatio(asStandard.cross)).toBeCloseTo(0.5, 9);
    expect(marginRatio(build('unified').cross)).toBeLessThan(0.06);
  });

  it('counts only USDC, and treats a missing spot balance as zero', () => {
    expect(build('unified', 'cover', { balances: [{ coin: 'HYPE', total: '999', hold: '0' }] }).cross.accountValue).toBe(-100);
    expect(build('unified', 'cover', null).cross.accountValue).toBe(-100);
  });

  it('is unsupported when the owner excludes unified accounts, and for other modes', () => {
    expect(build('unified', 'exclude').supported).toBe(false);
    expect(build('portfolioMargin').supported).toBe(false);
    expect(build('dexAbstraction').supported).toBe(false);
    expect(build('unknown').supported).toBe(false);
  });

  it('matches what the fake exchange reports for the same account in both modes', async () => {
    const w = makeWorld();
    const positions = [cross('SOL', 50, 100)];
    w.exchange.setAccount(addr(1), { mode: 'default', cash: 400, positions });
    w.exchange.setAccount(addr(2), { mode: 'unifiedAccount', cash: 400, positions });
    w.exchange.setMids({ SOL: 97 });
    const std = buildSnapshot({
      address: addr(1),
      mode: 'standard',
      state: await w.exchange.clearinghouseState(addr(1)),
      unifiedPolicy: 'cover',
      fetchedAt: 0,
      receivedAt: 0,
    });
    const uni = buildSnapshot({
      address: addr(2),
      mode: 'unified',
      state: await w.exchange.clearinghouseState(addr(2)),
      spot: await w.exchange.spotState(addr(2)),
      unifiedPolicy: 'cover',
      fetchedAt: 0,
      receivedAt: 0,
    });
    expect(std.cross.accountValue).toBeCloseTo(250, 6);
    expect(uni.cross.accountValue).toBeCloseTo(250, 6);
    expect(uni.cross.maintenanceMargin).toBeCloseTo(std.cross.maintenanceMargin, 6);
    expect(uni.cross.notional).toBeCloseTo(std.cross.notional, 6);
    // The perp side of a unified account on its own would say something else entirely.
    expect(accountView(await w.exchange.clearinghouseState(addr(2))).cross.accountValue).not.toBeCloseTo(250, 0);
  });

  it('keeps reference prices for re-estimating between polls', () => {
    const s = build('unified');
    expect(positionRefs(s.view, { BTC: 60_100 })).toEqual([{ coin: 'BTC', szi: 0.1666, refPx: 60_100 }]);
    // No mid: fall back to the mark implied by the position's value.
    expect(positionRefs(s.view, {})[0]?.refPx).toBeCloseTo(10_000 / 0.1666, 6);
  });
});

describe('ledger reading', () => {
  const me = WALLET;
  const other = addr(0x3002);
  const u = (delta: Record<string, unknown> & { type: string }) => ({ time: 1, hash: '0xabc', delta });

  it('counts collateral a wallet moved out of its own account', () => {
    expect(selfOutflowUsd(u({ type: 'withdraw', usdc: '50.0', nonce: 1, fee: '1.0' }), me, 'standard')).toBe(50);
    expect(selfOutflowUsd(u({ type: 'accountClassTransfer', usdc: '30.0', toPerp: false }), me, 'standard')).toBe(30);
    expect(selfOutflowUsd(u({ type: 'internalTransfer', usdc: '20.0', user: me, destination: other, fee: '0.0' }), me, 'standard')).toBe(20);
    expect(selfOutflowUsd(u({ type: 'subAccountTransfer', usdc: '15.0', user: me, destination: other }), me, 'standard')).toBe(15);
    expect(selfOutflowUsd(u({ type: 'vaultDeposit', vault: other, usdc: '40.0' }), me, 'standard')).toBe(40);
    expect(
      selfOutflowUsd(
        u({ type: 'send', user: me, destination: other, sourceDex: '', destinationDex: '', token: 'USDC', amount: '25.0', usdcValue: '25.0', fee: '0.0', nonce: 5 }),
        me,
        'standard',
      ),
    ).toBe(25);
    // Perp to its own spot balance still leaves the perp account.
    expect(
      selfOutflowUsd(u({ type: 'send', user: me, destination: me, sourceDex: '', destinationDex: 'spot', token: 'USDC', amount: '12.0', usdcValue: '12.0' }), me, 'standard'),
    ).toBe(12);
  });

  it('ignores inflows, other tokens, and money that never left the collateral', () => {
    expect(selfOutflowUsd(u({ type: 'deposit', usdc: '500.0' }), me, 'standard')).toBe(0);
    expect(selfOutflowUsd(u({ type: 'accountClassTransfer', usdc: '30.0', toPerp: true }), me, 'standard')).toBe(0);
    // Our own rescue arriving.
    expect(selfOutflowUsd(u({ type: 'internalTransfer', usdc: '44.8', user: other, destination: me, fee: '0.0' }), me, 'standard')).toBe(0);
    expect(selfOutflowUsd(u({ type: 'send', user: other, destination: me, sourceDex: '', destinationDex: '', token: 'USDC', amount: '9.0' }), me, 'standard')).toBe(0);
    expect(selfOutflowUsd(u({ type: 'send', user: me, destination: other, sourceDex: 'spot', destinationDex: 'spot', token: 'HYPE', amount: '3.0' }), me, 'standard')).toBe(0);
    // Spot was never perp collateral on a standard account.
    expect(selfOutflowUsd(u({ type: 'send', user: me, destination: other, sourceDex: 'spot', destinationDex: 'spot', token: 'USDC', amount: '7.0' }), me, 'standard')).toBe(0);
    expect(selfOutflowUsd(u({ type: 'liquidation', liquidatedNtlPos: '100.0', accountValue: '1.0', leverageType: 'Cross', liquidatedPositions: [] }), me, 'standard')).toBe(0);
    expect(selfOutflowUsd(u({ type: 'neverSeenBefore', usdc: '1.0' }), me, 'standard')).toBe(0);
  });

  it('treats spot USDC as collateral for a unified account', () => {
    const fromSpot = u({ type: 'send', user: me, destination: other, sourceDex: 'spot', destinationDex: 'spot', token: 'USDC', amount: '7.0' });
    expect(selfOutflowUsd(fromSpot, me, 'unified')).toBe(7);
    // Moving between its own perp and spot changes nothing on a unified account.
    expect(selfOutflowUsd(u({ type: 'accountClassTransfer', usdc: '30.0', toPerp: false }), me, 'unified')).toBe(0);
    expect(selfOutflowUsd(u({ type: 'send', user: me, destination: me, sourceDex: '', destinationDex: 'spot', token: 'USDC', amount: '12.0' }), me, 'unified')).toBe(0);
    // But moving it to a builder dex does.
    expect(selfOutflowUsd(u({ type: 'send', user: me, destination: me, sourceDex: 'spot', destinationDex: 'xyz', token: 'USDC', amount: '12.0' }), me, 'unified')).toBe(12);
  });

  it('classifies what happened to the payout wallet', () => {
    expect(classifyTreasury(u({ type: 'deposit', usdc: '100.0' }), me)).toEqual({ kind: 'in', usd: 100 });
    expect(classifyTreasury(u({ type: 'internalTransfer', usdc: '10.0', user: other, destination: me, fee: '0.0' }), me)).toEqual({ kind: 'in', usd: 10 });
    expect(classifyTreasury(u({ type: 'accountClassTransfer', usdc: '5.0', toPerp: true }), me)).toEqual({ kind: 'in', usd: 5 });
    expect(classifyTreasury(u({ type: 'send', user: other, destination: me, sourceDex: 'spot', destinationDex: '', token: 'USDC', amount: '8.0', usdcValue: '8.0' }), me)).toEqual({
      kind: 'in',
      usd: 8,
    });
    expect(classifyTreasury(u({ type: 'internalTransfer', usdc: '10.0', user: me, destination: other, fee: '1.0' }), me)).toEqual({
      kind: 'out',
      usd: 10,
      feeUsd: 1,
      destination: other,
      nonce: null,
    });
    expect(
      classifyTreasury(u({ type: 'send', user: me, destination: other, sourceDex: '', destinationDex: '', token: 'USDC', amount: '8.0', usdcValue: '8.0', fee: '0.0', nonce: 77 }), me),
    ).toEqual({ kind: 'out', usd: 8, feeUsd: 0, destination: other, nonce: 77 });
    expect(classifyTreasury(u({ type: 'withdraw', usdc: '50.0', nonce: 1, fee: '1.0' }), me)).toMatchObject({ kind: 'out', usd: 50, feeUsd: 1 });
    // A send's fee counts only when it was charged in USDC (shapes as seen on mainnet).
    const sent = { type: 'send', user: me, destination: other, sourceDex: '', destinationDex: '', token: 'USDC', amount: '100.0', usdcValue: '100.0', nativeTokenFee: '0.0', nonce: 1770665056772 };
    expect(classifyTreasury(u({ ...sent, fee: '1.0', feeToken: 'USDC' }), me)).toMatchObject({ kind: 'out', usd: 100, feeUsd: 1 });
    expect(classifyTreasury(u({ ...sent, fee: '0.0', feeToken: '' }), me)).toMatchObject({ kind: 'out', usd: 100, feeUsd: 0 });
    expect(classifyTreasury(u({ ...sent, fee: '0.002', feeToken: 'HYPE' }), me)).toMatchObject({ kind: 'out', usd: 100, feeUsd: 0 });
    expect(classifyTreasury(u({ type: 'gossipPriorityGasAuction' }), me).kind).toBe('ignore');
    // Into spot, or a token that is not USDC: the perp balance the pools are backed by did not move.
    expect(classifyTreasury(u({ type: 'send', user: other, destination: me, sourceDex: 'spot', destinationDex: 'spot', token: 'USDC', amount: '8.0' }), me).kind).toBe('ignore');
    expect(classifyTreasury(u({ type: 'send', user: other, destination: me, sourceDex: '', destinationDex: '', token: 'HYPE', amount: '8.0' }), me).kind).toBe('ignore');
    expect(classifyTreasury(u({ type: 'spotTransfer', token: 'HYPE', amount: '1.0' }), me).kind).toBe('ignore');
    expect(classifyTreasury(u({ type: 'neverSeenBefore' }), me).kind).toBe('unknown');
  });
});
