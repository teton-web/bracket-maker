import { isDeclaredContentLengthOverLimit, readBodyWithLimit } from '@/lib/http/body-limit';

/** Maximum request body size forwarded to the upstream auth proxy (64 KiB). */
export const MAX_AUTH_BODY_BYTES = 64 * 1024;

export type AuthRouteContext = { params: Promise<{ path: string[] }> };
export type AuthMethodHandler = (request: Request, context: AuthRouteContext) => Promise<Response>;
export type AuthMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type AuthHandlers = Record<AuthMethod, AuthMethodHandler>;

const NO_STORE = { 'Cache-Control': 'no-store' };

function jsonError(code: string, status: number): Response {
  return Response.json({ error: code }, { status, headers: NO_STORE });
}

/**
 * Wraps an auth proxy handler to enforce a streaming byte cap before buffering or
 * forwarding to the upstream auth server.
 */
export function createBoundedAuthHandler(
  getHandlers: () => AuthHandlers,
  method: AuthMethod,
  maxBytes: number = MAX_AUTH_BODY_BYTES
): AuthMethodHandler {
  return async (request, context) => {
    if (isDeclaredContentLengthOverLimit(request, maxBytes)) {
      await request.body?.cancel().catch(() => {});
      return jsonError('too-large', 413);
    }

    if (request.method === 'GET' || request.method === 'HEAD' || !request.body) {
      return getHandlers()[method](request, context);
    }

    const read = await readBodyWithLimit(request, maxBytes);
    if (!read.ok) {
      return jsonError(read.reason === 'too-large' ? 'too-large' : 'invalid-body', read.reason === 'too-large' ? 413 : 400);
    }

    const headers = new Headers(request.headers);
    headers.delete('transfer-encoding');
    headers.set('content-length', String(read.bytes.byteLength));
    const forwarded = new Request(request.url, {
      method: request.method,
      headers,
      body: read.bytes,
    });
    return getHandlers()[method](forwarded, context);
  };
}
