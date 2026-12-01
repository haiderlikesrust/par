import { Composition } from 'remotion';
import { Promo } from './Promo';
import { H, W } from './theme';
import { DURATION, FPS } from './timing';

export const Root: React.FC = () => {
  return <Composition id="ParryPromo" component={Promo} width={W} height={H} fps={FPS} durationInFrames={DURATION} />;
};
