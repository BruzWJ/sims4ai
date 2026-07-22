import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const target = resolve(appRoot, 'server-assets', 'Sims4AI.ts4script')
const configured = process.env.SIMS4AI_MOD_ARTIFACT?.trim() ?? ''

if (configured !== '') {
  const source = resolve(repoRoot, configured)
  if (!existsSync(source)) {
    throw new Error(`SIMS4AI_MOD_ARTIFACT does not exist: ${source}`)
  }
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
  console.log(`Packaged mod asset from ${source}`)
}

if (!existsSync(target)) {
  throw new Error(
    `Missing required production asset ${target}. Run \`bun run mod:build\` or set `
      + 'SIMS4AI_MOD_ARTIFACT to a built Sims4AI.ts4script.',
  )
}
const header = readFileSync(target).subarray(0, 2).toString('ascii')
if (statSync(target).size < 1_024 || header !== 'PK') {
  throw new Error(`Packaged mod asset is not a valid nonempty ts4script zip: ${target}`)
}
console.log(`Packaged mod asset ready: ${target}`)
