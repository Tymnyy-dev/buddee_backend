import pg from 'pg';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required');
}

/** Process-wide PostgreSQL connection pool. */
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5000,
});
pool.on('error', (error) =>
  console.error('Idle database connection failed:', error.message),
);
await pool.query('SELECT 1 FROM orders LIMIT 0');
await pool.query('SELECT 1 FROM driver_shifts LIMIT 0');
await pool.query('SELECT 1 FROM driver_shift_events LIMIT 0');
