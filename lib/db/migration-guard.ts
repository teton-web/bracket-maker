/**
 * Guard for `bun run db:migrate` (scripts/db-migrate.ts). It reads the Neon endpoint id
 * from DATABASE_URL's host and refuses the production endpoint unless
 * ALLOW_PROD_MIGRATION=1. Messages name the endpoint id only, never the URL.
 */

/** Production Neon endpoint (Vercel production env). */
export const PRODUCTION_ENDPOINT_ID = 'ep-muddy-cake-bc262ddo';

/**
 * The host the Postgres driver will connect to. Neon's driver (pg-connection-string)
 * re-parses the URL as http:// and lets a `host` query parameter replace the URL's host,
 * so read it the same way. Null when the URL can't be parsed, names several hosts, or
 * overrides the host with `host` / `hostaddr` (refused: the guard must see the real target).
 */
export function effectiveDatabaseHost(databaseUrl: string): string | null {
  let url: URL;
  try {
    const { protocol } = new URL(databaseUrl);
    if (protocol !== 'postgres:' && protocol !== 'postgresql:') return null;
    url = new URL(`http:${databaseUrl.slice(protocol.length)}`);
  } catch {
    return null;
  }
  for (const name of url.searchParams.keys()) {
    const key = name.toLowerCase();
    if (key === 'host' || key === 'hostaddr') return null;
  }
  const hostname = url.hostname.toLowerCase();
  if (!hostname || hostname.includes(',')) return null;
  return hostname;
}

/**
 * `ep-soft-fog-bc6lxru0.c-2.us-east-1.aws.neon.tech` and the pooled
 * `ep-soft-fog-bc6lxru0-pooler.c-2...` both give `ep-soft-fog-bc6lxru0`.
 */
export function endpointIdFromDatabaseUrl(databaseUrl: string): string | null {
  const hostname = effectiveDatabaseHost(databaseUrl);
  if (!hostname) return null;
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
      message:
        "Could not read a Neon endpoint id (ep-...) from DATABASE_URL's host, or the URL overrides its host. Refusing to migrate.",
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
