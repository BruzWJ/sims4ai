import { randomUUID } from "node:crypto"

import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  commitStageWork,
  prepareSchedules,
  reserveScheduledWork,
  scopeKey,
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
import { testDbUrl } from "./test-db"

const EAT_ID = "1".repeat(64)
const SELL_APPLE_ID = "2".repeat(64)
const CLAIM_REWARD_ID = "3".repeat(64)
const FIRST_TOOL_ID = "00000000-0000-4000-8000-000000000001"

describe("durable pending turns (postgres)", () => {
  const client = postgres(testDbUrl(), { max: 4 })
  const db = drizzle(client) as Db
  const prefix = `pending-${process.pid}-${Date.now()}`
  const userId = `${prefix}-user`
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
      unflushedCosts: {},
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
          decisionUid: "decision-1",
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
      record: {
        sessionId: null,
        clock: { simDay: 1, simHour: 8, absTicks: 100 },
        runIdentity: {
          provider: "openrouter",
          model: "model-a",
          configDigest: "d".repeat(64),
          params: {},
          codeVersion: null,
        },
      },
      hop: 0,
    })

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
          decisionUid: "decision-1",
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
    await registerSim(db, userId, { playerId, simId })
    await db.execute(sql`
      UPDATE sim.config
      SET model = 'model-a', status = 'enabled', control_epoch = ${controlEpoch}
      WHERE player_id = ${playerId} AND sim_id = ${simId}`)
    return admittedFence(db, userId, [playerId, simId], controlEpoch)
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

  const pendingSnapshot = async (requestId: string) => {
    const rows = (await db.execute(sql`
      SELECT state_json, receipts_json, control_epoch,
        capture_session_id::text, capture_sequence::text,
        version, claim_token, claimed_at
      FROM sim.pending WHERE request_id = ${requestId}`)) as {
      state_json: string | null
      receipts_json: string
      control_epoch: number | string
      capture_session_id: string
      capture_sequence: string
      version: number
      claim_token: string | null
      claimed_at: number | null
    }[]
    return rows[0]
  }

  const clean = async () => {
    await db.execute(
      sql`DELETE FROM sim.pending WHERE user_id LIKE ${`${prefix}%`}`
    )
    await db.execute(
      sql`DELETE FROM sim.scheduled_work WHERE player_id = ${playerId}`
    )
    await db.execute(
      sql`DELETE FROM sim.lease WHERE scope LIKE ${`${playerId}\u001F%`}`
    )
    await db.execute(sql`
      DELETE FROM sim.decision_log
      WHERE scope LIKE ${`${playerId}\u001F%`}`)
    await db.execute(
      sql`DELETE FROM sim.ingress_receipt WHERE player_id = ${playerId}`
    )
    await db.execute(sql`DELETE FROM sim.config WHERE player_id = ${playerId}`)
    await db.execute(
      sql`DELETE FROM sim.capture_session WHERE player_id = ${playerId}`
    )
  }

  beforeEach(async () => {
    await clean()
    fence = await enableSim("1")
  })
  afterEach(clean)
  afterAll(async () => {
    await client.end()
  })

  it("parks pending state and its operational journal idempotently in one transaction", async () => {
    const current = lifeActionState(fence)
    const decision = {
      eventId: fence.requestId,
      source: "act",
      idempotencyKey: `turn:${fence.requestId}`,
      trigger: "queue_idle",
      dispatchId: FIRST_TOOL_ID,
      description: "I sell the apple.",
      actionId: SELL_APPLE_ID,
      actionLabel: "Sell Apple for §5",
      usedLlm: true,
      absTicks: 100,
    }

    expect(await parkTurn(db, current, [decision])).toBe(true)
    expect(await parkTurn(db, current, [decision])).toBe(true)

    expect(await pendingSnapshot(fence.requestId)).toMatchObject({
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
      SELECT source, idempotency_key, dispatch_id, description, action_id, action_label
      FROM sim.decision_log
      WHERE scope = ${scopeKey(fence.scope)} AND idempotency_key = ${decision.idempotencyKey}`)
    expect(journals).toEqual([
      expect.objectContaining({
        source: "act",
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
      const simId = String(Date.now())
      const dispatchId = randomUUID()
      const period = 2_160_000
      const exactFence = await enableSim(simId)
      const requestId = exactFence.requestId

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
      expect(due.soul.dependsOnWorkId).toBe(transition.stage.workId)

      const current = agentStateSchema.parse({
        ...state(exactFence, dispatchId),
        pendingToolCalls: [
          {
            id: dispatchId,
            name: "set_aspiration",
            args: { aspiration: "creative" },
            label: "Choose aspiration: Creative",
            decisionUid: "decision-2",
            workId: due.soul.workId,
          },
        ],
      })
      const decision = { dispatchId, idempotencyKey: `turn:${requestId}` }
      const soulWork = {
        reservation: due.soul,
        soul: "I want to make beautiful things.",
      }
      expect(await parkTurn(db, current, [decision], undefined, soulWork)).toBe(
        true
      )

      const committed = (await db.execute(sql`
        SELECT config.soul, work.state, work.aspiration_applied, work.reflected_soul,
          pending.state_json
        FROM sim.config AS config
        JOIN sim.scheduled_work AS work ON work.work_id = ${due.soul.workId}
        JOIN sim.pending AS pending ON pending.request_id = ${requestId}
        WHERE config.player_id = ${playerId} AND config.sim_id = ${simId}`)) as {
        soul: string
        state: string
        state_json: string
      }[]
      expect(committed[0]).toMatchObject({
        soul: "I want to make beautiful things.",
        state: "completed",
        aspiration_applied: false,
        reflected_soul: "I want to make beautiful things.",
      })
      expect(
        JSON.parse(committed[0]!.state_json).pendingToolCalls[0]
      ).toMatchObject({
        id: dispatchId,
        workId: due.soul.workId,
      })

      const rewind = async () => {
        await prepareSchedules(db, exactFence, 4 * period, 3)
        await prepareSchedules(db, exactFence, 3 * period, 2)
      }
      if (rewindBeforeResult) await rewind()
      const result = envelope({ [dispatchId]: { status: "acted" } })
      const claimed = await ownResult(current, result)
      const outcome = outcomeFor(claimed.claim)
      expect(
        await settleParkedTurn(
          db,
          claimed.claim,
          null,
          outcome,
          null,
          due.soul.workId
        )
      ).toEqual(outcome)
      if (!rewindBeforeResult) await rewind()

      const marked = await db.execute(sql`
        SELECT work.state, work.aspiration_applied, work.reflected_soul, config.soul
        FROM sim.scheduled_work AS work
        JOIN sim.config AS config
          ON config.player_id = work.player_id AND config.sim_id = work.sim_id
        WHERE work.work_id = ${due.soul.workId}`)
      expect(marked[0]).toMatchObject({
        state: "canceled",
        aspiration_applied: !rewindBeforeResult,
        reflected_soul: "I want to make beautiful things.",
        soul: null,
      })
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
    expect(await pendingSnapshot(current.requestId)).toMatchObject({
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
    await db.execute(sql`
      UPDATE sim.pending SET claimed_at = 0 WHERE request_id = ${current.requestId}`)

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
          eventId: `${current.requestId}:1`,
          trigger: "body_result",
          description: "I settle in.",
          usedLlm: true,
          causedBy: FIRST_TOOL_ID,
          absTicks: 100,
        },
        null
      )
    ).toBeNull()

    expect(await pendingSnapshot(current.requestId)).toMatchObject({
      state_json: expect.any(String),
      receipts_json: "{}",
    })
    const decisions = await db.execute(sql`
      SELECT 1 FROM sim.decision_log WHERE scope = ${scopeKey(fence.scope)}`)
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
          eventId: `${current.requestId}:1`,
          dispatchId: nextId,
          source: "act",
          actionId: CLAIM_REWARD_ID,
          actionLabel: "Claim Reward",
          trigger: "body_result",
          usedLlm: true,
          causedBy: FIRST_TOOL_ID,
          absTicks: 100,
        },
        null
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
          eventId: `${current.requestId}:2`,
          trigger: "body_result",
          description: "I settle in.",
          usedLlm: true,
          causedBy: nextId,
          absTicks: 100,
        },
        null
      )
    ).toEqual(finalOutcome)

    const completed = await pendingSnapshot(current.requestId)
    await expect(
      claimParkedTurn(db, current.requestId, current.userId, secondResult)
    ).resolves.toEqual({ kind: "replay", outcome: finalOutcome })
    expect(await pendingSnapshot(current.requestId)).toEqual(completed)
    expect(completed?.state_json).toBeNull()
    expect(Object.values(JSON.parse(completed?.receipts_json ?? "{}"))).toEqual(
      [firstOutcome, finalOutcome]
    )

    const journals = (await db.execute(sql`
      SELECT dispatch_id, caused_by, source, description, action_id, action_label
      FROM sim.decision_log
      WHERE scope = ${scopeKey(fence.scope)}
      ORDER BY id`)) as { dispatch_id: string | null; caused_by: string }[]
    expect(journals).toHaveLength(2)
    expect(journals[0]).toMatchObject({
      dispatch_id: nextId,
      caused_by: FIRST_TOOL_ID,
      action_id: CLAIM_REWARD_ID,
      action_label: "Claim Reward",
      source: "act",
      description: null,
    })
  })

  it("settles a same-epoch stale capture to terminal noop after recording tool evidence", async () => {
    const current = lifeActionState(fence)
    expect(
      await parkTurn(db, current, [
        {
          eventId: current.requestId,
          dispatchId: FIRST_TOOL_ID,
          source: "act",
          idempotencyKey: `turn:${current.requestId}`,
          actionId: SELL_APPLE_ID,
          actionLabel: "Sell Apple for §5",
          trigger: "queue_idle",
          usedLlm: true,
          absTicks: 100,
        },
      ])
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
          eventId: `${current.requestId}:1`,
          dispatchId: nextId,
          source: "act",
          actionId: CLAIM_REWARD_ID,
          actionLabel: "Claim Reward",
          trigger: "body_result",
          usedLlm: true,
          causedBy: FIRST_TOOL_ID,
          absTicks: 100,
        },
        null
      )
    ).toEqual(terminal)
    expect(await pendingSnapshot(current.requestId)).toMatchObject({
      state_json: null,
      version: 1,
      claim_token: null,
    })
    await expect(
      claimParkedTurn(db, current.requestId, current.userId, result)
    ).resolves.toEqual({ kind: "replay", outcome: terminal })
    expect(await parkedReceipt(db, claimed.claim)).toEqual(terminal)

    const journals = (await db.execute(sql`
      SELECT dispatch_id, status FROM sim.decision_log
      WHERE scope = ${scopeKey(fence.scope)}
      ORDER BY id`)) as { dispatch_id: string; status: string | null }[]
    expect(journals).toEqual([{ dispatch_id: FIRST_TOOL_ID, status: "acted" }])
  })

  it("retains superseded pending rows until a Sim status transition collects them", async () => {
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
      SELECT request_id FROM sim.pending
      WHERE player_id = ${playerId} AND sim_id = '1'
      ORDER BY request_id`)) as { request_id: string }[]
    expect(new Set(beforePause.map((row) => row.request_id))).toEqual(
      new Set([old.requestId, current.requestId])
    )

    await setSimStatus(db, userId, { playerId, simId: "1" }, "paused")
    const afterPause = await db.execute(sql`
      SELECT request_id FROM sim.pending
      WHERE player_id = ${playerId} AND sim_id = '1'`)
    expect(afterPause).toHaveLength(0)
    await expect(
      claimParkedTurn(db, current.requestId, current.userId, actedResult())
    ).resolves.toEqual({ kind: "absent" })
  })
})
