/**
 * The product's name, in one place. Everything that shows the brand (site
 * copy, page titles, the keeper's logs, the API's answers) reads it from
 * here, so a rename is one edit.
 */
export const BRAND = {
  name: 'Liftd',
  /** The token's symbol, without the dollar sign. */
  ticker: 'LIFTD',
  /** The token as it is written in copy. */
  cashtag: '$LIFTD',
  tagline: 'Perps with a safety net.',
  /** The site's home. `NEXT_PUBLIC_SITE_URL` overrides it per deployment. */
  domain: 'liftd.trade',
  siteUrl: 'https://liftd.trade',
  apiUrl: 'https://api.liftd.trade',
  /**
   * The X account, with the @. Empty until there is one: nothing links to a handle that does not exist.
   * Still the account opened before the rename; change it here once the handle on X is changed.
   */
  xHandle: '@maydayperps',
} as const;

export type Brand = typeof BRAND;
