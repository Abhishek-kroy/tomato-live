import pg from 'pg';
import { config } from '../config.js';
import { moduleLogger } from '../logger.js';

// Postgres returns numeric as string by default; totals and amounts are small enough for a JS number.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: config.DATABASE_POOL_MAX });

// An idle client losing its connection (e.g. the database restarted) emits here; without a listener it would crash the process.
pool.on('error', (err) => moduleLogger('db').error({ err: err.message }, 'idle postgres client error'));

export type Db = pg.Pool | pg.PoolClient;

/** Runs fn inside one transaction; rolls back on any error. */
export async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
