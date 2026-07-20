/**
 * `/settings` — the two credentials that make a deployment work, and there was no page for either.
 *
 *   1. The provider key the server calls OpenRouter with. Without it every Sim you Start fails on
 *      its first decision, and the failure surfaces as a provider error rather than as "you never
 *      set a key".
 *   2. The API key the in-game mod authenticates with. This is the one that scopes Sims to you.
 *
 * Both are per-USER, not global: `sim.user_setting` is keyed by the better-auth id, and a minted
 * key carries that same id as its Unkey `identity.externalId`. That join is what makes a Sim the
 * human configured here the same Sim the mod is allowed to drive.
 */
'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Label } from '../../../components/ui/label'
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '../../../components/ui/table'

interface Setting {
  key: string
  isSecret: boolean
  value: string | null
}

interface KeyRow {
  id: string
  name: string | null
  /** The leading characters. All a human gets — the rest was never stored in plaintext. */
  start: string | null
  createdAt: string
  enabled: boolean
}

/**
 * MUST match `providerCredential()`'s default in lib/auth.ts and `credentialKeyFor()` in
 * lib/decide.ts, exactly, including case. `sim.user_setting` is keyed by this string, so a
 * mismatch does not fail — it stores the credential under a name nothing reads. The UI reports
 * the key as saved and every Sim then fails its first decision for want of one.
 *
 * It is also the membership test for `SECRET_KEYS` in the settings route, so a mismatch ALSO
 * stores the key with `is_secret = false`, and the GET handler echoes non-secret values back to
 * the browser. One wrong constant both hides the credential from the server and exposes it to
 * the client.
 */
const PROVIDER_KEY = 'OPENROUTER_API_KEY'

export default function SettingsPage(): React.JSX.Element {
  const [settings, setSettings] = useState<Setting[]>([])
  const [providerKey, setProviderKey] = useState('')
  const [savingProvider, setSavingProvider] = useState(false)

  const [installing, setInstalling] = useState(false)
  // Held in component state only, never persisted: the plaintext is returned exactly once and the
  // row stores a hash. Writing it anywhere would be a second place for a credential to leak from.
  const [installedTo, setInstalledTo] = useState<string | null>(null)
  const [uninstalling, setUninstalling] = useState(false)
  const [modResult, setModResult] = useState<
    { installed: boolean; path?: string; reason?: string } | null
  >(null)
  const [keys, setKeys] = useState<KeyRow[]>([])
  const [revoking, setRevoking] = useState<string | null>(null)
  // Local mode: no accounts, so nothing here can be scoped to a user. The API says so with a 409
  // rather than a 401, because "not signed in" is nonsense on a deployment with no sign-in.

  const providerConfigured = settings.some((s) => s.key === PROVIDER_KEY)

  useEffect(() => {
    void fetch('/api/control/settings')
      .then(async (r) => {
        return r.ok ? r.json() : { settings: [] }
      })
      .then((d: { settings?: Setting[] }) => setSettings(d.settings ?? []))
      .catch(() => setSettings([]))
    void loadKeys()
  }, [])

  async function loadKeys(): Promise<void> {
    try {
      const r = await fetch('/api/control/keys')
      const d = (await r.json()) as { keys?: KeyRow[] }
      setKeys(d.keys ?? [])
    } catch {
      setKeys([])
    }
  }

  async function revoke(id: string): Promise<void> {
    setRevoking(id)
    try {
      const r = await fetch(`/api/control/keys?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (!r.ok) throw new Error(String(r.status))
      await loadKeys()
      toast.success('Key revoked', {
        description: 'Any mod still using it will fail its next request.',
      })
    } catch {
      toast.error('Could not revoke that key')
    } finally {
      setRevoking(null)
    }
  }

  async function saveProvider(): Promise<void> {
    setSavingProvider(true)
    try {
      const res = await fetch('/api/control/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: PROVIDER_KEY, value: providerKey.trim(), isSecret: true }),
      })
      if (!res.ok) throw new Error(String(res.status))
      setProviderKey('')
      setSettings((prev) =>
        prev.some((s) => s.key === PROVIDER_KEY)
          ? prev
          : [...prev, { key: PROVIDER_KEY, isSecret: true, value: null }],
      )
      toast.success('Provider key saved')
    } catch {
      toast.error('Could not save the provider key')
    } finally {
      setSavingProvider(false)
    }
  }

  async function install(): Promise<void> {
    setInstalling(true)
    setInstalledTo(null)
    setModResult(null)
    try {
      const res = await fetch('/api/control/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'mod' }),
      })
      // No `key` field, deliberately — the server writes the plaintext to the file the mod reads
      // and returns only where it put it. A secret that never reaches the browser cannot leak
      // from it, and there is nothing for anyone to copy or mis-paste.
      const data = (await res.json()) as {
        path?: string
        mod?: { installed: boolean; path?: string; reason?: string }
        error?: { message?: string; hint?: string }
      }
      if (!res.ok || data.path === undefined) {
        toast.error(data.error?.message ?? 'Could not install the key', {
          description: data.error?.hint,
        })
        return
      }
      setInstalledTo(data.path)
      setModResult(data.mod ?? null)
      toast.success(data.mod?.installed === true ? 'Mod and key installed' : 'Key installed')
      await loadKeys()
    } catch {
      toast.error('Could not reach the server')
    } finally {
      setInstalling(false)
    }
  }

  async function uninstall(): Promise<void> {
    setUninstalling(true)
    try {
      const res = await fetch('/api/control/mod', { method: 'DELETE' })
      const data = (await res.json()) as { removed?: string[]; error?: { message?: string } }
      if (!res.ok) {
        toast.error(data.error?.message ?? 'Could not remove the mod')
        return
      }
      // Not about the key or the account — just the files. The Sims and the key survive.
      setInstalledTo(null)
      setModResult(null)
      const n = data.removed?.length ?? 0
      toast.success(n === 0 ? 'Nothing to remove — the mod was not installed here' : `Removed ${n} file${n === 1 ? '' : 's'}`)
    } catch {
      toast.error('Could not reach the server')
    } finally {
      setUninstalling(false)
    }
  }

  return (
    <div className="flex flex-col gap-10">
      <div>
        <h1 className="font-heading text-lg font-medium">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Both credentials are scoped to your account.
        </p>
      </div>

      <section className="flex flex-col gap-6">
        <div>
          <h2 className="text-sm font-medium">Provider key</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            The OpenRouter key the server makes model calls with.{' '}
            {providerConfigured ? (
              <span className="text-foreground">A key is set.</span>
            ) : (
              <span className="text-destructive">
                No key set — every Sim you Start will fail on its first decision.
              </span>
            )}
          </p>
        </div>
        <Label htmlFor="provider" className="sr-only">
          OpenRouter API key
        </Label>
        <Input
          id="provider"
          type="password"
          value={providerKey}
          onChange={(e) => setProviderKey(e.target.value)}
          placeholder={providerConfigured ? 'Replace the stored key…' : 'sk-or-…'}
          autoComplete="off"
          className="font-mono text-xs"
        />
        <Button
          className="self-start"
          disabled={providerKey.trim() === '' || savingProvider}
          onClick={() => void saveProvider()}
        >
          {savingProvider ? 'Saving…' : 'Save provider key'}
        </Button>
        <p className="text-xs text-muted-foreground">
          Stored in <code>sim.user_setting</code>, scoped to your account, and never shown again.
        </p>
      </section>

      <section className="flex flex-col gap-6">
        <div>
          <h2 className="text-sm font-medium">Mod API key</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            The key the in-game mod authenticates with. It carries your account id, which is what
            scopes your Sims to you — a key from a different account registers your household under
            a different owner, and your Sim list will simply look empty.
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            One press does everything: it builds the mod if the source has changed, copies it into
            your Mods folder, issues the key, and writes it where the mod reads it. This machine
            gets exactly one key — pressing it again replaces that key rather than adding another.
            On a second machine, sign in here and press it there too.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Button disabled={installing || uninstalling} onClick={() => void install()}>
            {installing ? 'Installing…' : 'Install key into the game'}
          </Button>
          <Button
            variant="outline"
            disabled={installing || uninstalling}
            onClick={() => void uninstall()}
          >
            {uninstalling ? 'Removing…' : 'Uninstall'}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Uninstall removes the mod script and the key file from this computer. It does not revoke
          the key or delete your Sims — reinstall any time, or revoke a key below.
        </p>

        {keys.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Key</TableHead>
                <TableHead>Created</TableHead>
                <TableHead className="w-0" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.map((k) => (
                <TableRow key={k.id}>
                  <TableCell className="text-sm">{k.name ?? '—'}</TableCell>
                  <TableCell>
                    {/* Only the prefix exists to show. The rest was hashed at creation. */}
                    <span className="font-mono text-xs">{k.start ?? '—'}…</span>
                    {!k.enabled && (
                      <Badge variant="secondary" className="ml-2">disabled</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {new Date(k.createdAt).toLocaleDateString(undefined, {
                      year: 'numeric', month: 'short', day: 'numeric',
                    })}
                  </TableCell>
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={revoking === k.id}
                      onClick={() => void revoke(k.id)}
                    >
                      {revoking === k.id ? 'Revoking…' : 'Revoke'}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        {installedTo !== null && (
          <div className="flex flex-col gap-2 rounded-lg border border-dashed p-4">
            <p className="text-xs font-medium">Installed</p>
            {modResult?.installed === true && (
              <>
                <code className="rounded bg-muted px-2 py-1 font-mono text-xs break-all">
                  {modResult.path}
                </code>
                {modResult.reason !== undefined && (
                  // A successful copy can still carry a warning — most importantly that the
                  // artifact predates the mod source, so this shipped the previous build.
                  <p className="text-xs text-amber-600 dark:text-amber-500">{modResult.reason}</p>
                )}
                <p className="text-xs text-muted-foreground">
                  The mod attaches only at launch, so <strong>fully restart The Sims 4</strong> for
                  this one — unlike the key below, which is picked up live.
                </p>
              </>
            )}
            {modResult !== null && !modResult.installed && (
              <p className="text-xs text-muted-foreground">
                Key installed; the mod was not. {modResult.reason}. That half is independent — the
                key below is in place either way.
              </p>
            )}
            <code className="rounded bg-muted px-2 py-1 font-mono text-xs break-all">
              {installedTo}
            </code>
            <p className="text-xs text-muted-foreground">
              Written straight to the file the mod reads — nothing to copy. Alt-tab back into the
              game; the next heartbeat authenticates, with no restart or lot reload.
            </p>
            <p className="text-xs text-muted-foreground">
              Worth one glance: the mod logs the path it reads when it loads. If that differs from
              the path above, the game is running under a different account and would never see
              this file.
            </p>
          </div>
        )}
      </section>
    </div>
  )
}
