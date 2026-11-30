import type { Revision } from '@/lib/sync/engine';
import type { ApiResult, SyncApi } from '@/lib/sync/runner';
import { SYNC_USER_HEADER, type SyncCollection, type SyncRecord, type SyncSummary } from '@/lib/sync/types';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const path = (collection: SyncCollection, id?: string) =>
  `/api/sync/${collection}${id === undefined ? '' : `/${encodeURIComponent(id)}`}`;

/**
 * Client for app/api/sync, bound to one account: every request carries `userId` in the
 * X-Sync-User header and the server refuses it for any other session. `fetchImpl` is
 * injectable so tests can route to the handlers in-process.
 */
export function createSyncApi(userId: string, fetchImpl: Fetch = (url, init) => fetch(url, init)): SyncApi {
  async function call<T>(url: string, init: RequestInit, read: (body: unknown) => T): Promise<ApiResult<T>> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), [SYNC_USER_HEADER]: userId },
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch {
      return { ok: false, status: 0 };
    }
    const body: unknown = response.status === 204 ? null : await response.json().catch(() => null);
    if (response.ok) return { ok: true, value: read(body) };
    const record = body && typeof body === 'object' ? ((body as { record?: SyncRecord | null }).record ?? null) : null;
    return { ok: false, status: response.status, record };
  }

  const revisionQuery = (base?: Revision) =>
    base ? `?${new URLSearchParams({ version: String(base.version), createdAt: base.createdAt })}` : '';

  return {
    list: (collection) => call(path(collection), { method: 'GET' }, (body) => (body as { records: SyncSummary[] }).records),
    get: (collection, id) => call(path(collection, id), { method: 'GET' }, (body) => (body as { record: SyncRecord }).record),
    put: (collection, id, data, base, editedAt) =>
      call(
        path(collection, id),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            data,
            base,
            ...(editedAt === undefined ? {} : { editedAt: new Date(editedAt).toISOString() }),
          }),
        },
        (body) => (body as { record: SyncRecord }).record
      ),
    remove: (collection, id, base) =>
      call(`${path(collection, id)}${revisionQuery(base)}`, { method: 'DELETE' }, () => null),
  };
}
