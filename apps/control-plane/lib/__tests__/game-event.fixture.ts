import { type AvailableActions } from '../actions'
import type { ActionHealth } from '../action-descriptor'
import type { OperationalGameEvent } from '../decide'
import type { DynamicAction } from '../dynamic-actions'
import type { DialogAction } from '../dialog-actions'
import type { SimContext } from '../wire'

const READY_ACTION_HEALTH = {
  dialog: { status: 'ready', reasons: [] },
  dynamic: { status: 'ready', reasons: [] },
} satisfies { dialog: ActionHealth; dynamic: ActionHealth }

export const EAT: DynamicAction = {
  id: '1'.repeat(64), label: 'Eat Leftovers', target: 'Fridge',
  source: 'here', category: 'object', commodities: ['hunger'],
}

export const NAP: DynamicAction = {
  id: '2'.repeat(64), label: 'Nap', target: 'Bed',
  source: 'here', category: 'object', commodities: ['energy'],
}

/**
 * Things the Sim is carrying. These used to be SYNTHETIC "life" descriptors that no engine test
 * ever saw; a real inventory affordance arrives through `carrying` like anything else, which is
 * why they are ordinary dynamic actions now.
 */
export const SELL_APPLE: DynamicAction = {
  id: '3'.repeat(64), label: 'Sell Apple', target: 'Apple',
  source: 'carrying', category: 'object', commodities: [],
}

export const CLAIM_REWARD: DynamicAction = {
  id: '4'.repeat(64), label: 'Drink Energized Potion', target: 'Potion',
  source: 'carrying', category: 'object', commodities: ['energy'],
}


/**
 * Answer the way the model has to: find the line that label is on, and copy back the pair it reads.
 *
 * A test that hardcodes an opaque id is answering a menu nobody was shown. References are scoped to
 * the SCREENED menu and positional within it, so reading one off the prompt the harness actually
 * generated is the only faithful way to ask for something — and it throws rather than quietly
 * asking for nothing when the label is not on offer.
 */

/**
 * What a model that read the TOOL sends back — resolved against the enum it was actually offered.
 *
 * This used to regex a `[a3] Eat Leftovers — Fridge` line out of the prompt text, because that is
 * where the menu lived. It lives in the tool schema now, so reading it from anywhere else would
 * let a test name something the model was never offered. Naming one that is not on the enum
 * throws here rather than quietly producing a call the gate then rejects for the wrong reason.
 */
export function actCall(
  options: { tools?: unknown }, label: string, reason: string,
): { name: string; args: { doing: string; reason: string } } {
  const offered = (Array.isArray(options.tools) ? options.tools : []).flatMap((tool) => {
    const act = tool as { name?: string; parameters?: { properties?: { doing?: { enum?: string[] } } } }
    return act.name === 'act' ? act.parameters?.properties?.doing?.enum ?? [] : []
  })
  const doing = offered.find((words) => words === label || words.startsWith(`${label} — `))
  if (doing === undefined) {
    throw new Error(`"${label}" is not on the menu it was given: ${JSON.stringify(offered)}`)
  }
  return { name: 'act', args: { doing, reason } }
}

export function availableActions(
  dynamic: DynamicAction[] = [EAT],
  dialog: DialogAction[] = [],
): AvailableActions {
  return {
    // A standing window is EXCLUSIVE, so a fixture carrying dialog entries should carry empty
    // ones for the other two — the mod cannot offer both.
    dialog: {
      entries: structuredClone(dialog),
      health: structuredClone(READY_ACTION_HEALTH.dialog),
    },
    dynamic: {
      entries: structuredClone(dynamic),
      health: structuredClone(READY_ACTION_HEALTH.dynamic),
    },

  }
}

export const CAPTURE_SESSION_ID = '00000000-0000-4000-8000-000000000501'
export const CAPTURE_SEQUENCE = '1'

export const SIM_CONTEXT: SimContext = {
  sim_name: 'Bella', sim_id: '1', age: 'Age.TEEN',
  mood: { name: 'Fine', intensity: 0 },
  needs: { hunger: 60, energy: 60 }, traits: [],
  aspiration: null, aspiration_reward_points: 0, aspiration_options: [],
  preferences: { likes: [], dislikes: [] }, skills: {}, relationships: [], career: null,
  inventory: [], location: { current: 'area 1', map: [] }, calendar: [], weather: null,
  clubs: [], current_action: 'Idle', queued_actions: [], on_lot: true, is_idle: true,
  at_work: false, serviced_commodities: [],
  world: {
    day: 3, sim_time: '09:00', abs_ticks: 42, game_speed: 1,
    build_mode: false, household_funds: 20_000,
  },
}

/** Literal request shape emitted by the current in-game mod. */
export const GAME_EVENT = {
  event_id: '00000000-0000-4000-8000-000000000401', type: 'queue_idle',
  scope: { player_id: 'player-00000000000000000000000000000001', sim_id: '1' },
  control_epoch: 0,
  capture_session_id: CAPTURE_SESSION_ID,
  capture_sequence: CAPTURE_SEQUENCE,
  ts: 1_700_000_000, urgent: false, payload: {}, sim_context: SIM_CONTEXT,
  available_actions: availableActions(),
  mod_health: {
    zone_generation: 1,
    active: true,
    healthy: true,
    components: {
      world_hook: { installed: true, healthy: true, errors: [] },
      state_bus: {
        zone_generation: 1,
        installed: true,
        healthy: true,
        subscribed_members: ['BuffBeganEvent'],
        missing_members: [],
        counters: { handled: 0, emitted: 0, filtered: 0 },
        errors: [],
      },
      heartbeat: { installed: true, healthy: true, errors: [] },
    },
    player_identity: {
      healthy: true,
      source: 'account_id',
      path: 'client.account.id',
      error: null,
    },
    errors: [],
  },
} as const

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}

export function simContext(over: Record<string, unknown> = {}): SimContext {
  return {
    ...structuredClone(SIM_CONTEXT),
    ...over,
    world: { ...SIM_CONTEXT.world, ...record(over['world']) },
  } as unknown as SimContext
}

export function gameEvent(over: Record<string, unknown> = {}): OperationalGameEvent {
  return {
    ...structuredClone(GAME_EVENT),
    ...over,
    sim_context: simContext(record(over['sim_context'])),
  } as unknown as OperationalGameEvent
}
