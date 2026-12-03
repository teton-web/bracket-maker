import { getAuth } from '@/lib/auth/server';
import { createBoundedAuthHandler, type AuthMethod } from '@/lib/auth/route-handler';

function lazy(method: AuthMethod) {
  return createBoundedAuthHandler(() => getAuth().handler(), method);
}

export const GET = lazy('GET');
export const POST = lazy('POST');
export const PUT = lazy('PUT');
export const PATCH = lazy('PATCH');
export const DELETE = lazy('DELETE');
