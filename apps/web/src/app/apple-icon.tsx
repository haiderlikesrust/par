import { tokenLogo } from '@/lib/social-image';

/** The icon a phone shows when the site is added to its home screen. Drawn once, when the site is built. */
export const size = { width: 180, height: 180 };
export const contentType = 'image/png';

export default function AppleIcon() {
  return tokenLogo(size.width);
}
