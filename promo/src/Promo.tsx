import { AbsoluteFill, useCurrentFrame } from 'remotion';
import { useBrandFonts } from './fonts';
import { E, lerp, track } from './lib/math';
import { Backdrop, Vignette } from './scenes/Backdrop';
import { CoinLayer, CoinText } from './scenes/Coin';
import { EndCard } from './scenes/EndCard';
import { Flow } from './scenes/Flow';
import { Headline, headlineShake } from './scenes/Headline';
import { MarkLayer } from './scenes/MarkLayer';
import { Terminal } from './scenes/Terminal';
import { TerminalCaption } from './scenes/TerminalCaption';
import { PANEL, stageCam, stageTransform, termProgress } from './stage';
import { C, H, W } from './theme';
import { T } from './timing';
import { ChartWorld } from './world/ChartWorld';

/**
 * The film. One space, one camera:
 *
 *   chart world  ->  (pull out)  terminal  ->  (pull out)  money flow
 *                ->  (push in)   coin      ->  end card
 *
 * The chart world keeps playing inside the terminal's pane, and the terminal
 * keeps running as a node of the flow diagram, so nothing is ever swapped
 * for a still.
 */
export const Promo: React.FC = () => {
  const f = useCurrentFrame();
  const ready = useBrandFonts();
  if (!ready) return null;

  const term = termProgress(f);
  const hs = headlineShake(f);
  const shakeT = `translate(${hs.x.toFixed(2)}px, ${hs.y.toFixed(2)}px)`;

  // Act one: the chart pane is the whole frame.
  if (f < T.pull1) {
    return (
      <AbsoluteFill style={{ background: C.page, overflow: 'hidden' }}>
        <div style={{ position: 'absolute', inset: 0, transform: shakeT }}>
          <ChartWorld frame={f} />
        </div>
        <Headline frame={f} />
        <MarkLayer frame={f} />
        <Vignette />
      </AbsoluteFill>
    );
  }

  const cam = stageCam(f);
  // The terminal turns in 3D as it comes into view, then keeps drifting.
  const float = Math.sin(f * 0.045) * 0.9 * term;
  const rotY =
    track(f, [
      [T.pull1, 0],
      [T.pull1End, 15, E.camera],
      [T.pull2, 9.5, E.linear],
      [T.pull2End, 8, E.camera],
      [T.coinPush, 5, E.linear],
    ]) + float;
  const rotX =
    track(f, [
      [T.pull1, 0],
      [T.pull1End, 6.5, E.camera],
      [T.pull2, 4, E.linear],
      [T.pull2End, 3, E.camera],
    ]) +
    float * 0.4;
  const rotZ = track(f, [
    [T.pull1, 0],
    [T.pull1End, -1.1, E.camera],
    [T.pull2, -0.4, E.linear],
    [T.pull2End, 0, E.camera],
  ]);
  const stageVisible = f < T.coinSettle + 6;

  return (
    <AbsoluteFill style={{ background: C.page, overflow: 'hidden' }}>
      <Backdrop frame={f} />

      {stageVisible && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: W,
            height: H,
            transformOrigin: '0 0',
            transform: stageTransform(cam),
            perspective: 620,
            perspectiveOrigin: `${PANEL.cx}px ${PANEL.cy}px`,
          }}
        >
          <Flow frame={f} />
          <div
            style={{
              position: 'absolute',
              left: PANEL.cx - PANEL.w / 2,
              top: PANEL.cy - PANEL.h / 2,
              width: PANEL.w,
              height: PANEL.h,
              transformOrigin: '50% 50%',
              transform: `scale3d(${PANEL.scale}, ${PANEL.scale}, ${PANEL.scale}) rotateY(${rotY.toFixed(3)}deg) rotateX(${rotX.toFixed(3)}deg) rotateZ(${rotZ.toFixed(3)}deg)`,
              opacity: 1 - track(f, [[T.coinPush + 8, 0], [T.coinSettle - 4, 1, E.linear]]),
            }}
          >
            <Terminal frame={f}>
              <ChartWorld frame={f} ui={lerp(1, 1.75, term)} term={term} />
            </Terminal>
          </div>
        </div>
      )}

      <Headline frame={f} />
      <TerminalCaption frame={f} />
      <CoinLayer frame={f} />
      <CoinText frame={f} />
      <EndCard frame={f} />
      <MarkLayer frame={f} />
      <Vignette />
    </AbsoluteFill>
  );
};
