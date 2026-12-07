import { SOCIAL_ALT, SOCIAL_SIZE, socialImage } from '@/lib/social-image';

/** The same picture, for X's large card. */
export const alt = SOCIAL_ALT;
export const size = SOCIAL_SIZE;
export const contentType = 'image/png';

export default function Image() {
  return socialImage();
}
