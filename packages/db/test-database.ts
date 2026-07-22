const DEFAULT_DATABASES = new Set(['postgres', 'template0', 'template1'])
const PRODUCTION_DATABASES = new Set(['sims4ai', 'production', 'prod'])

function required(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === '') {
    throw new Error(`${name} is required; tests never infer or fall back to another database`)
  }
  return value.trim()
}

function databaseTarget(raw: string, name: string) {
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
  return {
    database,
    username: decodeURIComponent(url.username),
  }
}

/** Validate both URLs before any test process or reset command can touch PostgreSQL. */
export function safeTestDatabase(
  productionValue: string | undefined,
  testValue: string | undefined,
) {
  const productionUrl = required(productionValue, 'DATABASE_URL')
  const testUrl = required(testValue, 'SIMS4AI_TEST_DATABASE_URL')
  const production = databaseTarget(productionUrl, 'DATABASE_URL')
  const test = databaseTarget(testUrl, 'SIMS4AI_TEST_DATABASE_URL')
  const testName = test.database.toLowerCase()

  if (testName === production.database.toLowerCase()) {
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
  return { testUrl, test }
}
