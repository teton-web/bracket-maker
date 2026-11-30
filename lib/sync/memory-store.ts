import type { Revision } from '@/lib/sync/engine';
import type { SyncStore, SyncWrite } from '@/lib/sync/store';
import type { SyncCollection, SyncRecord } from '@/lib/sync/types';

/**
 * In-memory SyncStore with the same owner scoping and version rules as the Postgres
 * store. Used by the unit tests so the handlers and the sync engine run without a database.
 */
export function createMemorySyncStore(now: () => Date = () => new Date()): SyncStore & {
  rows: Map<string, SyncRecord & { ownerId: string; collection: SyncCollection }>;
} {
  const rows = new Map<string, SyncRecord & { ownerId: string; collection: SyncCollection }>();
  const key = (collection: SyncCollection, ownerId: string, id: string) => `${collection}\u0000${ownerId}\u0000${id}`;
  const at = (row: SyncRecord, expected: Revision) =>
    row.version === expected.version && row.createdAt === expected.createdAt;
  const stamp = (editedAt?: Date) => {
    const at = now();
    return (editedAt && editedAt < at ? editedAt : at).toISOString();
  };
  const view = (row: SyncRecord): SyncRecord => ({
    id: row.id,
    name: row.name,
    data: structuredClone(row.data),
    version: row.version,
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
  });

  return {
    rows,
    async list(collection, ownerId) {
      return [...rows.values()]
        .filter((row) => row.collection === collection && row.ownerId === ownerId)
        .map(({ id, name, version, updatedAt, createdAt }) => ({ id, name, version, updatedAt, createdAt }));
    },
    async get(collection, ownerId, id) {
      const row = rows.get(key(collection, ownerId, id));
      return row ? view(row) : null;
    },
    async insert(collection, ownerId, write: SyncWrite) {
      const k = key(collection, ownerId, write.id);
      if (rows.has(k)) return null;
      const row = {
        id: write.id,
        name: write.name,
        data: structuredClone(write.data),
        version: 1,
        updatedAt: stamp(write.editedAt),
        createdAt: now().toISOString(),
        ownerId,
        collection,
      };
      rows.set(k, row);
      return view(row);
    },
    async update(collection, ownerId, write, expected) {
      const k = key(collection, ownerId, write.id);
      const existing = rows.get(k);
      if (!existing || !at(existing, expected)) return null;
      const row = {
        ...existing,
        name: write.name,
        data: structuredClone(write.data),
        version: existing.version + 1,
        updatedAt: stamp(write.editedAt),
      };
      rows.set(k, row);
      return view(row);
    },
    async remove(collection, ownerId, id, expected) {
      const k = key(collection, ownerId, id);
      const existing = rows.get(k);
      if (!existing) return false;
      if (expected && !at(existing, expected)) return false;
      rows.delete(k);
      return true;
    },
  };
}
