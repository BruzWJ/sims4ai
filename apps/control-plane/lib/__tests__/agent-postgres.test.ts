/**
 * The parked turn, against the real database.
 *
 * A dispatched tool leaves the turn half-finished across a round trip through the game, and the
 * only thing that makes that safe is the row: one claim at a time, one exactly-once receipt per
 * result key, and every advance a compare-and-swap on `version`. Everything asserted here is a
 * property of those statements, not of the agent's reasoning.
 */
import { randomUUID } from "node:crypto"

import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  commitStageWork,
  prepareSchedules,
  reserveScheduledWork,
  resolveRun,
  runIdentity,
  type Db,
  type ExecutionFence,
} from "../../../../packages/db/index"
import {
  agentStateSchema,
  claimParkedTurn,
  parkTurn,
  parkedReceipt,
  settleParkedTurn,
  type AgentState,
  type ResumeOutcome,
  type ToolResultEnvelope,
} from "../agent"
import { registerSim, setSimStatus } from "../control"
import { admittedFence } from "./capture-test"
import { resetPlayers, resetUsers, seedPlayer, testDbUrl } from "./test-db"

const EAT_ID = "1".repeat(64)
const SELL_APPLE_ID = "2".repeat(64)
const CLAIM_REWARD_ID = "3".repeat(64)
const FIRST_TOOL_ID = "00000000-0000-4000-8000-000000000001"

describe("durable parked turns (postgres)", () => {
  const client = postgres(testDbUrl(), { max: 4 })
  const db = drizzle(client) as Db
  const prefix = `pending-${process.pid}-${Date.now()}`
  const userId = `${prefix}-user`
  // The parked state is validated by the SAME wire schema the mod is held to, so the player id
  // here must be a canonical one — a test-shaped id would fail `agentStateSchema` and prove nothing.
  const playerId = `player-${randomUUID().replaceAll("-", "").slice(0, 32)}`
  let fence: ExecutionFence

  const state = (
    execution: ExecutionFence,
    toolId = FIRST_TOOL_ID
  ): AgentState =>
    agentStateSchema.parse({
      requestId: execution.requestId,
      controlEpoch: execution.controlEpoch,
      captureSessionId: execution.captureSessionId,
      captureSequence: execution.captureSequence,
      userId,
      scope: { playerId: execution.scope[0], simId: execution.scope[1] },
      provider: "openrouter",
      model: "model-a",
      credentialKey: "OPENROUTER_API_KEY",
      baseUrl: null,
      maxTokens: 512,
      leaseTtlSeconds: 120,
      dispatchedAtMs: 1_700_000_000_000,
      pendingToolCalls: [
        {
          id: toolId,
          name: "act",
          args: {
            action_id: EAT_ID,
            reason: "I eat because I am hungry.",
            preempt: false,
          },
          label: "Eat Leftovers",
        },
      ],
      prompt: {
        soul: "",
        memories: "",
        recentJournal: "",
        sinceAbsTicks: 0,
        sinceDecisionId: 0,
      },
      policy: {
        comfortNeed: 55,
        criticalNeed: 20,
        maxConsecutive: 8,
        maxLlmCallsPerHour: 40,
        budgetUsd: null,
        blockedTools: [],
      },
      // The run this turn started under. A resumed decision must land in it, not in a newer one.
      record: {
        clock: { simDay: 1, simHour: 8, absTicks: 100 },
        runId: runFor(execution),
      },
      hop: 0,
    })

  /** Each Sim gets its own run row; the state carries the id it started under. */
  const runsBySim = new Map<string, string>()
  const runFor = (execution: ExecutionFence): string => {
    const id = runsBySim.get(execution.scope[1])
    if (id === undefined) throw new Error(`no run resolved for sim ${execution.scope[1]}`)
    return id
  }

  const lifeActionState = (
    execution: ExecutionFence,
    toolId = FIRST_TOOL_ID,
    actionId = SELL_APPLE_ID,
    label = "Sell Apple for §5"
  ): AgentState =>
    agentStateSchema.parse({
      ...state(execution, toolId),
      pendingToolCalls: [
        {
          id: toolId,
          name: "act",
          label,
          args: {
            action_id: actionId,
            reason: `I use ${label}.`,
            preempt: false,
          },
        },
      ],
    })

  const enableSim = async (
    simId: string,
    controlEpoch = 0
  ): Promise<ExecutionFence> => {
    await registerSim(db, userId, { playerId, simId }, {
      simName: null, householdId: 'household-1', householdName: 'Goth',
    })
    await db.execute(sql`
      UPDATE sim
      SET model = 'model-a', status = 'enabled', control_epoch = ${controlEpoch}
      WHERE player_id = ${playerId} AND sim_id = ${simId}`)
    const execution = await admittedFence(db, userId, [playerId, simId], controlEpoch)
    runsBySim.set(simId, await resolveRun(db, [playerId, simId], runIdentity({
      provider: "openrouter", model: "model-a", params: {}, codeVersion: null,
    })))
    return execution
  }

  const parked = async (execution = fence): Promise<AgentState> => {
    const value = state(execution)
    expect(await parkTurn(db, value)).toBe(true)
    return value
  }

  const envelope = (
    results: ToolResultEnvelope["results"],
    controlEpoch = 0
  ): ToolResultEnvelope => ({
    control_epoch: controlEpoch,
    results,
    idle_state: null,
  })

  const actedResult = (toolId = FIRST_TOOL_ID, controlEpoch = 0) =>
    envelope({ [toolId]: { status: "acted" } }, controlEpoch)

  const ownResult = async (current: AgentState, result: ToolResultEnvelope) => {
    const claimed = await claimParkedTurn(
      db,
      current.requestId,
      current.userId,
      result
    )
    expect(claimed.kind).toBe("claimed")
    if (claimed.kind !== "claimed")
      throw new Error("expected pending result claim")
    return claimed
  }

  const outcomeFor = (
    claim: Extract<
      Awaited<ReturnType<typeof claimParkedTurn>>,
      { kind: "claimed" }
    >["claim"],
    over: Partial<ResumeOutcome> = {}
  ): ResumeOutcome => ({
    request_id: claim.requestId,
    reply: "",
    provider: "drive",
    tool_calls: [],
    decision: "noop",
    ...over,
  })

  /** Everything about WHICH request this is lives one foreign key away, in `mod_request`. */
  const parkedSnapshot = async (requestId: string) => {
    const rows = (await db.execute(sql`
      SELECT parked.state_json, parked.receipts_json, parked.version,
        parked.claim_token, parked.claimed_at,
        request.control_epoch::text, request.capture_session_id::text,
        request.capture_sequence::text
      FROM parked_turn AS parked
      JOIN mod_request AS request ON request.request_id = parked.request_id
      WHERE parked.request_id = ${requestId}`)) as {
      state_json: string | null
      receipts_json: string
      control_epoch: string
      capture_session_id: string
      capture_sequence: string
      version: number
      claim_token: string | null
      claimed_at: Date | null
    }[]
    return rows[0]
  }

  const clean = async () => {
    runsBySim.clear()
    await resetPlayers(db, playerId)
  }

  beforeEach(async () => {
    await clean()
    await seedPlayer(db, userId, playerId)
    fence = await enableSim("1")
  })
  afterEach(clean)
  afterAll(async () => {
    await resetPlayers(db, playerId)
    await resetUsers(db, `${prefix}%`)
    await client.end()
  })

  it("parks the turn and its record idempotently in one transaction", async () => {
    const current = lifeActionState(fence)
    const decision = {
      outcome: "act" as const,
      idempotencyKey: `turn:${fence.requestId}`,
      causedBy: "queue_idle",
      dispatchId: FIRST_TOOL_ID,
      description: "I sell the apple.",
      actionId: SELL_APPLE_ID,
      actionLabel: "Sell Apple for §5",
      absTicks: 100,
    }

    expect(await parkTurn(db, current, { decisions: [decision] })).toBe(true)
    // The untouched state can only exist because an earlier attempt COMMITTED the record with it;
    // re-recording would mint a second row for one turn.
    expect(await parkTurn(db, current, { decisions: [decision] })).toBe(true)

    expect(await parkedSnapshot(fence.requestId)).toMatchObject({
      state_json: expect.any(String),
      receipts_json: "{}",
      control_epoch: "0",
      capture_session_id: fence.captureSessionId,
      capture_sequence: fence.captureSequence,
      version: 0,
      claim_token: null,
      claimed_at: null,
    })
    const journals = await db.execute(sql`
      SELECT outcome, idempotency_key, dispatch_id, description, action_id, action_label
      FROM decision
      WHERE player_id = ${playerId} AND sim_id = '1'
        AND idempotency_key = ${decision.idempotencyKey}`)
    expect(journals).toEqual([
      expect.objectContaining({
        outcome: "act",
        idempotency_key: decision.idempotencyKey,
        dispatch_id: FIRST_TOOL_ID,
        action_id: SELL_APPLE_ID,
        action_label: "Sell Apple for §5",
        description: "I sell the apple.",
      }),
    ])
  })

  it.each([false, true])(
    "serializes aspiration settlement with rewind (rewound first: %s)",
    async (rewindBeforeResult) => {
      const simId = "9"
      const dispatchId = randomUUID()
      const period = 2_160_000
      const exactFence = await enableSim(simId)
      const scope = [playerId, simId] as const

      await prepareSchedules(db, exactFence, 0, 2)
      const reserve = (ticks: number, stage: number) =>
        reserveScheduledWork(db, exactFence, ticks, {
          memoryIntervalTicks: period,
          soulIntervalTicks: 10 * period,
          observedStage: stage,
          claimTtlSeconds: 60,
          aspirationStage: 3,
        })
      await reserve(0, 2)
      await prepareSchedules(db, exactFence, period, 3)
      const transition = await reserve(period, 3)
      if (transition.stage === null) throw new Error("expected teen stage work")
      expect(await commitStageWork(db, transition.stage, null)).toBe(true)
      const due = await reserve(period, 3)
      if (due.soul === null) throw new Error("expected teen soul work")
      expect(due.soul.dependsOnJobId).toBe(transition.stage.jobId)

      const current = agentStateSchema.parse({
        ...state(exactFence, dispatchId),
        pendingToolCalls: [
          {
            id: dispatchId,
            name: "set_aspiration",
            args: { aspiration: "creative" },
            label: "Choose aspiration: Creative",
            jobId: due.soul.jobId,
          },
        ],
      })
      const decision = { outcome: "reflect" as const, dispatchId, idempotencyKey: `turn:${exactFence.requestId}` }
      const soulWork = {
        reservation: due.soul,
        soul: { stage: "teen", body: "I want to make beautiful things." },
      }
      expect(await parkTurn(db, current, { decisions: [decision] }, undefined, soulWork))
        .toBe(true)

      // The soul is a `memory` row like any other, so the Sim config physically cannot hold one.
      const committed = (await db.execute(sql`
        SELECT memory.body, memory.valid, job.phase,
          driven.soul_reflection_period, parked.state_json
        FROM reflection_job AS job
        JOIN sim AS driven
          ON driven.player_id = job.player_id AND driven.sim_id = job.sim_id
        JOIN parked_turn AS parked ON parked.request_id = ${exactFence.requestId}
        LEFT JOIN memory ON memory.written_by_job_id = job.job_id AND memory.kind = 'soul'
        WHERE job.job_id = ${due.soul.jobId}::uuid`)) as {
        body: string
        valid: boolean
        phase: string
        soul_reflection_period: number
        state_json: string
      }[]
      expect(committed[0]).toMatchObject({
        body: "I want to make beautiful things.",
        valid: true,
        phase: "completed",
        soul_reflection_period: due.soul.period,
      })
      expect(
        JSON.parse(committed[0]!.state_json).pendingToolCalls[0]
      ).toMatchObject({
        id: dispatchId,
        jobId: due.soul.jobId,
      })

      // A save reload back to BEFORE the teen transition: the reflection above belongs to a
      // future the reload undid, so both the job and the soul it wrote must be retired.
      const rewind = async () => {
        await prepareSchedules(db, exactFence, 4 * period, 3)
        await prepareSchedules(db, exactFence, period / 2, 2)
      }
      if (rewindBeforeResult) await rewind()
      const result = envelope({ [dispatchId]: { status: "acted" } })
      const claimed = await ownResult(current, result)
      const outcome = outcomeFor(claimed.claim)
      expect(
        await settleParkedTurn(db, claimed.claim, null, outcome, null)
      ).toEqual(outcome)
      if (!rewindBeforeResult) await rewind()

      // The rewind retires the discarded future's compression WITHOUT deleting the record of it,
      // and that same invalidation is what restores the soul the Sim had before it.
      const marked = await db.execute(sql`
        SELECT job.phase, memory.body, memory.valid
        FROM reflection_job AS job
        LEFT JOIN memory ON memory.written_by_job_id = job.job_id AND memory.kind = 'soul'
        WHERE job.job_id = ${due.soul.jobId}::uuid`)
      expect(marked[0]).toMatchObject({
        phase: "canceled",
        body: "I want to make beautiful things.",
        valid: false,
      })
      const souls = await db.execute(sql`
        SELECT count(*)::int AS n FROM memory
        WHERE player_id = ${scope[0]} AND sim_id = ${scope[1]}
          AND kind = 'soul' AND valid = true`) as { n: number }[]
      expect(Number(souls[0]?.n)).toBe(0)
    }
  )

  it("does not claim or consume forbidden, partial, or invalid result envelopes", async () => {
    const current = await parked()

    expect(
      await claimParkedTurn(db, current.requestId, "other-user", envelope({}))
    ).toEqual({ kind: "forbidden" })
    expect(
      await claimParkedTurn(db, current.requestId, current.userId, envelope({}))
    ).toEqual({
      kind: "incomplete",
      expected: [FIRST_TOOL_ID],
      received: [],
    })
    expect(
      await claimParkedTurn(
        db,
        current.requestId,
        current.userId,
        envelope({
          [FIRST_TOOL_ID]: { status: "acted", unexpected: true },
        })
      )
    ).toEqual({ kind: "invalid", dispatchId: FIRST_TOOL_ID, toolName: "act" })
    expect(await parkedSnapshot(current.requestId)).toMatchObject({
      state_json: expect.any(String),
      claim_token: null,
    })
  })

  it("serializes workers and reclaims an abandoned claim without losing the turn", async () => {
    const current = await parked()
    const result = actedResult()
    const claims = await Promise.all([
      claimParkedTurn(db, current.requestId, current.userId, result),
      claimParkedTurn(db, current.requestId, current.userId, result),
    ])

    expect(claims.filter((item) => item.kind === "claimed")).toHaveLength(1)
    expect(claims.filter((item) => item.kind === "busy")).toHaveLength(1)
    const first = claims.find((item) => item.kind === "claimed")
    if (first?.kind !== "claimed")
      throw new Error("expected one claimed worker")
    // The TTL is evaluated by Postgres, so ageing the claim is a statement, not a sleep.
    await db.execute(sql`
      UPDATE parked_turn SET claimed_at = now() - interval '1 day'
      WHERE request_id = ${current.requestId}`)

    const reclaimed = await ownResult(current, result)
    expect(reclaimed.claim.token).not.toBe(first.claim.token)
  })

  it("writes neither a receipt nor a decision when the settlement CAS is stale", async () => {
    const current = await parked()
    const claimed = await ownResult(current, actedResult())

    expect(
      await settleParkedTurn(
        db,
        { ...claimed.claim, version: claimed.claim.version + 1 },
        null,
        outcomeFor(claimed.claim, {
          reply: "I settle in.",
          provider: "openrouter",
        }),
        {
          outcome: "noop",
          causedBy: FIRST_TOOL_ID,
          description: "I settle in.",
          absTicks: 100,
        }
      )
    ).toBeNull()

    expect(await parkedSnapshot(current.requestId)).toMatchObject({
      state_json: expect.any(String),
      receipts_json: "{}",
    })
    const decisions = await db.execute(sql`
      SELECT 1 FROM decision WHERE player_id = ${playerId} AND sim_id = '1'`)
    expect(decisions).toHaveLength(0)
  })

  it("atomically advances hops and replays each settled dispatch identity", async () => {
    const current = await parked()
    const firstResult = actedResult()
    const first = await ownResult(current, firstResult)
    const nextId = "00000000-0000-4000-8000-000000000002"
    const next = lifeActionState(fence, nextId, CLAIM_REWARD_ID, "Claim Reward")
    const firstOutcome = outcomeFor(first.claim, {
      reply: "I choose what comes next.",
      provider: "openrouter",
      tool_calls: [
        {
          id: nextId,
          name: "act",
          args: {
            action_id: CLAIM_REWARD_ID,
            reason: "I claim my reward.",
            preempt: false,
          },
        },
      ],
      decision: "act",
    })
    expect(
      await settleParkedTurn(
        db,
        first.claim,
        next,
        firstOutcome,
        {
          outcome: "act",
          dispatchId: nextId,
          actionId: CLAIM_REWARD_ID,
          actionLabel: "Claim Reward",
          causedBy: FIRST_TOOL_ID,
          absTicks: 100,
        }
      )
    ).toEqual(firstOutcome)

    await expect(
      claimParkedTurn(
        db,
        current.requestId,
        current.userId,
        envelope({
          [FIRST_TOOL_ID]: { status: "failed" },
        })
      )
    ).resolves.toEqual({ kind: "replay", outcome: firstOutcome })
    await expect(
      claimParkedTurn(db, current.requestId, current.userId, envelope({}))
    ).resolves.toEqual({ kind: "incomplete", expected: [nextId], received: [] })

    const secondResult = actedResult(nextId)
    const second = await ownResult(next, secondResult)
    const finalOutcome = outcomeFor(second.claim, { reply: "I settle in." })
    expect(
      await settleParkedTurn(
        db,
        second.claim,
        null,
        finalOutcome,
        {
          outcome: "noop",
          description: "I settle in.",
          causedBy: nextId,
          absTicks: 100,
        }
      )
    ).toEqual(finalOutcome)

    const completed = await parkedSnapshot(current.requestId)
    await expect(
      claimParkedTurn(db, current.requestId, current.userId, secondResult)
    ).resolves.toEqual({ kind: "replay", outcome: finalOutcome })
    expect(await parkedSnapshot(current.requestId)).toEqual(completed)
    expect(completed?.state_json).toBeNull()
    expect(Object.values(JSON.parse(completed?.receipts_json ?? "{}"))).toEqual(
      [firstOutcome, finalOutcome]
    )

    const journals = (await db.execute(sql`
      SELECT dispatch_id, caused_by, outcome, description, action_id, action_label
      FROM decision
      WHERE player_id = ${playerId} AND sim_id = '1'
      ORDER BY id`)) as { dispatch_id: string | null; caused_by: string }[]
    expect(journals).toHaveLength(2)
    expect(journals[0]).toMatchObject({
      dispatch_id: nextId,
      caused_by: FIRST_TOOL_ID,
      action_id: CLAIM_REWARD_ID,
      action_label: "Claim Reward",
      outcome: "act",
      description: null,
    })
  })

  it("settles a same-epoch stale capture to terminal noop after recording tool evidence", async () => {
    const current = lifeActionState(fence)
    expect(
      await parkTurn(db, current, {
        decisions: [
          {
            outcome: "act",
            dispatchId: FIRST_TOOL_ID,
            idempotencyKey: `turn:${current.requestId}`,
            actionId: SELL_APPLE_ID,
            actionLabel: "Sell Apple for §5",
            causedBy: "queue_idle",
            absTicks: 100,
          },
        ],
      })
    ).toBe(true)
    const result = actedResult()
    const claimed = await ownResult(current, result)

    const newer = await admittedFence(
      db,
      userId,
      fence.scope,
      fence.controlEpoch,
      {
        captureSessionId: fence.captureSessionId,
        captureSequence: (BigInt(fence.captureSequence) + BigInt(1)).toString(),
      },
    )
    expect(newer.requestId).not.toBe(fence.requestId)
    const nextId = "00000000-0000-4000-8000-000000000002"
    const next = lifeActionState(fence, nextId, CLAIM_REWARD_ID, "Claim Reward")
    const attemptedOutcome = outcomeFor(claimed.claim, {
      provider: "openrouter",
      tool_calls: [
        {
          id: nextId,
          name: "act",
          args: {
            action_id: CLAIM_REWARD_ID,
            reason: "I claim my reward.",
            preempt: false,
          },
        },
      ],
      decision: "act",
    })
    const terminal = outcomeFor(claimed.claim)

    expect(
      await settleParkedTurn(
        db,
        claimed.claim,
        next,
        attemptedOutcome,
        {
          outcome: "act",
          dispatchId: nextId,
          actionId: CLAIM_REWARD_ID,
          actionLabel: "Claim Reward",
          causedBy: FIRST_TOOL_ID,
          absTicks: 100,
        }
      )
    ).toEqual(terminal)
    expect(await parkedSnapshot(current.requestId)).toMatchObject({
      state_json: null,
      version: 1,
      claim_token: null,
    })
    await expect(
      claimParkedTurn(db, current.requestId, current.userId, result)
    ).resolves.toEqual({ kind: "replay", outcome: terminal })
    expect(await parkedReceipt(db, claimed.claim)).toEqual(terminal)

    // The tool evidence stands — the claim wrote the executor's status onto the dispatch — but the
    // superseded capture may not add a second entry.
    const journals = (await db.execute(sql`
      SELECT dispatch_id, status FROM decision
      WHERE player_id = ${playerId} AND sim_id = '1'
      ORDER BY id`)) as { dispatch_id: string; status: string | null }[]
    expect(journals).toEqual([{ dispatch_id: FIRST_TOOL_ID, status: "acted" }])
  })

  it("retains superseded parked rows until a Sim status transition collects them", async () => {
    const old = await parked()
    const newerFence = await admittedFence(
      db,
      userId,
      fence.scope,
      fence.controlEpoch,
      {
        captureSessionId: fence.captureSessionId,
        captureSequence: (BigInt(fence.captureSequence) + BigInt(1)).toString(),
      },
    )
    const current = await parked(newerFence)

    const beforePause = (await db.execute(sql`
      SELECT parked.request_id FROM parked_turn AS parked
      JOIN mod_request AS request ON request.request_id = parked.request_id
      WHERE request.player_id = ${playerId} AND request.sim_id = '1'
      ORDER BY parked.request_id`)) as { request_id: string }[]
    expect(new Set(beforePause.map((row) => row.request_id))).toEqual(
      new Set([old.requestId, current.requestId])
    )

    // One DELETE, not three: the parked turn and the lease both cascade from the receipt.
    await setSimStatus(db, userId, { playerId, simId: "1" }, "paused")
    const afterPause = await db.execute(sql`
      SELECT request_id FROM parked_turn WHERE request_id IN (${old.requestId}, ${current.requestId})`)
    expect(afterPause).toHaveLength(0)
    await expect(
      claimParkedTurn(db, current.requestId, current.userId, actedResult())
    ).resolves.toEqual({ kind: "absent" })
  })
})
