const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const ERRNO_PATTERN = /^[A-Z][A-Z0-9_]{1,40}$/;

const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ABORT_ERR',
  'NETWORK_ERROR',
  'AbortError',
  'TimeoutError',
]);

export type StoreErrorStatus = 500 | 503;

export type StoreLogger = (message: string) => void;

const defaultLogger: StoreLogger = (message) => {
  console.error(message);
};

/**
 * Sanitized error thrown at the database store boundary.
 * Contains only the static operation name, a validated error code, and an HTTP status —
 * never Drizzle query strings, parameters, or row payloads.
 */
export class StoreError extends Error {
  readonly operation: string;
  readonly code: string;
  readonly status: StoreErrorStatus;

  constructor(operation: string, code: string, status: StoreErrorStatus) {
    super(`Store operation ${operation} failed (${code})`);
    this.name = 'StoreError';
    this.operation = operation;
    this.code = code;
    this.status = status;
  }
}

export function isStoreError(error: unknown): error is StoreError {
  return error instanceof StoreError;
}

/**
 * Extract only an allowlisted SQLSTATE or transport error code from an error chain.
 * Never reads or returns error messages, SQL statements, or parameter values.
 */
export function safeDbErrorCode(error: unknown): string {
  const visited = new Set<unknown>();
  let current: unknown = error;
  let sawTypeError = false;
  let fallbackName: string | null = null;

  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (typeof current !== 'object') break;
    if (visited.has(current)) break;
    visited.add(current);

    const record = current as { code?: unknown; name?: unknown; cause?: unknown; sourceError?: unknown };
    if (typeof record.code === 'string') {
      const trimmed = record.code.trim();
      if (SQLSTATE_PATTERN.test(trimmed) || ERRNO_PATTERN.test(trimmed)) {
        return trimmed;
      }
    }
    if (record.name === 'AbortError' || record.name === 'TimeoutError') {
      fallbackName ??= record.name;
    }
    if (current instanceof TypeError) {
      sawTypeError = true;
    }
    current = record.cause ?? record.sourceError;
  }

  if (fallbackName) return fallbackName;
  if (sawTypeError) return 'NETWORK_ERROR';
  return 'UNKNOWN';
}

export function statusForDbErrorCode(code: string): StoreErrorStatus {
  if (code.startsWith('08') || code.startsWith('53') || code.startsWith('57') || UNAVAILABLE_CODES.has(code)) {
    return 503;
  }
  return 500;
}

/**
 * Wrap a Drizzle store operation so database failures log only the operation name
 * and safe error code, then rethrow a sanitized `StoreError`.
 */
export async function runStoreOperation<T>(
  operation: string,
  fn: () => Promise<T>,
  log: StoreLogger = defaultLogger
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof StoreError) throw error;
    const code = safeDbErrorCode(error);
    const status = statusForDbErrorCode(code);
    log(`[db] ${operation} failed (code=${code})`);
    throw new StoreError(operation, code, status);
  }
}

/** Convert a store failure into a generic JSON 500 or 503 response with no internal details. */
export function storeErrorResponse(
  operation: string,
  error: unknown,
  log: StoreLogger = defaultLogger
): Response {
  let status: StoreErrorStatus;
  if (isStoreError(error)) {
    status = error.status;
  } else {
    const code = safeDbErrorCode(error);
    status = statusForDbErrorCode(code);
    log(`[db] ${operation} failed (code=${code})`);
  }
  return Response.json(
    { error: status === 503 ? 'service-unavailable' : 'internal-error' },
    { status, headers: { 'Cache-Control': 'no-store' } }
  );
}
