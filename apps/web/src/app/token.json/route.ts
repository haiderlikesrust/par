import { BRAND } from '@app/shared';
import { SITE_URL } from '@/lib/env';

/**
 * The token's description, at a fixed address for the token's on-chain
 * metadata to point at: wallets and explorers read the name, the symbol and
 * the picture from here. It asks nothing of the request, so it is written
 * once, when the site is built.
 */
export function GET(): Response {
  return Response.json(
    {
      name: BRAND.name,
      symbol: BRAND.ticker,
      description: `${BRAND.name}: perps at up to 100×, with a fee-funded pool that answers when a holder is about to be liquidated. Rescues are best-effort. Refunds are paid as fees arrive.`,
      image: `${SITE_URL}/token-logo.png`,
      external_url: SITE_URL,
    },
    { headers: { 'Access-Control-Allow-Origin': '*' } },
  );
}
