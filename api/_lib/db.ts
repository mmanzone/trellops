/**
 * Postgres access (Neon serverless driver over HTTP). DATABASE_URL is injected
 * by the Neon integration from the Vercel Marketplace. Until it is set, every
 * function here is a no-op, so sign-in keeps working without a database.
 */
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';
import type { TrelloMember } from './trello.js';

type Sql = NeonQueryFunction<false, false>;

let client: Sql | null | undefined;
let schemaReady: Promise<void> | null = null;

/**
 * The Neon integration names its variables with the prefix chosen when the
 * database is connected (for example TRELLOPS_DATABASE_URL), so accept both.
 */
export const DATABASE_URL_KEYS = ['DATABASE_URL', 'TRELLOPS_DATABASE_URL', 'POSTGRES_URL', 'TRELLOPS_POSTGRES_URL'];

export function databaseUrl(env: Record<string, string | undefined> = process.env): string | null {
  for (const key of DATABASE_URL_KEYS) {
    if (env[key]) return env[key] as string;
  }
  return null;
}

/** A query that takes longer than this is abandoned, so a route answers before Vercel's time limit. */
export const QUERY_TIMEOUT_MS = 8_000;
/** Applying the whole schema (rare: once per schema change) gets longer. */
export const SCHEMA_TIMEOUT_MS = 20_000;

const withTimeout = (opts: any, ms: number) => ({
  ...opts,
  fetchOptions: { ...opts?.fetchOptions, signal: opts?.fetchOptions?.signal ?? AbortSignal.timeout(ms) },
});

/** The Neon client, with a timeout on every `sql.query(...)` call. */
function withQueryTimeout(raw: Sql): Sql {
  const wrapped: any = (...args: any[]) => (raw as any)(...args);
  Object.assign(wrapped, raw);
  wrapped.query = (text: string, params?: unknown[], opts?: any) => raw.query(text, params as any, withTimeout(opts, QUERY_TIMEOUT_MS));
  wrapped.transaction = (queries: any, opts?: any) => raw.transaction(queries, withTimeout(opts, SCHEMA_TIMEOUT_MS));
  return wrapped as Sql;
}

export function getDb(): Sql | null {
  if (client !== undefined) return client;
  const url = databaseUrl();
  client = url ? withQueryTimeout(neon(url)) : null;
  return client;
}

/** Test hook: swap the database client. */
export function __setDbForTests(sql: Sql | null) {
  client = sql;
  schemaReady = null;
}

export const splitStatements = (sqlText: string): string[] =>
  sqlText
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

export const SCHEMA_VERSION_KEY = 'schema_version';

/**
 * Makes sure the database has db/schema.sql, once per function instance.
 *
 * This runs on every cold start, so it must be cheap: one query reads the
 * schema version stored in app_settings, and only when it differs (the first
 * request after a schema change, or a new database) is the schema applied.
 * The statements then go in one round trip (a transaction) rather than one
 * request each. `npm run db:migrate` applies it by hand and stores the version.
 */
export function ensureSchema(sql: Sql): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      // Fails on a new database, where app_settings does not exist yet.
      const rows = (await sql.query(`SELECT value FROM app_settings WHERE key = $1`, [SCHEMA_VERSION_KEY]).catch(() => null)) as any[] | null;
      if (rows?.[0]?.value === SCHEMA_VERSION) return;
      await applySchema(sql);
    })().catch((e) => {
      schemaReady = null; // retry on the next request
      throw e;
    });
  }
  return schemaReady;
}

/** Applies every statement of db/schema.sql (all idempotent) and records the version. */
export async function applySchema(sql: Sql): Promise<void> {
  const statements = splitStatements(SCHEMA_SQL);
  if (typeof (sql as any).transaction === 'function') {
    await sql.transaction((txn) => statements.map((s) => txn.query(s)));
  } else {
    for (const statement of statements) await sql.query(statement);
  }
  await sql.query(
    `INSERT INTO app_settings (key, value) VALUES ($1, to_jsonb($2::text))
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SCHEMA_VERSION_KEY, SCHEMA_VERSION],
  );
}

export interface LoginResult {
  recorded: boolean;
  newUser: boolean;
}

/**
 * Records a sign-in. `isNewSession` is false when the browser already held a
 * valid session cookie for this member (a page reload), which only bumps
 * last_seen_at so login_count reflects real sign-ins.
 */
export async function recordLogin(member: TrelloMember, isNewSession: boolean): Promise<LoginResult> {
  const sql = getDb();
  if (!sql) return { recorded: false, newUser: false };
  await ensureSchema(sql);

  const hasEmail = member.email !== null;
  const rows = (await sql.query(
    `INSERT INTO users (trello_member_id, username, full_name, email, has_email_scope, login_count)
     VALUES ($1, $2, $3, $4, $5, 1)
     ON CONFLICT (trello_member_id) DO UPDATE SET
       username        = EXCLUDED.username,
       full_name       = EXCLUDED.full_name,
       email           = COALESCE(EXCLUDED.email, users.email),
       has_email_scope = users.has_email_scope OR EXCLUDED.has_email_scope,
       last_seen_at    = NOW(),
       last_login_at   = CASE WHEN $6 THEN NOW() ELSE users.last_login_at END,
       login_count     = users.login_count + CASE WHEN $6 THEN 1 ELSE 0 END
     RETURNING (xmax = 0) AS inserted`,
    [member.id, member.username, member.fullName, member.email, hasEmail, isNewSession],
  )) as Array<{ inserted: boolean }>;
  const newUser = rows[0]?.inserted === true;

  if (isNewSession || newUser) {
    await sql.query(`INSERT INTO events (type, trello_member_id, payload) VALUES ($1, $2, $3::jsonb)`, [
      newUser ? 'signup' : 'login',
      member.id,
      JSON.stringify({ emailScope: hasEmail }),
    ]);
  }
  return { recorded: true, newUser };
}
