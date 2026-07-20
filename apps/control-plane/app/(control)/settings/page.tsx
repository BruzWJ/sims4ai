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

  const [minting, setMinting] = useState(false)
  // Held in component state only, never persisted: the plaintext is returned exactly once and the
  // row stores a hash. Writing it anywhere would be a second place for a credential to leak from.
  const [freshKey, setFreshKey] = useState<string | null>(null)
  const [keys, setKeys] = useState<KeyRow[]>([])
  const [revoking, setRevoking] = useState<string | null>(null)
  // Local mode: no accounts, so nothing here can be scoped to a user. The API says so with a 409
  // rather than a 401, because "not signed in" is nonsense on a deployment with no sign-in.
  const [localMode, setLocalMode] = useState(false)

  const providerConfigured = settings.some((s) => s.key === PROVIDER_KEY)

  useEffect(() => {
    void fetch('/api/control/settings')
      .then(async (r) => {
        if (r.status === 409) { setLocalMode(true); return { settings: [] } }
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

  async function mint(): Promise<void> {
    setMinting(true)
    setFreshKey(null)
    try {
      const res = await fetch('/api/control/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'mod' }),
      })
      const data = (await res.json()) as { key?: string; error?: { message?: string; hint?: string } }
      if (!res.ok || !data.key) {
        toast.error(data.error?.message ?? 'Could not mint a key', {
          description: data.error?.hint,
        })
        return
      }
      setFreshKey(data.key)
      await loadKeys()
    } catch {
      toast.error('Could not reach the server')
    } finally {
      setMinting(false)
    }
  }

  return (
    <div className="flex flex-col gap-10">
      <div>
        <h1 className="font-heading text-lg font-medium">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {localMode
            ? 'This deployment runs without accounts, so both credentials come from the environment.'
            : 'Both credentials are scoped to your account.'}
        </p>
      </div>

      {localMode && (
        <div className="max-w-xl rounded-lg border border-dashed p-4 text-sm">
          <p className="font-medium">No accounts on this deployment</p>
          <p className="mt-2 text-muted-foreground">
            <code>BETTER_AUTH_SECRET</code> is empty, so there is no user to scope settings or API
            keys to. Configure both in <code>.env</code> at the repo root instead:
          </p>
          <pre className="mt-3 overflow-x-auto rounded bg-muted p-3 font-mono text-xs">{`OPENROUTER_API_KEY=sk-or-...   # the provider key the server calls with
SIMS4AI_TOKEN=dev-local-token    # what the mod sends as X-Sims4AI-Token`}</pre>
          <p className="mt-3 text-muted-foreground">
            Write that same token to <code>$SIMS4AI_HOME/api_key</code> so the mod can read it. To
            get per-user settings and minted keys instead, set <code>BETTER_AUTH_SECRET</code> and
            sign in.
          </p>
        </div>
      )}

      {!localMode && (
      <section className="flex max-w-xl flex-col gap-3">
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
      )}

      {!localMode && (
      <section className="flex max-w-xl flex-col gap-3">
        <div>
          <h2 className="text-sm font-medium">Mod API key</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            The key the in-game mod authenticates with. It carries your account id, which is what
            scopes your Sims to you — a key from a different account registers your household under
            a different owner, and your Sim list will simply look empty.
          </p>
        </div>
        <Button className="self-start" disabled={minting} onClick={() => void mint()}>
          {minting ? 'Minting…' : 'Mint a new key'}
        </Button>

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

        {freshKey !== null && (
          <div className="flex flex-col gap-2 rounded-lg border border-dashed p-4">
            <p className="text-xs font-medium">
              Copy this now — it is shown once and cannot be retrieved again.
            </p>
            <code className="rounded bg-muted px-2 py-1 font-mono text-xs break-all">{freshKey}</code>
            <Button
              variant="secondary"
              size="sm"
              className="self-start"
              onClick={() => {
                void navigator.clipboard.writeText(freshKey).then(
                  () => toast.success('Copied'),
                  () => toast.error('Could not copy — select it manually'),
                )
              }}
            >
              Copy
            </Button>
            <p className="text-xs text-muted-foreground">
              Put it in the mod&apos;s environment as <code>SIMS4AI_API_KEY</code>, or write it to{' '}
              <code>$SIMS4AI_HOME/api_key</code>.
            </p>
          </div>
        )}
      </section>
      )}
    </div>
  )
}
