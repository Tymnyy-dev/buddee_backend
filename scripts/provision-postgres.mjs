import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'
import pg from 'pg'

const { Client, escapeIdentifier: ident, escapeLiteral: literal } = pg

async function credentials(path, defaultUser) {
  const { DB_USER = defaultUser, DB_PASSWORD } = parseEnv(await readFile(path, 'utf8'))
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(DB_USER) ||
      !/^[A-Za-z0-9_-]{24,}$/.test(DB_PASSWORD ?? '')) {
    throw new Error(`Set DB_USER and a URL-safe DB_PASSWORD of at least 24 characters in ${path}`)
  }
  return { name: DB_USER, password: DB_PASSWORD }
}

function connection(url, database) {
  const address = new URL(url)
  address.pathname = '/' + database
  return new Client({ connectionString: address.href, connectionTimeoutMillis: 5000 })
}

async function ensureRole(client, role) {
  const { rows: [existing] } = await client.query(`
    SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
      EXISTS (SELECT 1 FROM pg_auth_members WHERE member = pg_roles.oid) AS has_memberships
    FROM pg_roles WHERE rolname = $1
  `, [role.name])
  if (existing && Object.values(existing).some(Boolean)) {
    throw new Error(`Refusing to use a privileged or inherited role: ${role.name}`)
  }
  const operation = existing ? 'ALTER' : 'CREATE'
  await client.query(`${operation} ROLE ${ident(role.name)} LOGIN PASSWORD ${literal(role.password)}`)
}

async function provision(adminUrl, backend, simulator) {
  const admin = connection(adminUrl, 'postgres')
  await admin.connect()
  try {
    const { rows: [identity] } = await admin.query(
      'SELECT current_user AS name, rolsuper FROM pg_roles WHERE rolname = current_user'
    )
    if (!identity.rolsuper || [backend.name, simulator.name].includes(identity.name)) {
      throw new Error('Use a separate PostgreSQL administrator account for provisioning')
    }
    await admin.query('SELECT pg_advisory_lock(40932, 3)')
    const { rows } = await admin.query(`
      SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database
      WHERE datname IN ('buddee', 'buddee_sim')
    `)
    const owner = new Map(rows.map(row => [row.datname, row.owner]))
    if (owner.has('buddee') && owner.get('buddee') !== backend.name) {
      throw new Error('Existing buddee database has a different owner. Inspect and back it up before switching.')
    }
    await admin.query('BEGIN')
    try {
      await ensureRole(admin, backend)
      await ensureRole(admin, simulator)
      await admin.query('COMMIT')
    } catch (error) {
      await admin.query('ROLLBACK')
      throw error
    }

    for (const [database, role] of [['buddee', backend], ['buddee_sim', simulator]]) {
      if (!owner.has(database)) {
        await admin.query(`CREATE DATABASE ${ident(database)} OWNER ${ident(role.name)}`)
      }
    }
    const simOwner = owner.get('buddee_sim') ?? simulator.name
    await admin.query(`
      BEGIN;
      REVOKE CONNECT ON DATABASE buddee, buddee_sim FROM PUBLIC;
      REVOKE ALL ON DATABASE buddee FROM ${ident(simulator.name)};
      GRANT CONNECT, CREATE, TEMPORARY ON DATABASE buddee_sim TO ${ident(simulator.name)};
      GRANT CONNECT, TEMPORARY ON DATABASE buddee_sim TO ${ident(backend.name)};
      COMMIT;
    `)

    const history = connection(adminUrl, 'buddee_sim')
    await history.connect()
    try {
      await history.query('BEGIN')
      await history.query(`
        ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(simulator.name)}
          GRANT SELECT ON TABLES TO ${ident(backend.name)};
        ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(simulator.name)}
          GRANT USAGE ON SCHEMAS TO ${ident(backend.name)};
      `)
      const { rows: [schema] } = await history.query(`
        SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'buddee'
      `)
      if (schema) {
        await history.query(`
          GRANT USAGE, CREATE ON SCHEMA buddee TO ${ident(simulator.name)};
          GRANT USAGE ON SCHEMA buddee TO ${ident(backend.name)};
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA buddee TO ${ident(simulator.name)};
          GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA buddee TO ${ident(simulator.name)};
          GRANT SELECT ON ALL TABLES IN SCHEMA buddee TO ${ident(backend.name)};
        `)
        for (const role of new Set([simOwner, schema.owner])) {
          await history.query(`
            ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(role)} IN SCHEMA buddee
              GRANT SELECT ON TABLES TO ${ident(backend.name)};
            ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(role)} IN SCHEMA buddee
              GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${ident(simulator.name)};
            ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(role)} IN SCHEMA buddee
              GRANT USAGE, SELECT ON SEQUENCES TO ${ident(simulator.name)};
          `)
        }
      }
      await history.query('COMMIT')
    } finally {
      await history.end()
    }
  } finally {
    await admin.end()
  }
}

try {
  const adminUrl = process.env.BUDDEE_ADMIN_DATABASE_URL
  if (!adminUrl) throw new Error('Set BUDDEE_ADMIN_DATABASE_URL for the shared PostgreSQL administrator')
  const backend = await credentials(new URL('../.env', import.meta.url), 'buddee_backend')
  const simulator = await credentials(process.argv[2] ?? new URL('../../buddee_sim/.env', import.meta.url), 'buddee_sim')
  if (backend.name === simulator.name || backend.password === simulator.password) {
    throw new Error('The two applications must use different PostgreSQL users and passwords')
  }
  await provision(adminUrl, backend, simulator)
  console.log('Configured buddee and buddee_sim in the shared PostgreSQL.')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
