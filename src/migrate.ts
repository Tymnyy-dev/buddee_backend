import {readFile} from 'node:fs/promises';
import pg from 'pg';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required');
}

const client = new pg.Client({connectionString: process.env.DATABASE_URL});
await client.connect();
try {
  await client.query(
    await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8'),
  );
  await client.query(
    await readFile(
      new URL('../src/pricing/recommendation-schema.sql', import.meta.url),
      'utf8',
    ),
  );
} finally {
  await client.end();
}
