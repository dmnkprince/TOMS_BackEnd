import 'dotenv/config';
import { turso } from '../src/config/db.js';

async function fixProfilesOldForeignKeys() {
  const tablesRes = await turso.execute(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%profiles_old%'"
  );

  if (tablesRes.rows.length === 0) {
    console.log('No tables found referencing profiles_old.');
    return;
  }

  console.log(
    'Tables referencing profiles_old:',
    tablesRes.rows.map((r) => r.name).join(', ')
  );

  const statements = [
    'CREATE TABLE IF NOT EXISTS profiles_old (id TEXT PRIMARY KEY)',
  ];

  for (const row of tablesRes.rows) {
    const tableName = row.name;
    const tempName = `${tableName}_fk_fix`;
    const fixedSql = row.sql
      .replace(
        new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?["'\`]?${tableName}["'\`]?`, 'i'),
        `CREATE TABLE "${tempName}"`
      )
      .replace(/["'`]?profiles_old["'`]?/gi, 'profiles');

    const idxRes = await turso.execute({
      sql: "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
      args: [tableName],
    });

    console.log(`Queuing rebuild for "${tableName}"...`);
    statements.push(`DROP TABLE IF EXISTS "${tempName}"`);
    statements.push(fixedSql);
    statements.push(`INSERT INTO "${tempName}" SELECT * FROM "${tableName}"`);
    statements.push(`DROP TABLE "${tableName}"`);
    statements.push(`ALTER TABLE "${tempName}" RENAME TO "${tableName}"`);

    for (const idx of idxRes.rows) {
      statements.push(idx.sql);
    }
  }

  statements.push('DROP TABLE IF EXISTS profiles_old');
  statements.push('PRAGMA foreign_keys = ON');

  await turso.batch(statements, 'write');
  console.log('All tables rebuilt and profiles_old references fixed.');
}

fixProfilesOldForeignKeys()
  .then(() => {
    console.log('Done.');
    process.exit(0);
  })
  .catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
