import { getAuthConfig, readSessionUser } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const [config, user] = await Promise.all([getAuthConfig(), readSessionUser()]);
  return Response.json(
    { configured: config.configured, user },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
