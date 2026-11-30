import type { Vector2, PositionValue } from '../geometry/Vector2';
import type { PlayerSelector } from './Selector';
import type { GraphicAnchor } from './Graphic';
import type { EnemyTemplate } from '../entities/Enemy';
import type { CastFacing } from './Cast';
import type { KnockParams } from './Knock';
import type { FollowInput } from '../bots/FollowManager';
import type { SpawnTetherEffect, RemoveTetherEffect } from './Tether';

export type DamageType = 'physical' | 'magical' | 'dark' | 'fire' | 'ice' | 'water' | 'wind' | 'earth' | 'poison' | 'void';
export interface DamageDefinition {
  amount: number; type: DamageType; fatal?: boolean;
  /** Ignores invulnerable and undying statuses, e.g. for enrage damage. */
  bypassImmunity?: boolean;
}
/** `source` targets the effect source; `inside_others` excludes an area's anchor. */
/** In tether hooks, `tethered` and `tether_source` target the current holder and source. */
/** In proximity hooks, `proximity_target` is the player who triggered it. */
/** In a cast's effects, `cast_target` is the player the cast locked onto. */
export type EffectTarget = 'inside' | 'inside_others' | 'outside' | 'all' | 'source' | 'tethered' | 'tether_source' | 'proximity_target' | 'cast_target' | PlayerSelector;
export interface HealEffect { type: 'heal'; target: EffectTarget; amount?: number; full?: boolean; }
export interface DamageEffect { type: 'damage'; target: EffectTarget; damage: DamageDefinition; }
export interface ApplyStatusEffect {
  type: 'apply_status'; target?: EffectTarget; duration?: number; stacks?: number;
  /** Applies to this one entity (e.g. an enemy) instead of the selected players. */
  targetEntity?: string;
  /** Fixed status id. Mutually exclusive with `statusChoices`. */
  status?: string;
  /** Rolled independently for each target when the effect executes. */
  statusChoices?: string[];
  replayId?: string;
}
export interface RemoveStatusEffect { type: 'remove_status'; target: EffectTarget; status: string; stacks?: number; }
export interface StartCastEffect {
  type: 'start_cast'; source?: string; mechanic?: string; facing?: CastFacing; 
  /** Pins the `facing` target id to a replay record. */ 
  replayId?: string;
  /** Fixed cast id. Mutually exclusive with `castChoices`. */
  cast?: string;
  /** Rolled fresh, independently, the moment this effect executes */
  castChoices?: string[];
  /** Values for the cast's effects, read there as `$castParams.<name>`. */
  params?: Record<string, number>;
}
/** Forced movement that suspends regular movement until it finishes. Ignores roots and stuns. */
export interface KnockEffect extends KnockParams { type: 'knock'; target: EffectTarget; }
/** Starts follow mode on `source` (the effect's source entity when unset). */
export interface StartFollowEffect extends FollowInput { type: 'start_follow'; source?: string; }
/** Ends follow mode on `source` (the effect's source entity when unset). */
export interface StopFollowEffect { type: 'stop_follow'; source?: string; }
/** Counts toward the named batch; see `BatchDefinition`. The effect's source is remembered as `$batchSources`. */
export interface AddToBatchEffect { type: 'add_to_batch'; batch: string; }
/** Collects calls over a window, then runs effects with `$batchCount` and `$batchSources` (who made each call). */
export interface BatchDefinition {
  window?: number;
  /** Most calls one batch takes. Further calls carry into a new batch; unlimited when omitted. */
  maxCount?: number;
  /** When a carried-over batch's window starts: once the batch before it resolves (`queue`, the default) or as soon as it is created. */
  overflow?: 'queue' | 'immediate';
  effects: EffectDefinition[];
}
export interface RecalculateRolesEffect { type: 'recalculate_roles'; group?: string; params?: Record<string, number>; }
export interface RecalculatePositionsEffect { type: 'recalculate_positions'; group?: string; params?: Record<string, number>; }
/** Re-matches facing rules for every player and enemy against the `facing` definitions. */
export interface RecalculateFacingEffect { type: 'recalculate_facing'; group?: string; }
/** Changes which enemy the targeted players focus, and/or whether they follow it when they have no position rule. */
export interface SetFocusEffect { type: 'set_focus'; target: EffectTarget; /** Enemy id to focus. Omit to keep the current focus. */ enemy?: string; /** Turns following of the focused enemy on or off. Omit to keep it. */ follow?: boolean; }
export interface SetMechanicEffect { type: 'set_mechanic'; mechanic: string; }
export interface AreaDefinition {
  shape: 'circle' | 'cone' | 'half_room' | 'donut' | 'line';
  /** Outer donut radius or line length from its anchor. */
  radius: number;
  /** Full line width. */
  width?: number;
  /** Donut hole radius, or for a line the distance from its anchor at which it starts. */
  innerRadius?: number;
  angle?: number;
  /** Anchor entity when `position` is unset; `$castTarget` is also valid. */
  source?: string;
  /** Spawn-time targeting mode; `cast_*` reuses the locked cast target. */
  direction?: 'front' | 'back' | 'nearest_player' | 'random_player' | 'cast_direction' | 'cast_target' | 'facing';
  rotationOffset?: number;
  /** Id of an entity the area points at from its origin, taking precedence over `direction`. */
  aimAt?: string;
  /** Enables replay-safe resolution for nearest/random player direction picks. */
  replayableDirection?: boolean;
  side?: 'north' | 'south';
  element?: DamageType;
  mechanic?: string;
  /** Excludes the source entity from area resolution. */
  excludeSource?: boolean;
  /** Optional named telegraph fill style. */
  telegraphStyle?: string;
  telegraphDuration: number;
  duration: number;
  resolution: AreaResolutionRule[];
  telegraphColor?: string; executionColor?: string; label?: string;
  tags?: string[];
}
export interface SpawnAreaEffect extends Partial<AreaDefinition> {
  type: 'spawn_area';
  area?: string;
  areaGroup?: string;
  source?: string;
  position?: PositionValue;
  /** Instance-level replay id - see `AreaDefinition.replayableDirection`. */
  replayId?: string;
}
export interface AssignDistributionEffect { type: 'assign_distribution'; distribution: string; target: 'participants'; effect: ApplyStatusAssignment; /** Pins each participant's assigned value to a replay record. */ replayId?: string; }
export interface ApplyStatusAssignment { type: 'apply_status'; status: string; duration?: number; }
/** Randomly pairs a status list with the selected players. */
export interface DistributeStatusesEffect {
  type: 'distribute_statuses';
  target: EffectTarget;
  statuses: string[];
  duration?: number;
  /** Pins the whole player-to-status pairing to a replay record. */
  replayId?: string;
}
/** Shows a resource-backed graphic for a limited duration. */
export interface ShowGraphicEffect { type: 'show_graphic'; image: string; anchor?: GraphicAnchor; radius?: number; duration: number; }
/** Runs nested effects after a delay. */
export interface DelayedEffectsEffect { type: 'delayed_effects'; delay: number; effects: EffectDefinition[]; }

/** Stores the currently selected players for later reuse. */
export interface SelectGroupEffect { type: 'select_group'; name: string; selector: PlayerSelector; replayId?: string; }
/** Stores a random subset of a saved group. */
export interface SelectGroupSubsetEffect { type: 'select_group_subset'; from: string; name: string; count: number; replayId?: string; }
/** Runs nested effects once per member of a saved group. */
export interface ForEachGroupEffect { type: 'for_each_group'; group: string; effects: EffectDefinition[]; }
/** Creates a temporary enemy instance. */
export interface SpawnEnemyEffect extends Partial<EnemyTemplate> {
  type: 'spawn_enemy';
  /** Fixed id so later selectors and effects can refer to this enemy. */
  enemyId?: string;
  /** Name of a reusable template in `encounter.enemyTemplates`. */
  enemy?: string;
  position: PositionValue;
  expiresAfter?: number;
  addToGroup?: string;
}
/** Removes a temporary enemy and cancels its active casts. */
export interface RemoveEnemyEffect { type: 'remove_enemy'; id: string; }

export type EffectDefinition = HealEffect | DamageEffect | ApplyStatusEffect | RemoveStatusEffect | KnockEffect | StartFollowEffect | StopFollowEffect | AddToBatchEffect | StartCastEffect | RecalculateRolesEffect | RecalculatePositionsEffect | RecalculateFacingEffect | SetFocusEffect | SetMechanicEffect | SpawnAreaEffect | AssignDistributionEffect | DistributeStatusesEffect | ShowGraphicEffect | DelayedEffectsEffect | SelectGroupEffect | SelectGroupSubsetEffect | ForEachGroupEffect | SpawnEnemyEffect | RemoveEnemyEffect | SpawnTetherEffect | RemoveTetherEffect;
export interface AreaCondition { type: 'player_count'; min?: number; max?: number; }
export interface AreaResolutionRule { condition: AreaCondition; effects: EffectDefinition[]; }
export interface BaseAreaEffect {
  id: string; position: Vector2; rotation: number; createdAt: number; telegraphDuration: number; duration: number;
  radius: number; element?: DamageType; mechanic?: string; resolution?: AreaResolutionRule[]; resolvedAt?: number;
  telegraphColor?: string; executionColor?: string; label?: string; tags?: string[]; sourceId?: string; excludeSource?: boolean; telegraphStyle?: string; areaGroup?: string;
}
export interface CircleArea extends BaseAreaEffect { shape: 'circle'; }
export interface ConeArea extends BaseAreaEffect { shape: 'cone'; angle: number; }
export interface HalfRoomArea extends BaseAreaEffect { shape: 'half_room'; side: 'north' | 'south'; }
export interface DonutArea extends BaseAreaEffect { shape: 'donut'; innerRadius: number; }
/** A rectangle starting at `position`, `radius` long along `rotation` and `width` wide. */
export interface LineArea extends BaseAreaEffect { shape: 'line'; width: number; innerRadius: number; }
export type AreaEffect = CircleArea | ConeArea | HalfRoomArea | DonutArea | LineArea;
