import type { NextRequest } from 'next/server';
import { revokeShare } from '@/lib/share/handlers';
import { serverShareDeps } from '@/lib/share/server';

export const dynamic = 'force-dynamic';

export async function DELETE(request: NextRequest, context: RouteContext<'/api/shares/[slug]'>) {
  const { slug } = await context.params;
  return revokeShare(serverShareDeps, slug, request);
}
