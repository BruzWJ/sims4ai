/**
 * Per-request recording, in one object.
 *
 * A single request produces up to five linked records (event, observation, decision, model call,
 * tool call). Threading five ids and two clocks through every branch of the decision path by hand
 * invites exactly the quiet omission that leaves a gate unrecorded — which is how you end up with
 * a dataset where "the model chose to do nothing" and "the model was never asked" look identical.
 *
 * `DecisionTrace` owns that bookkeeping. Created once per request, it records the event
 * when the decision path crosses its recording boundary and emits exactly one decision record
 * however the accepted request ends (D2 — idempotent).
 *
 * **Every public method here is individually guarded (B1).** Guarding only the `emit` call is not
 * enough: *building* a record can throw as easily as storing one. That was the worst defect found
 * in the original — a provider returned a float cost, record construction threw inside the
 * decision's `try` block, it was caught as a **provider failure**, the Sim was rerouted to the
 * deterministic drive layer, and the record then claimed `used_llm: false`. Recording was
 * silently rewriting the experiment it exists to observe.
 */
import type { AvailableAction, AvailableActionsHealth } from '../actions'
import type { CallMeta } from '../llm'
import type { PromptLayer } from '../prompts'
import {
  blobOf,
  jsonBlobOf,
  promptLayerBlobsOf,
  uuidv7,
  type DecisionOutcome,
  type SimClock,
} from './models'
import {
  decisionRecord,
  eventRecord,
  llmCallRecordFromMeta,
  observationRecord,
  runtimeHealthRecord,
  toolCallRecord,
} from './models'
import type { RunIdentity } from './models'
import type { Recorder } from './writer'

export interface TraceGameTime {
  sim_day: number | null
  sim_hour: number | null
  abs_ticks: number | null
}

export interface TraceWorld extends Record<string, unknown> {
  game_speed: number
  household_funds?: number | undefined
}

export interface TraceSimContext extends Record<string, unknown> {
  sim_name: string
  age: string
  mood: { name: string; intensity: number }
  needs: Record<string, number>
  traits: unknown
  skills: unknown
  relationships: unknown
  career: Record<string, unknown> | null
  location: { current: string | null } & Record<string, unknown>
  world: TraceWorld
  on_lot: boolean
  is_idle: boolean
}

/** The one current body shared by parsed game events and synthetic action-result turns. */
export interface TraceBody {
  event_id: string
  type: string
  dedupe_key?: string | null | undefined
  scope: { player_id: string; sim_id: string }
  game_time: TraceGameTime
  on_lot: boolean
  game_speed: number
  urgent: boolean
  payload: Record<string, unknown>
  sim_context: TraceSimContext
  available_actions: readonly AvailableAction[]
  available_actions_health: AvailableActionsHealth
}

export interface TraceRuntimeHealth extends Record<string, unknown> {
  zone_generation: number
  healthy: boolean
}

export interface DecisionTraceOptions {
  sessionId?: string | null | undefined
  /**
   * Whether to store prompts, menus and full contexts. Off makes the record much smaller and
   * strips the replay inputs (D7) — the shape of the decision survives, the ability to re-pose it
   * to another model does not.
   */
  onError?: ((message: string, error: unknown) => void) | undefined
}

export class DecisionTrace {
  readonly enabled: boolean
  readonly eventUid: string
  readonly decisionUid: string
  readonly playerId: string
  readonly simId: string
  readonly clock: SimClock
  sessionId: string | null

  private readonly recorder: Recorder
  private readonly body: TraceBody
  private readonly onError: (message: string, error: unknown) => void
  private readonly t0 = performance.now()

  /** Menu shape, filled in by {@link menu} if the request gets that far. */
  private offered = 0
  private blocked = 0
  private ranked = 0
  private pendingError: string | null = null
  private decided = false
  private begun = false
  private beginningEmitted = false
  private beginDedupeKey: string | null | undefined
  private healthEmitted = false

  private runIdentity: RunIdentity | undefined

  constructor(recorder: Recorder, body: TraceBody, options: DecisionTraceOptions = {}) {
    this.recorder = recorder
    this.enabled = recorder.enabled === true
    this.body = body
    this.sessionId = options.sessionId ?? null
    this.onError =
      options.onError ??
      ((message, error) => {
        console.warn(`[recording] ${message} (decision unaffected)`, error)
      })
    // Minted up front so the decision, the model call and the tool call can all reference each
    // other before the async writer has flushed any of them (C5).
    this.eventUid = uuidv7()
    this.decisionUid = uuidv7()
    this.playerId = body.scope.player_id
    this.simId = body.scope.sim_id
    this.clock = {
      simDay: body.game_time.sim_day,
      simHour: body.game_time.sim_hour,
      absTicks: body.game_time.abs_ticks,
    }
  }

  /** True once {@link decision} has recorded an outcome. Exposed so a wrapper can assert D2. */
  get hasDecided(): boolean {
    return this.decided
  }

  get hasBegun(): boolean {
    return this.begun
  }

  /** Record mod health only for an admitted lived event. */
  runtimeHealth(snapshot: TraceRuntimeHealth): void {
    if (!this.begun || this.healthEmitted) return
    this.healthEmitted = true
    this.safely('runtimeHealth', () => {
      if (!this.enabled) return
      this.flushBeginning()
      this.emit(runtimeHealthRecord({
        ...this.common(),
        eventUid: this.eventUid,
        eventId: this.body.event_id,
        zoneGeneration: snapshot.zone_generation,
        healthy: snapshot.healthy,
        snapshot,
      }))
    })
  }

  /* ─── the event, recorded at the decision path's explicit boundary ───────── */

  /**
   * Record the event and a snapshot of the Sim (D1).
   *
   * Call this after ownership/status/tempo and before the recorded world gates. An event that is
   * deduped, gated off-lot, or refused for budget remains visible, while a paused or throttled
   * event leaves no research row because it never entered the Sim's lived decision stream.
   */
  begin(options: { dedupeKey?: string | null | undefined } = {}): void {
    if (this.begun) return
    this.begun = true
    this.beginDedupeKey = options.dedupeKey
  }

  /** Emit the admitted event only once its run is attached or another fact requires it. */
  private flushBeginning(): void {
    if (!this.begun || this.beginningEmitted) return
    this.beginningEmitted = true
    this.safely('begin', () => {
      if (!this.enabled) return
      this.emit(
        eventRecord({
          ...this.common(),
          eventUid: this.eventUid,
          // The mod REUSES event_id on retry, so it is an identifier, not a key (E2).
          eventId: this.body.event_id,
          type: this.body.type,
          dedupeKey: this.beginDedupeKey ?? this.body.dedupe_key ?? null,
          onLot: this.body.on_lot,
          gameSpeed: this.body.game_speed,
          urgent: this.body.urgent,
          payload: this.body.payload,
          // D7: the action space verbatim. Without it a recorded decision cannot be re-posed to
          // another model, because the set of things the Sim could even do is gone.
          actions: jsonBlobOf(this.body.available_actions, 'available_actions'),
          actionsHealth: this.body.available_actions_health,
        }),
      )
      this.emitObservation()
    })
  }

  private emitObservation(): void {
    const ctx = this.body.sim_context
    // The slow-moving half (who the Sim is) is content-addressed so it collapses to one stored
    // row until it actually changes; the volatile half lands in columns.
    const sheet = {
      traits: ctx.traits,
      skills: ctx.skills,
      relationships: ctx.relationships,
      career: ctx.career,
      age: ctx.age,
    }
    this.emit(
      observationRecord({
        ...this.common(),
        eventUid: this.eventUid,
        simName: ctx.sim_name,
        age: ctx.age,
        mood: ctx.mood.name,
        moodIntensity: ctx.mood.intensity,
        needs: ctx.needs,
        career: ctx.career,
        location: ctx.location.current,
        money: ctx.world.household_funds ?? null,
        sheet: jsonBlobOf(sheet, 'sheet'),
        context: jsonBlobOf(ctx, 'sim_context'),
      }),
    )
  }

  /* ─── the action menu ────────────────────────────────────────────────────── */

  /**
   * Record the shape of the action space this decision was offered.
   *
   * Cheap, and the only way to prove the action space was comparable across models: a model is
   * not "more decisive" when it merely had a longer menu.
   *
   * `ranked` omitted means "leave unchanged". That matters on the LLM→drive fallback: the model
   * was offered a real ranked menu before the provider failed, and the drive layer re-recording
   * `0` would erase it.
   */
  menu(options: {
    offered: number
    blocked: number
    ranked?: number | undefined
  }): void {
    this.safely('menu', () => {
      if (!this.enabled) return
      this.offered = options.offered
      this.blocked = options.blocked
      if (options.ranked !== undefined) this.ranked = options.ranked
    })
  }

  /**
   * Attach a fault to whatever decision is eventually recorded.
   *
   * For failures that are OURS, not the provider's (D5). `decision()` is idempotent and the
   * fallback path records the real outcome, so an error noted here would otherwise vanish
   * entirely — and a memory-recall or prompt-build failure recorded as `provider_error` corrupts
   * the per-model reliability comparison this dataset exists to support.
   */
  noteError(error: string): void {
    this.safely('noteError', () => {
      if (!this.enabled) return
      this.pendingError = error
    })
  }

  /* ─── the outcome ────────────────────────────────────────────────────────── */

  /**
   * Record how the request ended. Idempotent — only the FIRST call counts (D2), so a path that
   * both records a gate and falls through cannot double-count.
   *
   * Note the outcome vocabulary is finer than the wire's (D3): `fast_forward` and a genuine
   * `noop` are both `noop` to the mod, but recording them identically credits the model with a
   * decision the *engine* made. Likewise `rejected_action` — a model naming an action the game
   * never offered is not a model choosing to idle, and burying it in `noop` hides a real
   * per-model failure mode.
   */
  decision(
    outcome: DecisionOutcome,
    options: {
      usedLlm?: boolean | undefined
      actionId?: string | null | undefined
      actionLabel?: string | null | undefined
      reason?: string | null | undefined
      error?: string | null | undefined
    } = {},
  ): void {
    this.safely('decision', () => {
      if (!this.enabled || this.decided) return
      this.flushBeginning()
      // Set BEFORE the emit: if building the record somehow threw, a retry would double-record.
      this.decided = true
      this.emit(
        decisionRecord({
          ...this.common(),
          decisionUid: this.decisionUid,
          eventUid: this.eventUid, // soft link — no FK between fact tables (C3)
          requestId: this.body.event_id,
          trigger: this.body.type,
          outcome,
          usedLlm: options.usedLlm ?? false,
          actionId: options.actionId ?? null,
          actionLabel: options.actionLabel ?? null,
          reason: options.reason ?? null,
          // Whole request, not just the model call.
          latencyMs: performance.now() - this.t0,
          actionsOffered: this.offered,
          actionsBlocked: this.blocked,
          actionsRanked: this.ranked,
          error: options.error ?? this.pendingError,
        }),
      )
    })
  }

  /* ─── the model call ─────────────────────────────────────────────────────── */

  /**
   * Record one model call: usage, cost and raw response together, since they are only meaningful
   * as a pair.
   *
   * Must be called for EVERY model call, including the resume inside the tool loop — an
   * LLM-driven action costs two calls and the original counted one (A4).
   *
   * `responseText` should be the WHOLE serialised reply, not `.text` (D6): a tool-call reply has
   * no `.text`, so reading it alone records `null` exactly when the model chose to act, which is
   * the most interesting output there is.
   */
  llmCall(
    meta: CallMeta,
    options: {
      outcome?: string | undefined
      error?: string | null | undefined
      promptLayers?: readonly PromptLayer[] | undefined
      messages?: unknown
      rawResponse?: unknown
      responseText?: string | null | undefined
    } = {},
  ): void {
    this.safely('llmCall', () => {
      if (!this.enabled) return
      this.flushBeginning()
      const promptLayers = options.promptLayers === undefined
        ? { manifest: null, bodies: [] }
        : promptLayerBlobsOf(options.promptLayers)
      this.emit(
        llmCallRecordFromMeta(meta, {
          ...this.common(),
          decisionUid: this.decisionUid,
          outcome: options.outcome ?? 'ok',
          error: options.error ?? null,
          promptLayers: promptLayers.manifest,
          promptLayerBodies: promptLayers.bodies,
          messages: options.messages === undefined ? null : jsonBlobOf(options.messages, 'messages'),
          rawResponse: options.rawResponse === undefined
            ? null
            : jsonBlobOf(options.rawResponse, 'raw_response'),
          responseText: blobOf(options.responseText, 'response'),
        }),
      )
    })
  }

  /* ─── the dispatched action ──────────────────────────────────────────────── */

  /**
   * Record one dispatched (or completed) tool call.
   *
   * E4: call this for EVERY act in the reply. Recording only the first under-counts what the Sim
   * actually did, and a multi-act reply is exactly the case where the model's behaviour is most
   * worth measuring.
   */
  toolCall(
    name: string,
    args: Record<string, unknown>,
    options: {
      dispatchId: string
    },
  ): void {
    this.safely('toolCall', () => {
      if (!this.enabled) return
      this.flushBeginning()
      this.emit(
        toolCallRecord({
          ...this.common(),
          decisionUid: this.decisionUid,
          requestId: this.body.event_id,
          dispatchId: options.dispatchId,
          phase: 'dispatch',
          revision: 0,
          name,
          args,
          status: 'dispatched',
          result: null,
          error: null,
          latencyMs: 0,
        }),
      )
    })
  }

  /* ─── internals ──────────────────────────────────────────────────────────── */

  /**
   * The Sim's run identity (C6) — its model, provider and behaviour-affecting settings.
   *
   * Set once the control-plane config is known, which is after registration and before any
   * gate that could produce a recorded outcome. Without it every record falls back to the
   * process-wide default and all Sims collapse onto one run.
   */
  setRunIdentity(identity: RunIdentity): void {
    this.runIdentity = identity
  }

  private common(): {
    playerId: string
    simId: string
    sessionId: string | null
    clock: SimClock
    runIdentity: RunIdentity | undefined
  } {
    return {
      playerId: this.playerId,
      simId: this.simId,
      sessionId: this.sessionId,
      clock: this.clock,
      runIdentity: this.runIdentity,
    }
  }

  private emit(record: Parameters<Recorder['emit']>[0]): void {
    try {
      this.recorder.emit(record)
    } catch (error) {
      // `emit` is already contractually non-raising; this is belt and braces for a custom
      // Recorder that breaks the contract.
      this.onError('emit failed', error)
    }
  }

  /**
   * Make a recording method incapable of raising into the decision path (B1).
   *
   * The guard wraps the WHOLE method body — record construction included — because that is where
   * the original threw.
   */
  private safely(what: string, fn: () => void): void {
    try {
      fn()
    } catch (error) {
      try {
        this.onError(`recording failed in ${what}`, error)
      } catch {
        /* even the error handler is not allowed to break a decision */
      }
    }
  }
}
