import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const target = resolve(appRoot, 'server-assets', 'Sims4AI.ts4script')
const configuredArtifact = process.env.SIMS4AI_MOD_ARTIFACT?.trim()

if (!configuredArtifact) {
  throw new Error('SIMS4AI_MOD_ARTIFACT must identify the mod artifact for this production build.')
}

const source = resolve(repoRoot, configuredArtifact)
  if (!existsSync(source)) {
    throw new Error(`Missing configured production asset ${source}.`)
}
const header = readFileSync(source).subarray(0, 2).toString('ascii')
if (statSync(source).size < 1_024 || header !== 'PK') {
  throw new Error(`Configured mod artifact is not a valid nonempty ts4script zip: ${source}`)
}
mkdirSync(dirname(target), { recursive: true })
copyFileSync(source, target)
console.log(`Packaged mod asset ready: ${source} -> ${target}`)
