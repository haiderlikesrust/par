import { tokenLogo } from '@/lib/social-image';

/**
 * The token's logo as a PNG at a fixed address, for the token's metadata to
 * point at. It asks nothing of the request, so it is drawn once, when the site
 * is built.
 */
export function GET() {
  return tokenLogo();
}
