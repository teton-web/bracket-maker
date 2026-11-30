import { getDb } from '@/lib/db/client';
import { createDrizzleSyncStore } from '@/lib/sync/drizzle-store';
import type { SyncDeps } from '@/lib/sync/handlers';
import { getSessionUserId } from '@/lib/sync/session';

/** The app's sync dependencies: the Neon Auth session and Postgres (null without DATABASE_URL). */
export const serverSyncDeps: SyncDeps = {
  getUserId: getSessionUserId,
  getStore() {
    const db = getDb();
    return db ? createDrizzleSyncStore(db) : null;
  },
};
