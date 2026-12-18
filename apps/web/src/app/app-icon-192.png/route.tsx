import { tokenLogo } from '@/lib/social-image';

/** The 192px icon a phone installs the site with. It asks nothing of the request, so it is drawn once, when the site is built. */
export function GET() {
  return tokenLogo(192);
}
