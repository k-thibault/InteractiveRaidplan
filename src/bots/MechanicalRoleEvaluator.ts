import type { Player } from '../entities/Player';
import type { GameState } from '../simulation/GameState';
import type { FacingSource } from '../mechanics/Selector';
import { isFacingTowards, isFacingAway, readFacing } from '../geometry/Facing';
import { findEntity } from '../mechanics/Selector';

export type Condition =
  | { type: 'has_status'; status: string }
  | { type: 'not_has_status'; status: string }
  | { type: 'gameplay_role'; role: Player['role'] }
  /** This exact player, for one-off assignments (e.g. a designated bait). */
  | { type: 'player_id'; id: string }
  | { type: 'damage_position'; position: NonNullable<Player['damagePosition']> }
  | { type: 'team'; team: NonNullable<Player['team']> }
  | { type: 'mechanical_role'; role: string }
  | { type: 'mechanic'; mechanic: string }
  | { type: 'active_cast'; cast: string; source?: string }
  /** True for the player an active cast of this type is locked onto. */
  | { type: 'cast_target'; cast: string }
  | { type: 'active_area'; mechanic?: string; element?: string }
  /** True if this player's current facing points towards/away from `source`. See `PlayerSelector`'s `facing` type. */
  | { type: 'facing'; source: FacingSource; mode: 'towards' | 'away'; tolerance?: number }
  | { type: 'and'; conditions: ConditionExpression[] }
  | { type: 'or'; conditions: ConditionExpression[] }
  | { type: 'not'; condition: ConditionExpression }
  | { type: 'player_condition'; player: PlayerReference; condition: ConditionExpression }
  | { type: 'flex_conflict_loser'; pairRole: string; statuses: string[] }
  /** Matches a tether source by numeric rank; negative ranks count from the end. */
  | { type: 'tether_source_rank'; source: string; rank: number }
  /** Selects a living role holder by priority order; calculate the role in an earlier group. */
  | { type: 'ranked'; role: string; order: string[]; rank?: number }
  /** Matches up to `count` living players in `order` who satisfy `among`. */
  | { type: 'first_in_order'; order: string[]; among?: ConditionExpression; count: number | string };

/** A role ending in `*` matches any held role with that prefix, e.g. `orb-*`. */
function hasRole(player: Player, role: string): boolean {
  return role.endsWith('*') ? player.mechanicalRoles.some((held) => held.startsWith(role.slice(0, -1))) : player.mechanicalRoles.includes(role);
}

export type ConditionExpression = Condition | ConditionExpression[];
export interface RoleChange { playerId: string; added: string[]; removed: string[]; }

export type MechanicalRoleGroup = Record<string, ConditionExpression>;
export type MechanicalRoleDefinitions = Record<string, MechanicalRoleGroup>;

export type PlayerReference =
  | { type: 'self' }
  | { type: 'mechanical_role'; role: string }
  | { type: 'gameplay_role'; role: Player['role'] }
  | { type: 'id'; id: string }
  | { type: 'team_partner' };

export class MechanicalRoleEvaluator {
  private readonly definitions: MechanicalRoleDefinitions;

  private readonly resolveValue: <T>(value: T) => T;

  private params?: Record<string, number>;

  /** `resolveValue` expands random-group references, e.g. a `has_status` whose status is rolled per attempt. */
  constructor(definitions: MechanicalRoleDefinitions = {}, resolveValue: <T>(value: T) => T = (value) => value) {
    this.definitions = definitions;
    this.resolveValue = resolveValue;
  }

  recalculate(state: GameState, group?: string, params?: Record<string, number>): RoleChange[] {
    this.params = params;
    try { return this.recalculateGroups(state, group); } finally { this.params = undefined; }
  }

  private recalculateGroups(state: GameState, group?: string): RoleChange[] {
    const definition = group ? this.definitions[group] : undefined;
    const groups = definition ? [definition] : Object.values(this.definitions);
    const roleKeys = new Set(groups.flatMap((current) => Object.keys(current)));
    const assignments = new Map<string, string[]>();

    for (const player of state.players) {
      const roles = groups
        .flatMap((current) => Object.entries(current))
        .filter(([, condition]) => this.matches(condition, player, state))
        .map(([role]) => role);
      assignments.set(player.id, roles);
    }
    const changes: RoleChange[] = [];
    for (const player of state.players) {
      const kept = player.mechanicalRoles.filter((role) => !roleKeys.has(role));
      const next = [...kept, ...(assignments.get(player.id) ?? [])];
      const added = next.filter((role) => !player.mechanicalRoles.includes(role));
      const removed = player.mechanicalRoles.filter((role) => !next.includes(role));
      if (added.length || removed.length) changes.push({ playerId: player.id, added, removed });
      player.mechanicalRoles = next;
    }
    return changes;
  }

  evaluate(condition: ConditionExpression, player: Player, state: GameState): boolean {
    return this.matches(condition, player, state);
  }

  private matches(condition: ConditionExpression, player: Player, state: GameState): boolean {
    if (Array.isArray(condition)) return condition.every((child) => this.matches(child, player, state));

    switch (condition.type) {
      case 'has_status': return player.statuses.some((status) => status.definitionId === this.resolveValue(condition.status));
      case 'not_has_status': return !player.statuses.some((status) => status.definitionId === this.resolveValue(condition.status));
      case 'gameplay_role': return player.role === condition.role;
      case 'player_id': return player.id === condition.id;
      case 'damage_position': return player.damagePosition === condition.position;
      case 'team': return player.team === condition.team;
      case 'mechanical_role': return hasRole(player, condition.role);
      case 'mechanic': return state.currentMechanic === condition.mechanic;
      case 'active_cast': return state.casts.some((cast) => cast.definitionId === condition.cast && (!condition.source || cast.sourceId === condition.source));
      case 'cast_target': return state.casts.some((cast) => cast.definitionId === condition.cast && cast.targetId === player.id);
      case 'active_area': return state.effects.some((effect) =>
        effect.resolvedAt === undefined &&
        (condition.mechanic === undefined || effect.mechanic === condition.mechanic) &&
        (condition.element === undefined || effect.element === condition.element));
      case 'facing': {
        const point = typeof condition.source === 'string' ? findEntity(state, condition.source)?.position : condition.source;
        if (!point) return false;
        const test = condition.mode === 'towards' ? isFacingTowards : isFacingAway;
        return test(player.position, readFacing(state, player), point, condition.tolerance);
      }
      case 'and': return condition.conditions.every((child) => this.matches(child, player, state));
      case 'or': return condition.conditions.some((child) => this.matches(child, player, state));
      case 'not': return !this.matches(condition.condition, player, state);
      case 'player_condition':
        return state.players.some((candidate) =>
          this.matchesReference(candidate, condition.player, player) &&
          this.matches(condition.condition, candidate, state));
      case 'ranked': {
        const rankOf = (candidate: Player) => { const index = condition.order.indexOf(candidate.id); return index === -1 ? condition.order.length : index; };
        const holders = state.players
          .filter((candidate) => candidate.alive && candidate.mechanicalRoles.includes(condition.role))
          .sort((a, b) => rankOf(a) - rankOf(b));
        return holders.indexOf(player) === (condition.rank ?? 0);
      }
      case 'first_in_order': {
        const count = typeof condition.count === 'string' ? this.params?.[condition.count.replace(/^\$/, '')] ?? 0 : condition.count;
        const orderOf = (candidate: Player) => condition.order.findIndex((role) => candidate.mechanicalRoles.includes(role));
        const first = state.players
          .filter((candidate) => candidate.alive && orderOf(candidate) !== -1 && (!condition.among || this.matches(condition.among, candidate, state)))
          .sort((a, b) => orderOf(a) - orderOf(b))
          .slice(0, count);
        return first.includes(player);
      }
      case 'tether_source_rank': {
        const sources = [...new Set(state.tethers.map((tether) => tether.sourceId))]
          .filter((id) => state.casts.some((cast) => cast.sourceId === id))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        return sources.at(condition.rank) === condition.source;
      }
      case 'flex_conflict_loser': {
        const requiredRoles = Array.isArray(condition.pairRole) ? condition.pairRole : [condition.pairRole];
        if (!requiredRoles.every((role) => player.mechanicalRoles.includes(role))) return false;
        const relevantStatuses = new Set(
          player.statuses
            .map((status) => status.definitionId)
            .filter((statusId) => condition.statuses.includes(statusId))
        );
        if (relevantStatuses.size === 0) return false;
        const partner = state.players.find((candidate) =>
          candidate.id !== player.id &&
          requiredRoles.every((role) => candidate.mechanicalRoles.includes(role)) &&
          candidate.statuses.some((status) => relevantStatuses.has(status.definitionId)));
        if (!partner) return false;
        return (player.flexPriority ?? 0) < (partner.flexPriority ?? 0);
      }
    }
  }

  private matchesReference(player: Player, reference: PlayerReference, owner?: Player): boolean {
    if (reference.type === 'self') return owner ? player.id === owner.id : true;
    if (reference.type === 'id') return player.id === reference.id;
    if (reference.type === 'gameplay_role') return player.role === reference.role;
    if (reference.type === 'team_partner') return !!owner?.team && player.team === owner.team && player.id !== owner.id;
    return player.mechanicalRoles.includes(reference.role);
  }
}
