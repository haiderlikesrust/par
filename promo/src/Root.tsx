import { Composition, Still } from 'remotion';
import { Promo } from './Promo';
import { AVATAR, BANNER_H, BANNER_W, PREVIEW_H, XAvatar, XAvatarDark, XBanner, XPreview } from './social/XAssets';
import { H, W } from './theme';
import { DURATION, FPS } from './timing';

export const Root: React.FC = () => {
  return (
    <>
      <Composition id="ParryPromo" component={Promo} width={W} height={H} fps={FPS} durationInFrames={DURATION} />
      {/* Stills for the X profile: `npm run social` writes them to out/social. */}
      <Still id="XAvatar" component={XAvatar} width={AVATAR} height={AVATAR} />
      <Still id="XAvatarDark" component={XAvatarDark} width={AVATAR} height={AVATAR} />
      <Still id="XBanner" component={XBanner} width={BANNER_W} height={BANNER_H} />
      {/* How X lays the two out together. A check, not an upload. */}
      <Still id="XPreview" component={XPreview} width={BANNER_W} height={PREVIEW_H} />
    </>
  );
};
