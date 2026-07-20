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
  // Every schema we own. `auth` MUST be here: it holds the accounts and the mod's API keys, and
  // omitting it would make the next `generate` see those tables as unmanaged.
  //
  // The key is `schemaFilter`, singular. It was `schemasFilter` — not an option drizzle-kit
  // knows, so it was silently ignored and the filter never applied at all. Nothing broke, because
  // every schema in this database happens to be ours; the guard was simply inert, which is the
  // worst state for a guard to be in.
  schemaFilter: ['sim', 'research', 'auth'],
  dbCredentials: { url },
})
