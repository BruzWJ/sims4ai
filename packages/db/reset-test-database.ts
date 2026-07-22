import postgres from 'postgres'

import { loadRootEnv } from '../../load-env.mjs'
import { safeTestDatabase } from './test-database'

loadRootEnv()

const target = safeTestDatabase(
  process.env.DATABASE_URL,
  process.env.SIMS4AI_TEST_DATABASE_URL,
)
const root = new URL('../..', import.meta.url).pathname

function quotedIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

async function run(command: string[]): Promise<void> {
  const child = Bun.spawn(command, {
    cwd: root,
    env: {
      ...process.env,
      DATABASE_URL: target.testUrl,
      SIMS4AI_TEST_DATABASE_URL: target.testUrl,
    },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  const code = await child.exited
  if (code !== 0) throw new Error(`${command.join(' ')} exited with status ${code}`)
}

const maintenanceUrl = new URL(target.testUrl)
maintenanceUrl.pathname = '/postgres'
maintenanceUrl.searchParams.delete('schema')
const admin = postgres(maintenanceUrl.toString(), { max: 1 })

try {
  await admin`
    SELECT pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = ${target.test.database} AND pid <> pg_backend_pid()`
  await admin.unsafe(`DROP DATABASE IF EXISTS ${quotedIdentifier(target.test.database)}`)
  await admin.unsafe(
    `CREATE DATABASE ${quotedIdentifier(target.test.database)} OWNER ${quotedIdentifier(target.test.username)}`,
  )
} finally {
  await admin.end()
}

await run(['bun', 'run', 'db:migrate'])
await run(['bun', 'run', '--cwd', 'packages/db', 'provision:arena', '--test'])
console.log(`Reset test database ${target.test.database}`)
