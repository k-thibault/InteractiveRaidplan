import { distance } from '../geometry/Vector2';
import { isFacingTowards, isFacingAway, readFacing } from '../geometry/Facing';
import type { Entity } from '../entities/Entity';
import type { Player, PlayerRole } from '../entities/Player';
import type { Random } from '../simulation/Random';
import type { GameState } from '../simulation/GameState';
import type { EntityReference } from '../bots/PositionTarget';

/** An entity id, or a fixed world point, to test facing against. */
export type FacingSource = string | { x: number; y: number };

export type PlayerSelector =
  | { type: 'all' }
  | { type: 'role'; role: PlayerRole }
  | { type: 'role_any'; roles: PlayerRole[] }
  /** `from` restricts the pool before picking, e.g. to exclude players who already have a status. */
  | { type: 'random'; count: number; role?: PlayerRole; roles?: PlayerRole[]; from?: PlayerSelector }
  /** The closest alive players to `source`, nearest first. `role`/`roles` filter before ranking. */
  | { type: 'nearest'; source: string; count?: number; role?: PlayerRole; roles?: PlayerRole[] }
  | { type: 'with_status'; status: string }
  | { type: 'without_status'; status: string }
  | { type: 'below_full_health' }
  | { type: 'stationary' }
  | { type: 'mechanical_role'; role: string }
  /** Specific players by id. */
  | { type: 'players'; ids: string[] }
  /** Players captured into a named runtime group. */
  | { type: 'from_group'; group: string }
  /** Players facing towards or away from a source within the given tolerance. */
  | { type: 'facing'; source: FacingSource; mode: 'towards' | 'away'; tolerance?: number }
  /** Players at a tether end; filters follow passes. */
  | { type: 'tethered'; tether?: string; source?: string; end?: 'target' | 'source' | 'either' }
  /** Whoever last held `source`'s tether, even once it has ended; `fallback` applies if they are gone or dead. */
  | { type: 'last_tether_target'; source: string; fallback?: PlayerSelector }
  | { type: 'and'; selectors: PlayerSelector[] }
  | { type: 'or'; selectors: PlayerSelector[] };

export function findEntity(state: GameState, id: string): Entity | undefined {
  return [...state.players, ...state.enemies].find((entity) => entity.id === id);
}

/** Role references match the first living player; id references match any entity. */
export function resolveEntityReference(reference: EntityReference, state: GameState): Entity | undefined {
  if (reference.type === 'id') return findEntity(state, reference.id);
  if (reference.type === 'tether_target') {
    const tether = state.tethers.find((entry) => entry.sourceId === reference.source);
    return tether ? state.players.find((player) => player.id === tether.targetId && player.alive) : undefined;
  }
  if (reference.type === 'gameplay_role') return state.players.find((player) => player.role === reference.role && player.alive);
  // These name something relative to the acting player, so only position rules can resolve them.
  if (reference.type === 'own_tether_source' || reference.type === 'own_tether_target' || reference.type === 'self') return undefined;
  return state.players.find((player) => player.mechanicalRoles.includes(reference.role) && player.alive);
}

export function selectPlayers(selector: PlayerSelector, state: GameState, random: Random): Player[] {
  let players = state.players.filter((player) => player.alive);
  if (selector.type === 'all') return players;
  if (selector.type === 'role') return players.filter((player) => player.role === selector.role);
  if (selector.type === 'role_any') return players.filter((player) => selector.roles.includes(player.role));
  if (selector.type === 'with_status') return players.filter((player) => player.statuses.some((status) => status.definitionId === selector.status));
  if (selector.type === 'stationary') return players.filter((player) => !player.moving);
  if (selector.type === 'without_status') return players.filter((player) => !player.statuses.some((status) => status.definitionId === selector.status));
  if (selector.type === 'below_full_health') return players.filter((player) => player.health < (player.maxHealth ?? player.health));
  if (selector.type === 'mechanical_role') return players.filter((player) => player.mechanicalRoles.includes(selector.role));
  if (selector.type === 'players') return players.filter((player) => selector.ids.includes(player.id));
  if (selector.type === 'from_group') {
    const ids = new Set((state.groups?.[selector.group] ?? []).map((entry) => entry.id));
    return players.filter((player) => ids.has(player.id));
  }
  if (selector.type === 'facing') {
    const point = typeof selector.source === 'string' ? findEntity(state, selector.source)?.position : selector.source;
    if (!point) return [];
    const test = selector.mode === 'towards' ? isFacingTowards : isFacingAway;
    return players.filter((player) => test(player.position, readFacing(state, player), point, selector.tolerance));
  }
  if (selector.type === 'tethered') {
    const ends = new Set<string>();
    for (const tether of state.tethers) {
      if (selector.tether !== undefined && tether.tag !== selector.tether) continue;
      if (selector.source !== undefined && tether.sourceId !== selector.source) continue;
      if (selector.end !== 'source') ends.add(tether.targetId);
      if (selector.end === 'source' || selector.end === 'either') ends.add(tether.sourceId);
    }
    return players.filter((player) => ends.has(player.id));
  }
  if (selector.type === 'last_tether_target') {
    const holder = players.find((player) => player.id === state.lastTetherTargets[selector.source]);
    if (holder) return [holder];
    return selector.fallback ? selectPlayers(selector.fallback, state, random) : [];
  }
  if (selector.type === 'and') {
    return players.filter((player) => selector.selectors.every((child) => selectPlayers(child, state, random).some((candidate) => candidate.id === player.id)));
  }
  if (selector.type === 'or') {
    const ids = new Set(selector.selectors.flatMap((child) => selectPlayers(child, state, random).map((candidate) => candidate.id)));
    return players.filter((player) => ids.has(player.id));
  }
  if (selector.type === 'random') {
    if (selector.role) players = players.filter((player) => player.role === selector.role);
    if (selector.roles) players = players.filter((player) => selector.roles!.includes(player.role));
    if (selector.from) {
      const pool = new Set(selectPlayers(selector.from, state, random).map((player) => player.id));
      players = players.filter((player) => pool.has(player.id));
    }
    return random.shuffle(players).slice(0, selector.count);
  }
  if (selector.role) players = players.filter((player) => player.role === selector.role);
  if (selector.roles) players = players.filter((player) => selector.roles!.includes(player.role));
  const source = findEntity(state, selector.source);
  return source ? players.sort((a, b) => distance(a.position, source.position) - distance(b.position, source.position)).slice(0, selector.count ?? 1) : [];
}
