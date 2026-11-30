import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  PRODUCTION_ENDPOINT_ID,
  checkMigrationTarget,
  effectiveDatabaseHost,
  endpointIdFromDatabaseUrl,
} from '@/lib/db/migration-guard';
import { getDb, isDatabaseConfigured } from '@/lib/db/client';

// WCP bm-8: db:migrate refuses the production Neon endpoint; the DB client is lazy

const DEV = 'ep-soft-fog-bc6lxru0';
// Fake credentials: the guard must never echo them
const url = (host: string) => `postgresql://someone:not-a-real-password@${host}/neondb?sslmode=require&channel_binding=require`;

describe('endpointIdFromDatabaseUrl', () => {
  test('reads the endpoint id from direct and pooled hosts', () => {
    expect(endpointIdFromDatabaseUrl(url(`${DEV}.c-2.us-east-1.aws.neon.tech`))).toBe(DEV);
    expect(endpointIdFromDatabaseUrl(url(`${DEV}-pooler.c-2.us-east-1.aws.neon.tech`))).toBe(DEV);
    expect(endpointIdFromDatabaseUrl(url(`${PRODUCTION_ENDPOINT_ID}-pooler.c-2.us-east-1.aws.neon.tech`))).toBe(
      PRODUCTION_ENDPOINT_ID
    );
    expect(endpointIdFromDatabaseUrl(url('EP-MUDDY-CAKE-BC262DDO.c-2.us-east-1.aws.neon.tech'))).toBe(PRODUCTION_ENDPOINT_ID);
  });

  test('refuses a URL whose host the driver would replace (Codex BM-8 review)', () => {
    // pg-connection-string lets ?host= override the URL host: the guard must not approve the dev
    // host while the driver connects to production
    const prodHost = `${PRODUCTION_ENDPOINT_ID}.c-2.us-east-1.aws.neon.tech`;
    for (const param of [`host=${prodHost}`, `HOST=${prodHost}`, `hostaddr=10.0.0.1`]) {
      const sneaky = `${url(`${DEV}.c-2.us-east-1.aws.neon.tech`)}&${param}`;
      expect(effectiveDatabaseHost(sneaky)).toBeNull();
      expect(endpointIdFromDatabaseUrl(sneaky)).toBeNull();
      expect(checkMigrationTarget({ DATABASE_URL: sneaky }).ok).toBe(false);
    }
    expect(effectiveDatabaseHost(url(`${DEV}.neon.tech,${prodHost}`))).toBeNull();
    expect(effectiveDatabaseHost('mysql://a:b@ep-soft-fog-bc6lxru0.neon.tech/db')).toBeNull();
    expect(effectiveDatabaseHost(url(`${DEV}.c-2.us-east-1.aws.neon.tech`))).toBe(`${DEV}.c-2.us-east-1.aws.neon.tech`);
  });

  test('returns null for other hosts and unparsable values', () => {
    expect(endpointIdFromDatabaseUrl(url('localhost:5432'))).toBeNull();
    expect(endpointIdFromDatabaseUrl(url('db.example.com'))).toBeNull();
    expect(endpointIdFromDatabaseUrl('not a url')).toBeNull();
    expect(endpointIdFromDatabaseUrl('')).toBeNull();
  });
});

describe('checkMigrationTarget', () => {
  test('allows the dev endpoint and names only the endpoint id', () => {
    const result = checkMigrationTarget({ DATABASE_URL: url(`${DEV}-pooler.c-2.us-east-1.aws.neon.tech`) });
    expect(result).toMatchObject({ ok: true, endpointId: DEV, production: false });
    expect(result.message).toBe(`Target endpoint: ${DEV}`);
  });

  test('refuses production without ALLOW_PROD_MIGRATION=1', () => {
    const DATABASE_URL = url(`${PRODUCTION_ENDPOINT_ID}.c-2.us-east-1.aws.neon.tech`);
    for (const ALLOW_PROD_MIGRATION of [undefined, '', '0', 'true', 'yes']) {
      const result = checkMigrationTarget({ DATABASE_URL, ALLOW_PROD_MIGRATION });
      expect(result.ok).toBe(false);
      expect(result.endpointId).toBe(PRODUCTION_ENDPOINT_ID);
      expect(result.message).toContain('Refusing');
    }
    expect(checkMigrationTarget({ DATABASE_URL, ALLOW_PROD_MIGRATION: '1' })).toMatchObject({ ok: true, production: true });
  });

  test('refuses a missing URL or a host without an endpoint id', () => {
    expect(checkMigrationTarget({}).ok).toBe(false);
    expect(checkMigrationTarget({ DATABASE_URL: '  ' }).ok).toBe(false);
    expect(checkMigrationTarget({ DATABASE_URL: url('localhost:5432') }).ok).toBe(false);
  });

  test('never prints the URL or its credentials', () => {
    for (const host of [`${DEV}.c-2.us-east-1.aws.neon.tech`, `${PRODUCTION_ENDPOINT_ID}.c-2.us-east-1.aws.neon.tech`, 'localhost']) {
      const { message } = checkMigrationTarget({ DATABASE_URL: url(host) });
      expect(message).not.toContain('not-a-real-password');
      expect(message).not.toContain('someone');
      expect(message).not.toContain('postgresql://');
    }
  });
});

describe('migration scripts and files', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };

  test('db:migrate runs the guarded script without loading any .env file itself', () => {
    expect(pkg.scripts['db:generate']).toBe('drizzle-kit generate');
    expect(pkg.scripts['db:migrate']).toBe('bun --no-env-file scripts/db-migrate.ts');
    const script = readFileSync('scripts/db-migrate.ts', 'utf8');
    const guard = script.indexOf('checkMigrationTarget(process.env)');
    expect(guard).toBeGreaterThan(-1);
    expect(script.indexOf('process.exit(1)')).toBeGreaterThan(guard);
    expect(script.indexOf('await migrate(')).toBeGreaterThan(script.indexOf('process.exit(1)'));
  });

  test('drizzle.config.ts has no credentials, so drizzle-kit cannot migrate around the guard', () => {
    const config = readFileSync('drizzle.config.ts', 'utf8');
    expect(config).not.toContain('dbCredentials');
    expect(config).not.toContain('DATABASE_URL');
  });

  test('the first migration creates both owner-keyed tables', () => {
    const sql = readFileSync('drizzle/0000_sync_tables.sql', 'utf8');
    for (const table of ['tournaments', 'player_lists']) {
      expect(sql).toContain(`CREATE TABLE "${table}"`);
      expect(sql).toContain(`CONSTRAINT "${table}_pkey" PRIMARY KEY("id","owner_id")`);
      expect(sql).toContain(`CREATE INDEX "${table}_owner_id_idx" ON "${table}" USING btree ("owner_id")`);
    }
    expect(sql).not.toContain('shares');
  });
});

describe('database client', () => {
  test('is not configured without DATABASE_URL and returns no client', () => {
    expect(isDatabaseConfigured({})).toBe(false);
    expect(isDatabaseConfigured({ DATABASE_URL: ' ' })).toBe(false);
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      expect(getDb()).toBeNull();
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });
});
