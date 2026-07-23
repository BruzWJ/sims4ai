import type { AvailableActions } from '../actions'
import type { ActionHealth } from '../action-descriptor'
import type { GameEvent } from '../decide'
import type { DynamicAction } from '../dynamic-actions'
import type { LifeAction } from '../life-actions'
import type { SimContext } from '../wire'

export const READY_ACTION_HEALTH = {
  dynamic: { status: 'ready', reasons: [] },
  life: { status: 'ready', reasons: [] },
} satisfies { dynamic: ActionHealth; life: ActionHealth }

export const EAT: DynamicAction = {
  id: '1'.repeat(64), label: 'Eat Leftovers', target: 'Fridge',
  category: 'object', commodities: ['hunger'],
}

export const NAP: DynamicAction = {
  id: '2'.repeat(64), label: 'Nap', target: 'Bed',
  category: 'object', commodities: ['energy'],
}

export const SELL_APPLE: LifeAction = {
  id: '3'.repeat(64),
  label: 'Sell Apple for §5', target: 'Inventory',
  category: 'inventory',
}

export const CLAIM_REWARD: LifeAction = {
  id: '4'.repeat(64),
  label: 'Claim Energized Potion', target: 'Rewards',
  category: 'rewards',
}

export function availableActions(
  dynamic: DynamicAction[] = [EAT],
  life: LifeAction[] = [],
): AvailableActions {
  return {
    dynamic: {
      entries: structuredClone(dynamic),
      health: structuredClone(READY_ACTION_HEALTH.dynamic),
    },
    life: {
      entries: structuredClone(life),
      health: structuredClone(READY_ACTION_HEALTH.life),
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
        required_members: ['BuffBeganEvent'],
        registered_members: ['BuffBeganEvent'],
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

export function gameEvent(over: Record<string, unknown> = {}): GameEvent {
  const value: Record<string, unknown> = {
    ...structuredClone(GAME_EVENT),
    ...over,
    sim_context: simContext(record(over['sim_context'])),
  }
  const scope = record(value['scope'])
  if (scope['sim_id'] === '0') {
    delete value['capture_session_id']
    delete value['capture_sequence']
  }
  return value as unknown as GameEvent
}
