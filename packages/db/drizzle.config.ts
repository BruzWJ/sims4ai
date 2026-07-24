import { defineConfig } from 'drizzle-kit'

// drizzle-kit does not read `.env`; without this `bun run db:migrate` fails with "url: undefined".
// The loader is shared with next.config and vitest.config — it used to be a private copy here, and
// the copy that did NOT exist was next.config's, which is how `bun run dev` came to crash on a
// clean shell while migrations worked fine.
import { loadRootEnv } from '../../load-env.mjs'

loadRootEnv()

const url = process.env.DATABASE_URL
if (!url) {
  throw new Error(
    'DATABASE_URL is not set.\n' +
    '  Local:  cp .env.example .env  (it is prefilled), then `bun run db:up`\n' +
    '  Hosted: put your provider connection string in .env',
  )
}

export default defineConfig({
  // `./soul-schema.ts` used to be listed here and has never existed — a dangling reference left
  // by a design that was dropped. drizzle-kit ignores a missing entry silently, so it cost
  // nothing, but it also meant the list could not be trusted to say what is managed.
  schema: ['./schema.ts', './auth-schema.ts'],
  out: './drizzle',
  dialect: 'postgresql',
  // There is no `schemaFilter`: every table lives in `public`, so there is nothing to filter to.
  // It used to list `sim`, `research` and `auth`, and had to be kept in step with the `schema`
  // list above by hand — a file listed but not filtered emitted nothing while `generate` reported
  // success.
  dbCredentials: { url },
})
