export interface DatabaseIdentity {
  hostname: string
  port: string
  database: string
  username: string
  key: string
}

export interface SafeTestDatabase {
  productionUrl: string
  testUrl: string
  production: DatabaseIdentity
  test: DatabaseIdentity
}

const DEFAULT_DATABASES = new Set(['postgres', 'template0', 'template1'])
const PRODUCTION_DATABASES = new Set(['sims4ai', 'production', 'prod'])

function required(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === '') {
    throw new Error(`${name} is required; tests never infer or fall back to another database`)
  }
  return value.trim()
}

export function databaseIdentity(raw: string, name: string): DatabaseIdentity {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${name} is not a valid PostgreSQL URL`)
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${name} must use the postgres or postgresql protocol`)
  }
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, '')).trim()
  if (url.hostname === '' || database === '') {
    throw new Error(`${name} must name both a PostgreSQL host and database`)
  }
  const hostname = url.hostname.toLowerCase()
  const port = url.port || '5432'
  return {
    hostname,
    port,
    database,
    username: decodeURIComponent(url.username),
    // Credentials and query options do not change which physical database a URL targets.
    key: `${hostname}:${port}/${database}`,
  }
}

/** Validate both URLs before any test process or reset command can touch PostgreSQL. */
export function safeTestDatabase(
  productionValue: string | undefined,
  testValue: string | undefined,
): SafeTestDatabase {
  const productionUrl = required(productionValue, 'DATABASE_URL')
  const testUrl = required(testValue, 'SIMS4AI_TEST_DATABASE_URL')
  const production = databaseIdentity(productionUrl, 'DATABASE_URL')
  const test = databaseIdentity(testUrl, 'SIMS4AI_TEST_DATABASE_URL')
  const testName = test.database.toLowerCase()

  if (test.key === production.key) {
    throw new Error(
      'SIMS4AI_TEST_DATABASE_URL points at the same database as DATABASE_URL; refusing destructive tests',
    )
  }
  if (DEFAULT_DATABASES.has(testName)) {
    throw new Error(
      `SIMS4AI_TEST_DATABASE_URL targets PostgreSQL maintenance database ${test.database}; refusing`,
    )
  }
  if (PRODUCTION_DATABASES.has(testName)) {
    throw new Error(
      `SIMS4AI_TEST_DATABASE_URL targets production-named database ${test.database}; refusing`,
    )
  }
  if (!testName.includes('test')) {
    throw new Error(
      `SIMS4AI_TEST_DATABASE_URL database ${test.database} is not explicitly test-named; refusing`,
    )
  }
  if (test.username === '') {
    throw new Error('SIMS4AI_TEST_DATABASE_URL must include the database owner username')
  }
  return { productionUrl, testUrl, production, test }
}
