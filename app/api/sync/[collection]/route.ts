import type { NextRequest } from 'next/server';
import { listRecords } from '@/lib/sync/handlers';
import { serverSyncDeps } from '@/lib/sync/server-deps';

// Per-user data: never cached or prerendered
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, context: RouteContext<'/api/sync/[collection]'>) {
  const { collection } = await context.params;
  return listRecords(serverSyncDeps, collection, request);
}
