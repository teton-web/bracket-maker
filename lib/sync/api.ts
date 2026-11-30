import type { ApiResult, SyncApi } from '@/lib/sync/runner';
import type { SyncCollection, SyncRecord, SyncSummary } from '@/lib/sync/types';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const path = (collection: SyncCollection, id?: string) =>
  `/api/sync/${collection}${id === undefined ? '' : `/${encodeURIComponent(id)}`}`;

/** Client for app/api/sync. `fetchImpl` is injectable so tests can route to the handlers in-process. */
export function createSyncApi(fetchImpl: Fetch): SyncApi {
  async function call<T>(url: string, init: RequestInit, read: (body: unknown) => T): Promise<ApiResult<T>> {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, credentials: 'same-origin', cache: 'no-store' });
    } catch {
      return { ok: false, status: 0 };
    }
    const body: unknown = response.status === 204 ? null : await response.json().catch(() => null);
    if (response.ok) return { ok: true, value: read(body) };
    const record = body && typeof body === 'object' ? ((body as { record?: SyncRecord | null }).record ?? null) : null;
    return { ok: false, status: response.status, record };
  }

  return {
    list: (collection) => call(path(collection), { method: 'GET' }, (body) => (body as { records: SyncSummary[] }).records),
    get: (collection, id) => call(path(collection, id), { method: 'GET' }, (body) => (body as { record: SyncRecord }).record),
    put: (collection, id, data, baseVersion, editedAt) =>
      call(
        path(collection, id),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            data,
            baseVersion,
            ...(editedAt === undefined ? {} : { editedAt: new Date(editedAt).toISOString() }),
          }),
        },
        (body) => (body as { record: SyncRecord }).record
      ),
    remove: (collection, id, baseVersion) =>
      call(`${path(collection, id)}${baseVersion === undefined ? '' : `?baseVersion=${baseVersion}`}`, { method: 'DELETE' }, () => null),
  };
}

/** The browser's client: same-origin requests carrying the session cookie. */
export const fetchSyncApi: SyncApi = createSyncApi((url, init) => fetch(url, init));
