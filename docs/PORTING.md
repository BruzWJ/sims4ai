# Porting the server to TypeScript — invariants that must survive

The Python sidecar is being replaced by a TypeScript server. The mod stays Python (it runs inside
The Sims 4) and the wire protocol between them does not change, so the two servers can run
against the same database and be compared on identical events.

**This document exists because the risk of a rewrite is not the port — it is silently
reintroducing bugs that took two adversarial review passes to find.** Every invariant below was a
real defect in the Python implementation, confirmed by verification, and every "wrong version" is
what a competent engineer would naturally write. Port the *properties*, not just the code.

Each entry: the rule, the plausible-but-wrong implementation, and the test that catches it.

---

## A. Money and tokens

### A1. Cost is an exact decimal string, never a float

Providers report cost as a decimal. Parsing it into a float introduces binary rounding into
money, and the errors accumulate across thousands of calls.

```ts
// WRONG — silently lossy
cost_usd: parseFloat(usage.cost)

// RIGHT — keep the string; let Postgres numeric(14,8) hold it
cost_usd: usage.cost != null ? String(usage.cost) : null
```

Be tolerant on input: a provider that sends a JSON *number* should still be recorded (coerce via
a decimal-safe path), because dropping the whole record is worse than storing a coerced value.

**Test:** `'0.00031415'` round-trips through insert → select as exactly `0.00031415`.

### A2. `reasoning_tokens` is a SUBSET of `completion_tokens`

Adding them together double-charges every reasoning model. Same for `cached_prompt_tokens` ⊂
`prompt_tokens`.

```ts
// WRONG
const total = usage.completion_tokens + usage.reasoning_tokens
```

**Test:** a response with `completion_tokens: 80, reasoning_tokens: 50` records `total_tokens`
1280 (not 1330) for a 1200-token prompt.

### A3. Never send `usage: {include: true}` to OpenAI-compatible endpoints

It is a deprecated no-op on OpenRouter and a **400 error** on Groq / Together / vLLM / LM Studio,
which the same adapter serves. Usage is returned unconditionally.

### A4. Every model call must be counted, including the ones inside the tool loop

An LLM-driven action costs **two** model calls: the decision, and the resume that narrates the
tool result. The Python version counted only the first, so spend was under-reported by roughly
half on the act path and the per-hour cap could be exceeded silently.

**Test:** one act round-trip produces **two** `sim.llm_call` rows and two `research.llm_call` rows.

---

## B. Recording must never change a decision

### B1. Recording is fire-and-forget: it may not block, await, or throw into the decision path

The single worst bug found: a provider returned a float cost, record *construction* threw inside
the decision's `try` block, it was caught as a **provider failure**, the Sim was rerouted to the
deterministic layer, and the record claimed `used_llm: false`. Recording was rewriting the
experiment it exists to observe.

Guard the **whole** recording call, not just the write — building a record can throw as easily as
storing one.

```ts
// WRONG — only the write is guarded
try { await sink.write(rec) } catch {}
// ...but `buildRecord()` above it can throw and escape

// RIGHT — the whole thing is inert on failure
function safely(fn: () => void) { try { fn() } catch (e) { log.warn(e) } }
```

**Test:** with a recorder that throws on every call, an event still returns the model's chosen
action, and the decision records `used_llm: true`.

### B2. A stalled database must cost data, never latency

Queue records on a **bounded** queue and drop when full. An unbounded queue converts a stalled
database into unbounded memory growth and takes the game down with it. Expose the drop counter —
silent loss makes a broken run look healthy.

**Test:** with the writer stopped, emitting 50 records onto a queue of 5 leaves `queued: 5,
dropped: 45` and never blocks.

### B3. One poison record must not cost the whole batch

A batch is one transaction, so a single unwritable record aborts the other 99 — deterministically,
on every retry. On batch failure, retry the records individually to salvage the good ones.

**Test:** a batch of 5 with one invalid record writes 4 and drops 1.

### B4. `NaN`/`Infinity` are valid JS but invalid JSON — Postgres rejects them from `jsonb`

One non-finite float in one `sim_context` aborts the whole transaction.

```ts
// RIGHT — sanitise non-finite numbers to null before serialising
JSON.stringify(v, (_, x) => typeof x === 'number' && !Number.isFinite(x) ? null : x)
```

**Test:** an event whose payload contains `NaN` is stored with that field `null`, and the rest of
the batch survives.

---

## C. The database

### C1. `claim()` and `acquireLease()` must be SINGLE atomic statements

In the original they were SELECT-then-INSERT, safe only because the code was synchronous. Every
statement is an `await` in a real server — a genuine yield point — so two events sharing a
dedupe key both observe "free" and both act.

```sql
-- RIGHT: the database decides, not the application
INSERT INTO sim.dedupe (scope, dedupe_key, event_id, claimed_at)
VALUES ($1,$2,$3,$4)
ON CONFLICT (scope, dedupe_key) DO UPDATE
  SET event_id = EXCLUDED.event_id, claimed_at = EXCLUDED.claimed_at
  WHERE sim.dedupe.claimed_at <= EXCLUDED.claimed_at - $5
RETURNING 1;
```

`DO NOTHING` is **wrong**: it never refreshes the timestamp, so an expired key dedupes forever.
Pass the caller's `now`, not `now()`, so a TTL of `0` still means "never dedupe".

**Test:** 12 concurrent claims on one key → exactly 1 `OK`, 11 `DUPLICATE`. Run it concurrently —
an `await` inside the loop serialises the calls and makes the test vacuous.

### C1a. Drizzle is fine — but the correctness primitives stay hand-written SQL

Use Drizzle for the schema, migrations and ordinary queries. Do **not** express `claim()`,
`acquireLease()` or `resume()` through the query builder if it costs you the exact statement
shape: they depend on `ON CONFLICT … DO UPDATE … WHERE … RETURNING` and on
`DELETE … RETURNING`, and a builder that splits them into a read and a write silently destroys
the guarantee. Drizzle's `sql` template keeps them verbatim:

```ts
const [row] = await db.execute(sql`
  INSERT INTO sim.dedupe (scope, dedupe_key, event_id, claimed_at)
  VALUES (${scope}, ${key}, ${eventId}, ${now})
  ON CONFLICT (scope, dedupe_key) DO UPDATE
    SET event_id = EXCLUDED.event_id, claimed_at = EXCLUDED.claimed_at
    WHERE sim.dedupe.claimed_at <= EXCLUDED.claimed_at - ${ttl}
  RETURNING 1`)
return row ? 'ok' : 'duplicate'
```

The partial unique indexes (`WHERE status = 'running'`) and the reader-role `GRANT` block also
need raw SQL — keep them in a migration, not in the builder.

### C2. Resolve dimensions in their own committed transaction, before the facts

Caching `sim_uid`/`run_id` *inside* the fact transaction means a rollback undoes the dimension
INSERTs while the cache keeps the ids. Fact tables carry no FK on `sim_uid`, so every later row
for that Sim is written as a silent orphan — and joining facts to the model that produced them
returns nothing.

Only populate the cache **after** the commit. Same rule for the content-addressed blob cache.

**Test:** force a fact-batch failure, retry, then assert zero orphans via
`LEFT JOIN research.sim ... WHERE sim_uid IS NULL`.

### C3. No foreign keys *between* fact tables

`decision.event_uid` references an event as a soft link only. With real FKs, one lost event batch
cascades into rejecting every decision that referenced it — turning partial loss into total loss.
Dimensions (`sim`/`run`/`session`) **do** get FKs; they are committed first.

### C4. Two clocks on every fact

`ts` is wall time (orderable, safe to sort and partition by). The sim clock
(`sim_day`/`sim_hour`/`save_gen`) **goes backwards** on a save reload — never order by it.

### C5. Ids are UUIDv7, generated client-side

Time-ordered (index locality) and minted by us, so a child row can reference a parent the async
writer has not flushed yet. Never mix UUIDv4 into fact primary keys. Ordering is
millisecond-granular; nothing may join on id order.

### C6. A run is keyed by `(sim, model, config_digest)`

Keying on the model alone let a changed act-threshold or code version silently continue the *old*
run under its *old* recorded config, misattributing new behaviour.

**Test:** writing with a changed `code_version` produces two distinct `config_digest` rows.

---

## D. The record must be complete

### D1. Record the event BEFORE any gate

An event that is deduped, gated off-lot, or refused for budget is still part of the record.
Otherwise a run where the Sim was blocked for six hours is indistinguishable from one where the
model had nothing to say.

**Test:** with autonomy off, a posted event still produces an `game_event` row and a `decision`
row with outcome `disabled`.

### D2. Every exit path records exactly once

Make the response builder take the trace and record inside it, so no branch can forget. Idempotent
— only the first call counts.

### D3. The wire vocabulary is coarser than the record's

`fast_forward` and a genuine `noop` are both `noop` on the wire. Recording them identically
credits the model with a decision the *engine* made. Same for `rejected_action` — a model naming
an action the game never offered is not a model choosing to idle, and burying it in `noop` hides a
real per-model failure mode.

Full outcome set: `act` `drive` `noop` `deduped` `disabled` `no_sim` `off_lot` `fast_forward`
`latched` `no_lease` `budget` `loop_guard` `no_actions` `rejected_action` `error` — plus
`unconfigured` for the control plane.

### D4. A crash is an outcome

Wrap the decision path so an exception records `error`. Without it the event is stored with no
decision, which reads downstream as "still in flight" — an unstable model looks like a quiet one.

### D5. Don't blame the provider for your own failures

Only record `provider_error` when the model was **actually invoked**. A memory-recall or
prompt-build failure recorded as a provider error corrupts the per-model reliability comparison.
Use an explicit `calledModel` flag.

### D6. Record the raw assistant output for BOTH reply shapes

A tool-call reply has no `.text`, so reading `.text` alone records `null` **exactly when the model
chose to act** — the most interesting output there is. Serialise the whole reply.

### D7. Record the replay inputs

`available_actions` (verbatim), the recalled memories, and the prompt layers. Without the action
menu a recorded decision cannot be re-posed to another model, because the set of things the Sim
could even do is gone.

---

## E. Talking to the mod

### E1. The mod's result vocabulary has no `ok` key

`available_actions.execute()` returns `{status: "acted"|"failed"|"gone"|"unavailable"|"no_career"}`
and `tool_executor.execute()` returns `{error: "..."}` on a raise. **Nothing emits `ok`.** The
Python version checked for `ok`, so 100% of actions recorded as succeeded and the dataset's entire
action-success signal was fabricated.

Preserve the raw status — `gone` (the world changed under the Sim between menu build and
execution) is a different phenomenon from `failed` (the engine refused the push).

**Test:** feed the literal dicts the mod returns; assert `acted → ok:true` and
`gone/failed/unavailable/no_career/error → ok:false`.

### E2. `event_id` is reused on retry

It is not unique. Dedupe on the commodity-shaped `dedupe_key`, not on `event_id`.

### E3. Correlate the deferred tool result

An `act` is dispatched on one request and reported on a **later** one carrying only a
`request_id`. Without a correlation index every action outcome is unattributable — you know what
the Sim tried and never whether it worked. Key on the tool-call id so a multi-act reply is
attributable per action, and refresh the start time per dispatch so a chained loop reports
per-hop latency instead of a total that grows every iteration.

### E4. Exactly one act is dispatched, and the rest stay in the record

A body does one thing at a time. `safeActCalls()` caps arity at **one**, so a model that returns
several acts has the first taken and the remainder dropped before dispatch.

The wrong-but-natural implementation dispatches all of them — and that was the behaviour until it
was caught. Two acts meant the Sim was told to cook *and* to sleep in the same tick and the game
resolved the race however it liked, while `research.decision` named only `act_calls[0]` — so the
table claimed one action where the game had been sent several, and no query could see the gap.

Dropping them from **dispatch** must not drop them from the **record**: the model's full reply,
every tool call included, is stored verbatim as the raw response on `research.llm_call`. "How often
does this model try to do several things at once" stays answerable — it just stops being answerable
by watching the Sim do them.

**The test that catches it:** feed a reply carrying three valid `act` calls; assert exactly one
wire tool call is returned, and that the raw recorded response still contains all three.

---

## F. Safety

### F1. Two layers, and the second is not optional

1. `isBlocked()` withholds dangerous/debug/cheat/mod-admin affordances from the menu.
2. `safeActCalls()` drops any `action_id` the model returns that was **not on the menu it was
   given**.

Shaping the menu alone is insufficient — models name ids they were never offered. Enumeration
surfaces *everything* the game affords, including debug and cheat interactions, so this is the
load-bearing gate.

**Test:** a reply naming a blocked id results in `rejected_action` and **no** dispatch.

### F2. Default-safe: unconfigured means inert

A Sim auto-registers on first event with `status: 'unconfigured'` and must not act until a human
picks a model and starts it. A new Sim appearing in a household must never silently start
spending money.

### F3. Secrets never reach the research schema

Per-Sim config and provider credentials live in `sim.*`. The public Arena UI connects with a role
granted `research.*` only, so the boundary is enforced by Postgres rather than by remembering not
to query the wrong table. Reject a DSN found in a non-gitignored config file rather than honouring
it.

---

## G. Things that are easy to get wrong about the environment

- **Ollama durations are nanoseconds**, and its token counts sit at the top level, not in a
  `usage` object.
- **Provider `model` in the response is the model actually served**, which can differ from the one
  requested. Record what came back.
- **The mod cannot be pushed to.** It is always the client; the AI's action rides back on the
  response to the mod's own request. No WebSocket is required, and one would have to be
  hand-rolled — the game's Python 3.7 sandbox is stdlib-only.

---

## Verification strategy

The Python implementation is a working reference. During the port, run both servers against the
same Postgres and replay identical events, then diff the resulting `research.decision` and
`research.llm_call` rows. Any divergence is either a port bug or a deliberate improvement — and
you will know which.

Do not retire the Python server until that diff is clean.
