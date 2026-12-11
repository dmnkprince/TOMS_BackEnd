import 'dotenv/config';
import { turso } from '../src/config/db.js';

async function run() {
  const res = await turso.execute(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='incidents'"
  );
  const sql = res.rows[0].sql;

  if (sql.includes("'cited'") && sql.includes("'paid'")) {
    console.log('incidents CHECK constraint already allows cited and paid.');
    return;
  }

  const fixedSql = sql
    .replace(
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?incidents["'`]?/i,
      'CREATE TABLE "incidents_status_fix"'
    )
    .replace(/'dismissed'\s*\)/i, "'dismissed', 'cited', 'paid')");

  const idxRes = await turso.execute(
    "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='incidents' AND sql IS NOT NULL"
  );

  const stmts = [
    'DROP TABLE IF EXISTS "incidents_status_fix"',
    fixedSql,
    'INSERT INTO "incidents_status_fix" SELECT * FROM "incidents"',
    'DROP TABLE "incidents"',
    'ALTER TABLE "incidents_status_fix" RENAME TO "incidents"',
    ...idxRes.rows.map((r) => r.sql),
  ];

  await turso.batch(stmts, 'write');
  console.log('Updated incidents CHECK constraint successfully.');
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Failed:', err);
    process.exit(1);
  });
