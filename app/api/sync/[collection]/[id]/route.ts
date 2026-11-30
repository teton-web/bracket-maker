import type { NextRequest } from 'next/server';
import { deleteRecord, getRecord, putRecord } from '@/lib/sync/handlers';
import { serverSyncDeps } from '@/lib/sync/server-deps';

// Per-user data: never cached or prerendered
export const dynamic = 'force-dynamic';

type Context = RouteContext<'/api/sync/[collection]/[id]'>;

export async function GET(request: NextRequest, context: Context) {
  const { collection, id } = await context.params;
  return getRecord(serverSyncDeps, collection, id, request);
}

export async function PUT(request: NextRequest, context: Context) {
  const { collection, id } = await context.params;
  return putRecord(serverSyncDeps, collection, id, request);
}

export async function DELETE(request: NextRequest, context: Context) {
  const { collection, id } = await context.params;
  return deleteRecord(serverSyncDeps, collection, id, request);
}
