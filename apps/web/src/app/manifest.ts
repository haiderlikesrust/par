import type { MetadataRoute } from 'next';
import { BRAND } from '@app/shared';

/**
 * What a phone needs to put the site on its home screen as an app: a name, an
 * icon, and where to open. It opens on the terminal, full screen, with the
 * site's own tab bar at the bottom.
 *
 * The icons are the token logo: a full square of signal orange with the mark
 * well inside it, so a phone can cut it to any shape.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: `${BRAND.name} — ${BRAND.tagline}`,
    short_name: BRAND.name,
    description: `Trade perps with a holder-funded pool behind you. Rescues are best-effort and refunds are paid as fees arrive; neither is guaranteed.`,
    start_url: '/trade',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#0d1118',
    theme_color: '#0d1118',
    categories: ['finance'],
    icons: [
      { src: '/brand/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/brand/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/brand/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    shortcuts: [
      { name: 'Trade', url: '/trade' },
      { name: 'Radar', url: '/radar' },
      { name: `My ${BRAND.name}`, url: '/me' },
    ],
  };
}
