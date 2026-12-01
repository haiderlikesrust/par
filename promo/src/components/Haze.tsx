import { Img, staticFile } from 'remotion';
import { H, W } from '../theme';

/**
 * A generated plate of lime haze on black, screened over the background for
 * depth. It always drifts: `x`/`y` are extra offsets in pixels (use them for
 * camera parallax), `grey` drains the colour (0..1).
 */
export const Haze: React.FC<{
  which: 'a' | 'b';
  frame: number;
  opacity: number;
  x?: number;
  y?: number;
  scale?: number;
  grey?: number;
  flip?: boolean;
}> = ({ which, frame, opacity, x = 0, y = 0, scale = 1.3, grey = 0, flip = false }) => {
  if (opacity <= 0.005) return null;
  const dx = Math.sin(frame * 0.011 + (which === 'a' ? 0 : 2)) * 46 + x;
  const dy = Math.cos(frame * 0.008 + (which === 'a' ? 1 : 0)) * 22 + y;
  return (
    <Img
      src={staticFile(`hf/haze-${which}.png`)}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: W,
        height: H,
        objectFit: 'cover',
        opacity,
        mixBlendMode: 'screen',
        filter: grey > 0.01 ? `grayscale(${grey})` : undefined,
        transform: `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(${flip ? -scale : scale}, ${scale})`,
        transformOrigin: '50% 60%',
        pointerEvents: 'none',
      }}
    />
  );
};
