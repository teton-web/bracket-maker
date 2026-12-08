import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  MAX_AUTH_BODY_BYTES,
  createBoundedAuthHandler,
  type AuthHandlers,
  type AuthMethod,
} from '@/lib/auth/route-handler';
import { readBodyWithLimit, readTextWithLimit } from '@/lib/http/body-limit';
import { isJsonContentType, isTrustedOrigin } from '@/lib/http/request-origin';
import { MAX_SHARE_BODY_BYTES, SHARE_USER_HEADER, createShare } from '@/lib/share/handlers';
import { createMemoryShareStore } from '@/lib/share/memory-store';
import type { ShareStore } from '@/lib/share/store';
import { putRecord } from '@/lib/sync/handlers';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import type { SyncStore } from '@/lib/sync/store';
import { MAX_SYNC_BODY_BYTES, SYNC_USER_HEADER } from '@/lib/sync/types';
import { tournamentData } from './helpers/sync';

const ALICE = 'user-alice';

/** Builds a chunked ReadableStream without a Content-Length header and tracks how many chunks are pulled. */
function chunkedStream(chunkSize: number, totalChunks: number) {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= totalChunks) {
          controller.close();
          return;
        }
        pulled++;
        controller.enqueue(new Uint8Array(chunkSize).fill(0x61)); // 'a'
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );
  return {
    stream,
    get pulled() {
      return pulled;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

function streamingRequest(
  url: string,
  method: string,
  stream: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {}
): Request {
  return new Request(url, {
    method,
    headers,
    body: stream,
    // @ts-expect-error duplex is required by Fetch for ReadableStream request bodies in Node/Bun
    duplex: 'half',
  });
}

describe('streaming body byte limits', () => {
  test('accepts bodies up to exact limit and rejects limit + 1', async () => {
    const exact = new Request('http://localhost/test', { method: 'POST', body: 'a'.repeat(16) });
    const ok = await readTextWithLimit(exact, 16);
    expect(ok).toEqual({ ok: true, text: 'a'.repeat(16) });

    const over = new Request('http://localhost/test', { method: 'POST', body: 'a'.repeat(17) });
    expect(await readTextWithLimit(over, 16)).toEqual({ ok: false, reason: 'too-large' });

    // Multi-byte UTF-8 counts raw bytes (5 * 4 = 20 bytes > 16)
    const multiByte = new Request('http://localhost/test', { method: 'POST', body: '😀'.repeat(5) });
    expect(await readBodyWithLimit(multiByte, 16)).toEqual({ ok: false, reason: 'too-large' });
  });

  test('stops reading an oversized stream without Content-Length as soon as it crosses the limit without cancelling the socket', async () => {
    const src = chunkedStream(1024, 500);
    const req = streamingRequest('http://localhost/test', 'POST', src.stream);
    expect(req.headers.get('content-length')).toBeNull();

    const result = await readBodyWithLimit(req, 4096);
    expect(result).toEqual({ ok: false, reason: 'too-large' });
    expect(src.cancelled).toBe(false);
    // Stopped immediately on the 5th 1 KiB chunk rather than reading all 500 chunks
    expect(src.pulled).toBeLessThanOrEqual(6);
  });

  test('rejects declared oversized Content-Length before pulling any stream chunk', async () => {
    const src = chunkedStream(1024, 100);
    const req = streamingRequest('http://localhost/test', 'POST', src.stream, { 'Content-Length': '999999' });

    const result = await readBodyWithLimit(req, 4096);
    expect(result).toEqual({ ok: false, reason: 'too-large' });
    expect(src.pulled).toBe(0);
    expect(src.cancelled).toBe(false);
  });

  test('delivers a client-visible 413 over a real Node HTTP server for chunked and declared over-limit bodies', () => {
    const transpiled = new Bun.Transpiler({ loader: 'ts' }).transformSync(
      readFileSync('lib/http/body-limit.ts', 'utf8')
    );
    const script = `
      import http from 'node:http';
      const modUrl = 'data:text/javascript;base64,' + Buffer.from(${JSON.stringify(transpiled)}).toString('base64');
      const { readBodyWithLimit } = await import(modUrl);

      const server = http.createServer(async (req, res) => {
        const webReq = new Request('http://127.0.0.1' + req.url, {
          method: req.method,
          headers: req.headers,
          body: req,
          duplex: 'half',
        });
        const result = await readBodyWithLimit(webReq, 4096);
        const status = result.ok ? 200 : result.reason === 'too-large' ? 413 : 400;
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(result.ok ? { bytes: result.bytes.byteLength } : { error: result.reason }));
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      const sendChunkedOverLimit = () => new Promise((resolve, reject) => {
        const clientReq = http.request({
          hostname: '127.0.0.1',
          port,
          path: '/chunked',
          method: 'POST',
          headers: { 'transfer-encoding': 'chunked' },
        });
        let settled = false;
        clientReq.on('response', (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => {
            settled = true;
            clientReq.destroy();
            resolve({ status: res.statusCode, body });
          });
        });
        clientReq.on('error', (err) => {
          if (!settled) reject(err);
        });
        let written = 0;
        const timer = setInterval(() => {
          if (settled || clientReq.destroyed) {
            clearInterval(timer);
            return;
          }
          clientReq.write(Buffer.alloc(1024, 0x61));
          written++;
          if (written >= 24) {
            clearInterval(timer);
            clientReq.end();
          }
        }, 5);
      });

      const sendDeclaredOverLimit = () => new Promise((resolve, reject) => {
        const clientReq = http.request({
          hostname: '127.0.0.1',
          port,
          path: '/declared',
          method: 'POST',
          headers: { 'content-length': '999999' },
        });
        let settled = false;
        clientReq.on('response', (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => {
            settled = true;
            clientReq.destroy();
            resolve({ status: res.statusCode, body });
          });
        });
        clientReq.on('error', (err) => {
          if (!settled) reject(err);
        });
        clientReq.write(Buffer.alloc(1024, 0x61));
      });

      const chunked = await sendChunkedOverLimit();
      const declared = await sendDeclaredOverLimit();
      server.close();
      server.closeAllConnections?.();
      process.stdout.write(JSON.stringify({ chunked, declared }));
    `;

    const run = spawnSync('node', ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(run.status).toBe(0);
    const parsed = JSON.parse(run.stdout) as {
      chunked: { status: number; body: string };
      declared: { status: number; body: string };
    };
    expect(parsed.chunked.status).toBe(413);
    expect(JSON.parse(parsed.chunked.body)).toEqual({ error: 'too-large' });
    expect(parsed.declared.status).toBe(413);
    expect(JSON.parse(parsed.declared.body)).toEqual({ error: 'too-large' });
  });
});

describe('auth catch-all streaming byte limit', () => {
  const ctx = { params: Promise.resolve({ path: ['sign-in', 'email'] }) };

  test('returns 413 on oversized stream without Content-Length and never calls upstream auth', async () => {
    let upstreamCalled = false;
    const fakeHandlers: AuthHandlers = {
      GET: async () => ((upstreamCalled = true), Response.json({ ok: true })),
      POST: async () => ((upstreamCalled = true), Response.json({ ok: true })),
      PUT: async () => ((upstreamCalled = true), Response.json({ ok: true })),
      PATCH: async () => ((upstreamCalled = true), Response.json({ ok: true })),
      DELETE: async () => ((upstreamCalled = true), Response.json({ ok: true })),
    };

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as AuthMethod[]) {
      upstreamCalled = false;
      const src = chunkedStream(8192, 200); // 1.6 MiB stream, limit is 64 KiB
      const handler = createBoundedAuthHandler(() => fakeHandlers, method);
      const req = streamingRequest('http://localhost/api/auth/sign-in/email', method, src.stream, {
        'Content-Type': 'application/json',
      });
      expect(req.headers.get('content-length')).toBeNull();

      const res = await handler(req, ctx);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'too-large' });
      expect(upstreamCalled).toBe(false);
      expect(src.cancelled).toBe(false);
      expect(src.pulled).toBeLessThanOrEqual(Math.ceil(MAX_AUTH_BODY_BYTES / 8192) + 2);
    }
  });

  test('forwards valid streaming auth requests with exact body and headers intact', async () => {
    let forwardedBody = '';
    let forwardedCookie = '';
    const fakeHandlers: AuthHandlers = {
      GET: async () => Response.json({ ok: true }),
      POST: async (req) => {
        forwardedBody = await req.text();
        forwardedCookie = req.headers.get('cookie') ?? '';
        return Response.json({ ok: true }, { status: 200 });
      },
      PUT: async () => Response.json({ ok: true }),
      PATCH: async () => Response.json({ ok: true }),
      DELETE: async () => Response.json({ ok: true }),
    };

    const payload = JSON.stringify({ email: 'a@example.com', password: 'secret' });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    });
    const handler = createBoundedAuthHandler(() => fakeHandlers, 'POST');
    const res = await handler(
      streamingRequest('http://localhost/api/auth/sign-in/email', 'POST', stream, {
        'Content-Type': 'application/json',
        Cookie: '__Secure-neon-auth.session_token=abc',
      }),
      ctx
    );

    expect(res.status).toBe(200);
    expect(forwardedBody).toBe(payload);
    expect(forwardedCookie).toBe('__Secure-neon-auth.session_token=abc');
  });

  test('auth catch-all route uses createBoundedAuthHandler', () => {
    const source = readFileSync('app/api/auth/[...path]/route.ts', 'utf8');
    expect(source).toContain('createBoundedAuthHandler');
  });
});

describe('share and sync streaming byte limits', () => {
  test('share creation returns 413 on oversized stream without Content-Length before session lookup or DB', async () => {
    let sessionCalled = false;
    let dbCalled = false;
    const spyStore: ShareStore = {
      ownsTournament: async () => ((dbCalled = true), true),
      create: async () => {
        dbCalled = true;
        throw new Error('should not be called');
      },
      listActive: async () => [],
      revoke: async () => false,
      resolve: async () => null,
    };

    const src = chunkedStream(1024, 200); // 200 KiB stream, limit is 4 KiB
    const req = streamingRequest('http://localhost/api/shares', 'POST', src.stream, {
      Origin: 'http://localhost',
      'Content-Type': 'application/json',
    });
    expect(req.headers.get('content-length')).toBeNull();

    const res = await createShare(
      {
        getUserId: async () => ((sessionCalled = true), ALICE),
        getStore: () => spyStore,
      },
      req
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too-large' });
    expect(sessionCalled).toBe(false);
    expect(dbCalled).toBe(false);
    expect(src.cancelled).toBe(false);
    expect(src.pulled).toBeLessThanOrEqual(Math.ceil(MAX_SHARE_BODY_BYTES / 1024) + 2);
  });

  test('share creation returns 413 on declared oversized Content-Length before pulling stream or calling getUserId', async () => {
    let sessionCalled = false;
    let storeCalled = false;
    const src = chunkedStream(1024, 20);
    const req = streamingRequest('http://localhost/api/shares', 'POST', src.stream, {
      Origin: 'http://localhost',
      'Content-Type': 'application/json',
      'Content-Length': String(MAX_SHARE_BODY_BYTES + 1),
    });

    const res = await createShare(
      {
        getUserId: async () => ((sessionCalled = true), ALICE),
        getStore: () => ((storeCalled = true), null),
      },
      req
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too-large' });
    expect(sessionCalled).toBe(false);
    expect(storeCalled).toBe(false);
    expect(src.pulled).toBe(0);
    expect(src.cancelled).toBe(false);
  });

  test('sync write returns 413 on oversized stream without Content-Length before session lookup or DB', async () => {
    let sessionCalled = false;
    let dbCalled = false;
    const spyStore: SyncStore = {
      list: async () => ((dbCalled = true), []),
      get: async () => ((dbCalled = true), null),
      insert: async () => ((dbCalled = true), null),
      update: async () => ((dbCalled = true), null),
      remove: async () => ((dbCalled = true), false),
    };

    const chunkSize = 256 * 1024; // 256 KiB per chunk; exceeds MAX_SYNC_BODY_BYTES well before 100 chunks
    const src = chunkedStream(chunkSize, 100);
    const req = streamingRequest('http://localhost/api/sync/tournaments/t1', 'PUT', src.stream, {
      [SYNC_USER_HEADER]: ALICE,
      'Content-Type': 'application/json',
    });
    expect(req.headers.get('content-length')).toBeNull();

    const res = await putRecord(
      {
        getUserId: async () => ((sessionCalled = true), ALICE),
        getStore: () => spyStore,
      },
      'tournaments',
      't1',
      req
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too-large' });
    expect(sessionCalled).toBe(false);
    expect(dbCalled).toBe(false);
    expect(src.cancelled).toBe(false);
    expect(src.pulled).toBeLessThanOrEqual(Math.ceil(MAX_SYNC_BODY_BYTES / chunkSize) + 2);
  });

  test('sync write returns 413 on declared oversized Content-Length before pulling stream or calling getUserId', async () => {
    let sessionCalled = false;
    let storeCalled = false;
    const src = chunkedStream(1024, 20);
    const req = streamingRequest('http://localhost/api/sync/tournaments/t1', 'PUT', src.stream, {
      [SYNC_USER_HEADER]: ALICE,
      'Content-Type': 'application/json',
      'Content-Length': String(MAX_SYNC_BODY_BYTES + 1),
    });

    const res = await putRecord(
      {
        getUserId: async () => ((sessionCalled = true), ALICE),
        getStore: () => ((storeCalled = true), null),
      },
      'tournaments',
      't1',
      req
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too-large' });
    expect(sessionCalled).toBe(false);
    expect(storeCalled).toBe(false);
    expect(src.pulled).toBe(0);
    expect(src.cancelled).toBe(false);
  });
});

describe('share creation origin and content-type validation', () => {
  async function setupShareEnv() {
    const sync = createMemorySyncStore();
    const shares = createMemoryShareStore(sync);
    await sync.insert('tournaments', ALICE, { id: 't1', name: 'Cup', data: tournamentData('t1', 'Cup') });
    let n = 0;
    const deps = {
      getUserId: async () => ALICE,
      getStore: () => shares,
      newSlug: () => `slug${String(++n).padStart(18, '0')}`,
    };
    return { shares, deps };
  }

  test('allows same-origin JSON and charset-qualified JSON requests', async () => {
    const { shares, deps } = await setupShareEnv();

    const res1 = await createShare(
      deps,
      new Request('http://localhost:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Host: 'localhost:3000',
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
          [SHARE_USER_HEADER]: ALICE,
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      })
    );
    expect(res1.status).toBe(201);

    const res2 = await createShare(
      deps,
      new Request('https://app.example.com/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          Host: 'app.example.com',
          'Content-Type': 'application/json; charset=utf-8',
          [SHARE_USER_HEADER]: ALICE,
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      })
    );
    expect(res2.status).toBe(201);

    // Behind TLS proxy (internal http URL + X-Forwarded-Proto: https)
    const res3 = await createShare(
      deps,
      new Request('http://app.example.com/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
          [SHARE_USER_HEADER]: ALICE,
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      })
    );
    expect(res3.status).toBe(201);

    // Internal request URL differing from public origin via X-Forwarded-Host + X-Forwarded-Proto
    const res4 = await createShare(
      deps,
      new Request('http://127.0.0.1:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          Host: '127.0.0.1:3000',
          'X-Forwarded-Host': 'app.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
          [SHARE_USER_HEADER]: ALICE,
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      })
    );
    expect(res4.status).toBe(201);

    // Next.js http://n fallback URL with Host + X-Forwarded-Proto
    const res5 = await createShare(
      deps,
      new Request('http://n/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
          [SHARE_USER_HEADER]: ALICE,
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      })
    );
    expect(res5.status).toBe(201);

    // Comma-separated proxy headers and default HTTPS port normalization
    const res6 = await createShare(
      deps,
      new Request('http://internal-app:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          'X-Forwarded-Host': 'app.example.com:443, edge-proxy.internal',
          'X-Forwarded-Proto': 'https, http',
          'Content-Type': 'application/json',
          [SHARE_USER_HEADER]: ALICE,
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      })
    );
    expect(res6.status).toBe(201);

    // Internal listener URL with public localhost Host header
    const res7 = await createShare(
      deps,
      new Request('http://127.0.0.1:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Host: 'localhost:3000',
          'Content-Type': 'application/json',
          [SHARE_USER_HEADER]: ALICE,
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      })
    );
    expect(res7.status).toBe(201);

    expect(await shares.listActive(ALICE, 't1')).toHaveLength(7);
  });

  test('allows absent Origin only when Sec-Fetch-Site is same-origin or none', async () => {
    const { shares, deps } = await setupShareEnv();

    for (const fetchSite of ['same-origin', 'none']) {
      const res = await createShare(
        deps,
        new Request('http://localhost/api/shares', {
          method: 'POST',
          headers: {
            'Sec-Fetch-Site': fetchSite,
            'Content-Type': 'application/json',
            [SHARE_USER_HEADER]: ALICE,
          },
          body: JSON.stringify({ tournamentId: 't1' }),
        })
      );
      expect(res.status).toBe(201);
    }
    expect(await shares.listActive(ALICE, 't1')).toHaveLength(2);
  });

  test('rejects untrusted Origin or conservative absent-Origin cases with 403 and creates no row', async () => {
    const { shares, deps } = await setupShareEnv();

    const rejectedRequests = [
      // Cross-origin
      new Request('http://localhost:3000/api/shares', {
        method: 'POST',
        headers: { Origin: 'https://other.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Different port
      new Request('http://localhost:3000/api/shares', {
        method: 'POST',
        headers: { Origin: 'http://localhost:4000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Opaque origin
      new Request('http://localhost:3000/api/shares', {
        method: 'POST',
        headers: { Origin: 'null', 'Content-Type': 'application/json' },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Empty Origin
      new Request('http://localhost:3000/api/shares', {
        method: 'POST',
        headers: { Origin: '', 'Content-Type': 'application/json' },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // HTTP origin against HTTPS target
      new Request('https://app.example.com/api/shares', {
        method: 'POST',
        headers: { Origin: 'http://app.example.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Absent Origin and absent Sec-Fetch-Site
      new Request('http://localhost/api/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Absent Origin with cross-site or same-site Sec-Fetch-Site
      new Request('http://localhost/api/shares', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      new Request('http://localhost/api/shares', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'same-site', 'Content-Type': 'application/json' },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Mismatched Host header vs Origin
      new Request('https://app.example.com/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          Host: 'other.example',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Sibling subdomain behind proxy (X-Forwarded-Host)
      new Request('http://127.0.0.1:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://sibling.example.com',
          Host: '127.0.0.1:3000',
          'X-Forwarded-Host': 'app.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Foreign prefix-matching domain behind proxy
      new Request('http://127.0.0.1:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com.other.example',
          Host: '127.0.0.1:3000',
          'X-Forwarded-Host': 'app.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Internal origin does not match public X-Forwarded-Host
      new Request('http://127.0.0.1:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:3000',
          Host: '127.0.0.1:3000',
          'X-Forwarded-Host': 'app.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // HTTP origin against HTTPS X-Forwarded-Proto on internal URL
      new Request('http://n/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'http://app.example.com',
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Sibling origin against http://n with public Host header
      new Request('http://n/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://sub.app.example.com',
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Fallback http://n URL without Host or X-Forwarded-Host
      new Request('http://n/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'http://n',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Malformed X-Forwarded-Host
      new Request('http://127.0.0.1:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          'X-Forwarded-Host': 'app.example.com/path',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Invalid X-Forwarded-Proto
      new Request('http://127.0.0.1:3000/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          'X-Forwarded-Host': 'app.example.com',
          'X-Forwarded-Proto': 'ftp',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
      // Sec-Fetch-Site: same-site rejected even with matching Origin
      new Request('https://app.example.com/api/shares', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.com',
          Host: 'app.example.com',
          'Sec-Fetch-Site': 'same-site',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tournamentId: 't1' }),
      }),
    ];

    for (const req of rejectedRequests) {
      expect(isTrustedOrigin(req)).toBe(false);
      const res = await createShare(deps, req);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden-origin' });
    }
    expect(await shares.listActive(ALICE, 't1')).toHaveLength(0);
  });

  test('rejects non-JSON Content-Type with 415 and creates no row', async () => {
    const { shares, deps } = await setupShareEnv();

    for (const contentType of [
      undefined,
      'text/plain',
      'text/plain; charset=utf-8',
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=abc',
    ]) {
      const headers: Record<string, string> = { Origin: 'http://localhost' };
      if (contentType !== undefined) headers['Content-Type'] = contentType;
      const req = new Request('http://localhost/api/shares', {
        method: 'POST',
        headers,
        body: JSON.stringify({ tournamentId: 't1' }),
      });
      expect(isJsonContentType(req)).toBe(false);
      const res = await createShare(deps, req);
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ error: 'unsupported-media-type' });
    }
    expect(await shares.listActive(ALICE, 't1')).toHaveLength(0);
  });
});
