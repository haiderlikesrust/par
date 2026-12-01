import { Haze } from '../components/Haze';
import { hash, mod, ramp } from '../lib/math';
import { stageCam } from '../stage';
import { C, H, RGB, W, rgba } from '../theme';
import { T } from '../timing';

/**
 * What is behind the stage: a dotted grid and drifting dust on two depths,
 * both moved by the stage camera at a fraction of its speed, plus a slow pool
 * of lime light. It is never still.
 */
export const Backdrop: React.FC<{ frame: number }> = ({ frame: f }) => {
  const cam = stageCam(f);
  const prev = stageCam(f - 1);
  // Far layers zoom far less than the stage does.
  const z1 = cam.zoom ** 0.3;
  const z2 = cam.zoom ** 0.55;
  const drift = f * 0.35;
  const ox1 = -cam.x * 0.22 * z1 - drift;
  const oy1 = -cam.y * 0.22 * z1 - drift * 0.4;
  const ox2 = -cam.x * 0.45 * z2 - drift * 1.6;
  const oy2 = -cam.y * 0.45 * z2 - drift * 0.6;
  const cell1 = 56 * z1;
  const cell2 = 168 * z2;
  const show = ramp(f, T.pull1, T.pull1 + 14);
  if (show <= 0) return null;

  // Dust, smeared by camera speed.
  const vx = (cam.x - prev.x) * cam.zoom * 0.8 + 0.6;
  const vy = (cam.y - prev.y) * cam.zoom * 0.8 + 0.2;
  const dz = Math.log(cam.zoom / prev.zoom) * 900;
  const dust: React.ReactNode[] = [];
  const TW = W + 300;
  const TH = H + 300;
  for (let i = 0; i < 46; i++) {
    const depth = 0.4 + hash(i, 201) * 1.2;
    const x = mod(hash(i, 202) * TW - cam.x * cam.zoom ** 0.6 * 0.5 * depth - f * depth * 0.9, TW) - 150;
    const y = mod(hash(i, 203) * TH - cam.y * cam.zoom ** 0.6 * 0.5 * depth - f * depth * 0.25, TH) - 150;
    // Zooming streaks radiate from the centre.
    const rx = ((x - W / 2) / W) * dz * depth;
    const ry = ((y - H / 2) / W) * dz * depth;
    const sx = -vx * depth * 1.4 + rx;
    const sy = -vy * depth * 1.4 + ry;
    dust.push(
      <line
        key={i}
        x1={x}
        y1={y}
        x2={x + sx}
        y2={y + sy}
        stroke={hash(i, 204) > 0.72 ? C.lime : C.text2}
        strokeOpacity={0.1 + hash(i, 205) * 0.3}
        strokeWidth={1.2 + depth * 1.5}
        strokeLinecap="round"
      />,
    );
  }

  const gx = W * (0.5 + 0.18 * Math.sin(f * 0.012)) - (cam.x - 960) * 0.15;
  const gy = H * (0.52 + 0.12 * Math.cos(f * 0.017));

  return (
    <div style={{ position: 'absolute', inset: 0, opacity: show, background: C.page }}>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: `radial-gradient(1000px 760px at ${gx}px ${gy}px, ${rgba(RGB.lime, 0.055)}, transparent 70%)`,
        }}
      />
      <Haze which="a" frame={f} opacity={0.5} x={-(cam.x - 960) * 0.12 * z1} y={-(cam.y - 540) * 0.12 * z1 + 60} scale={1.25 + 0.1 * (z1 - 1)} />
      <Haze which="b" frame={f + 200} opacity={0.32} x={(cam.x - 960) * 0.05} y={90} scale={1.45} flip />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage: `radial-gradient(circle, rgba(255,255,255,0.11) 1.2px, transparent 1.8px)`,
          backgroundSize: `${cell1}px ${cell1}px`,
          backgroundPosition: `${ox1}px ${oy1}px`,
        }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage: `linear-gradient(rgba(255,255,255,0.035) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.035) 1px, transparent 1px)`,
          backgroundSize: `${cell2}px ${cell2}px`,
          backgroundPosition: `${ox2}px ${oy2}px`,
        }}
      />
      <svg width={W} height={H} style={{ position: 'absolute', inset: 0 }}>
        {dust}
      </svg>
    </div>
  );
};

/** Darkened corners over the whole frame. */
export const Vignette: React.FC = () => (
  <div
    style={{
      position: 'absolute',
      inset: 0,
      background: 'radial-gradient(ellipse at center, transparent 52%, rgba(0,0,0,0.5) 100%)',
      pointerEvents: 'none',
    }}
  />
);
