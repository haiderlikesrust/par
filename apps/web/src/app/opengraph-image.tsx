import { SOCIAL_ALT, SOCIAL_SIZE, socialImage } from '@/lib/social-image';

/** The picture a link to the site shows on social networks and in chats. Drawn once, when the site is built. */
export const alt = SOCIAL_ALT;
export const size = SOCIAL_SIZE;
export const contentType = 'image/png';

export default function Image() {
  return socialImage();
}
