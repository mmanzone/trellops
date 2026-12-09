// Copies db/schema.sql into api/_lib/schema.ts so the API can apply it without
// reading files at runtime (Vercel bundles imports, not loose files).
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sql = readFileSync(`${root}db/schema.sql`, 'utf8');
// The version lets the API skip the schema when the database already has it.
const version = createHash('sha256').update(sql).digest('hex').slice(0, 16);
const out = `// Generated from db/schema.sql by scripts/build-schema.mjs. Do not edit by hand.\nexport const SCHEMA_SQL = ${JSON.stringify(sql)};\nexport const SCHEMA_VERSION = ${JSON.stringify(version)};\n`;
writeFileSync(`${root}api/_lib/schema.ts`, out);
console.log('api/_lib/schema.ts updated');
