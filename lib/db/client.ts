import { neon } from '@neondatabase/serverless';
import { drizzle, type NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from '@/lib/db/schema';

export type Database = NeonHttpDatabase<typeof schema>;

let cached: { url: string; db: Database } | undefined;

export function isDatabaseConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.DATABASE_URL?.trim());
}

/**
 * The Drizzle client over Neon's HTTP driver, created on first use.
 * Importing this module reads no env and opens no connection, so `next build` and the
 * tests run without DATABASE_URL. Returns null when DATABASE_URL is unset: callers
 * treat that as "sync unavailable" (503 from the sync API, 404 for share pages).
 */
export function getDb(): Database | null {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) return null;
  if (!cached || cached.url !== url) {
    cached = { url, db: drizzle({ client: neon(url), schema }) };
  }
  return cached.db;
}
