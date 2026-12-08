import { coingeckoHealth } from '../../../../../lib/market/coingecko-api';

export const dynamic = 'force-dynamic';
export async function GET() {
  return Response.json({ data: await coingeckoHealth() }, { headers: { 'Cache-Control': 'no-store' } });
}
