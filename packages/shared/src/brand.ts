/**
 * The product's name, in one place. Everything that shows the brand (site
 * copy, page titles, the keeper's logs, the API's answers) reads it from
 * here, so a rename is one edit.
 */
export const BRAND = {
  name: 'Mayday',
  /** The token's symbol, without the dollar sign. */
  ticker: 'MAYDAY',
  /** The token as it is written in copy. */
  cashtag: '$MAYDAY',
  tagline: 'Trade at 100×. Call Mayday.',
  /** The site's home. `NEXT_PUBLIC_SITE_URL` overrides it per deployment. */
  domain: 'mayday.fast',
  siteUrl: 'https://mayday.fast',
  apiUrl: 'https://api.mayday.fast',
  /** The X account, with the @. Empty until there is one: nothing links to a handle that does not exist. */
  xHandle: '@maydayperps',
} as const;

export type Brand = typeof BRAND;
