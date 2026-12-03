export type BodyReadResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: 'too-large' | 'read-error' };

export type TextReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'too-large' | 'read-error' };

/**
 * Checks whether a declared Content-Length header exceeds `maxBytes`.
 * Returns false when the header is missing or not a valid finite number.
 */
export function isDeclaredContentLengthOverLimit(request: Request, maxBytes: number): boolean {
  const raw = request.headers.get('content-length');
  if (raw === null) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const declared = Number(trimmed);
  return Number.isFinite(declared) && declared > maxBytes;
}

/**
 * Streams `request.body` while enforcing an exact byte cap before buffering or parsing.
 * Cancels the stream immediately as soon as the byte count crosses `maxBytes`.
 */
export async function readBodyWithLimit(request: Request, maxBytes: number): Promise<BodyReadResult> {
  if (isDeclaredContentLengthOverLimit(request, maxBytes)) {
    await request.body?.cancel().catch(() => {});
    return { ok: false, reason: 'too-large' };
  }

  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(new ArrayBuffer(0)) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'too-large' };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, reason: 'read-error' };
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

/** Streams a UTF-8 request body up to `maxBytes` and decodes it to text. */
export async function readTextWithLimit(request: Request, maxBytes: number): Promise<TextReadResult> {
  const result = await readBodyWithLimit(request, maxBytes);
  if (!result.ok) return result;
  return { ok: true, text: new TextDecoder().decode(result.bytes) };
}
