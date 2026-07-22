import { readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const asset = resolve(appRoot, 'server-assets', 'Sims4AI.ts4script')
const manifests = {
  keys: resolve(appRoot, '.next/server/app/api/control/keys/route.js.nft.json'),
  mod: resolve(appRoot, '.next/server/app/api/control/mod/route.js.nft.json'),
}

function filesIn(manifest: string): string[] {
  const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { files?: unknown }
  if (!Array.isArray(parsed.files)) throw new Error(`Invalid Next trace manifest: ${manifest}`)
  return parsed.files.map((file) => resolve(dirname(manifest), String(file)))
}

function forbidden(file: string, ownRoute: string): boolean {
  const normalized = file.split(sep).join('/')
  if (/(?:^|\/)(?:AGENTS|README)\.md$/i.test(normalized)) return true
  if (normalized.endsWith('/scripts/smoke.mts') || normalized.endsWith('.tsbuildinfo')) return true
  if (normalized.includes('/sims4_ai_mod/ai_sim_mod/')) return true
  const repositorySource =
    /\/(?:apps\/control-plane|packages)\/.*\.(?:ts|tsx|mts)$/.test(normalized)
  return repositorySource && !normalized.endsWith(ownRoute)
}

const keyFiles = filesIn(manifests.keys)
if (!keyFiles.includes(asset)) {
  throw new Error('Key-route production trace is missing server-assets/Sims4AI.ts4script')
}
const modFiles = filesIn(manifests.mod)
if (modFiles.includes(asset)) {
  throw new Error('Uninstall-route production trace unexpectedly includes the packaged mod asset')
}

for (const [name, manifest] of Object.entries(manifests)) {
  const files = filesIn(manifest)
  const ownRoute = name === 'keys'
    ? '/app/api/control/keys/route.ts'
    : '/app/api/control/mod/route.ts'
  const rejected = files.filter((file) => forbidden(file, ownRoute))
  if (rejected.length > 0) {
    throw new Error(`${name} route trace contains unrelated files:\n${rejected.join('\n')}`)
  }
  console.log(`${name} route trace verified (${files.length} files)`)
}
