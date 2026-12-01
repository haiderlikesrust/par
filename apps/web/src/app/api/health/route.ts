/**
 * The container health check for the website. It only says that this server
 * answers requests: the site holds no data of its own, and a keeper that is
 * down must not take the trading terminal down with it.
 */
export function GET(): Response {
  return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
}
