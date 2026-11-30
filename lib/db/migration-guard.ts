/**
 * Guard for `bun run db:migrate` (scripts/db-migrate.ts). It reads the Neon endpoint id
 * from DATABASE_URL's host and refuses the production endpoint unless
 * ALLOW_PROD_MIGRATION=1. Messages name the endpoint id only, never the URL.
 */

/** Production Neon endpoint (Vercel production env). */
export const PRODUCTION_ENDPOINT_ID = 'ep-muddy-cake-bc262ddo';

/**
 * `ep-soft-fog-bc6lxru0.c-2.us-east-1.aws.neon.tech` and the pooled
 * `ep-soft-fog-bc6lxru0-pooler.c-2...` both give `ep-soft-fog-bc6lxru0`.
 */
export function endpointIdFromDatabaseUrl(databaseUrl: string): string | null {
  let hostname: string;
  try {
    hostname = new URL(databaseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const label = hostname.split('.')[0] ?? '';
  const match = /^(ep-[a-z0-9]+(?:-[a-z0-9]+)*?)(?:-pooler)?$/.exec(label);
  return match ? match[1] : null;
}

export type MigrationTargetCheck =
  | { ok: true; endpointId: string; production: boolean; message: string }
  | { ok: false; endpointId: string | null; message: string };

export function checkMigrationTarget(env: Record<string, string | undefined>): MigrationTargetCheck {
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    return { ok: false, endpointId: null, message: 'DATABASE_URL is not set. Refusing to migrate.' };
  }
  const endpointId = endpointIdFromDatabaseUrl(url);
  if (!endpointId) {
    return {
      ok: false,
      endpointId: null,
      message: "Could not read a Neon endpoint id (ep-...) from DATABASE_URL's host. Refusing to migrate.",
    };
  }
  if (endpointId === PRODUCTION_ENDPOINT_ID) {
    if (env.ALLOW_PROD_MIGRATION === '1') {
      return {
        ok: true,
        endpointId,
        production: true,
        message: `Target endpoint: ${endpointId} (PRODUCTION, allowed by ALLOW_PROD_MIGRATION=1)`,
      };
    }
    return {
      ok: false,
      endpointId,
      message: `Target endpoint: ${endpointId} is PRODUCTION. Refusing to migrate. Set ALLOW_PROD_MIGRATION=1 to override.`,
    };
  }
  return { ok: true, endpointId, production: false, message: `Target endpoint: ${endpointId}` };
}
