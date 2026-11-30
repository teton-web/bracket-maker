import type { NextRequest } from 'next/server';
import { createShare, listShares } from '@/lib/share/handlers';
import { serverShareDeps } from '@/lib/share/server';

// Per-user data: never cached or prerendered
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return listShares(serverShareDeps, request);
}

export async function POST(request: NextRequest) {
  return createShare(serverShareDeps, request);
}
