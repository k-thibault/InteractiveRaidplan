import type { GameState } from '../simulation/GameState';
import type { LogEntry } from '../simulation/Log';
import type { Random } from '../simulation/Random';
import { findEntity, selectPlayers } from './Selector';
import type { PlayerSelector } from './Selector';
import type { EncounterEvent, SpawnAreaEvent, ShowGraphicEvent, SpawnEnemyEvent, SelectGroupEvent, SelectGroupSubsetEvent, ForEachGroupEvent } from './Event';
import type { AreaEffect, EffectDefinition, EffectTarget, DamageDefinition, SpawnAreaEffect, AreaDefinition, SpawnEnemyEffect, BatchDefinition } from './Effect';
import { DamageResolver } from './DamageResolver';
import type { StatusDefinition, StatusInstance } from '../entities/Status';
import type { Enemy, EnemyTemplate } from '../entities/Enemy';
import type { RandomContext } from '../simulation/RandomContext';
import type { ApplyStatusAssignment, DistributeStatusesEffect } from './Effect';
import type { GraphicAnchor } from './Graphic';
import { statusDisplayName } from '../util/format';
import type { CastDefinition, CastFacing } from './Cast';
import { distance as pointDistance, resolvePositionValue, isTowardsPosition, isPolarPosition, isEntityPosition, fromPolar, normalize, subtract, toPolarAngle } from '../geometry/Vector2';
import type { PositionValue, Vector2 } from '../geometry/Vector2';
import { DEFAULT_FACING, readFacing } from '../geometry/Facing';
import { DEFAULT_KNOCK_DURATION, facingKnockScale } from './Knock';
import type { KnockDirection, KnockParams } from './Knock';
import type { FollowInput } from '../bots/FollowManager';
import type { Player } from '../entities/Player';
import type { Entity } from '../entities/Entity';
import { distanceToArenaEdge, isInsideArena } from '../geometry/Arena';
import { TetherManager } from './TetherManager';
import type { TetherDefinition, TetherSpawnOptions } from './Tether';

/** Grace period in ms for batches that don't set `window`. */
const DEFAULT_BATCH_WINDOW = 500;
/** `$role{name}` in shotcall text. */
const ROLE_REFERENCE = /\$role\{([\w-]+)\}/g;

/** Carries the cast's locked target/direction into nested effects. */
interface EffectContext {
  direction?: number;
  targetId?: string;
  /** Where the cast's target stood when the cast began. */
  targetPosition?: Vector2;
  /** Set while an area's resolution effects run: its center and the entity it is anchored to. */
  area?: { position: Vector2; sourceId?: string; /** Name used to attribute deaths caused by this area. */ label?: string };
  /** Set while a tether hook's effects run: the two ends, for the `tethered` / `tether_source` targets. */
  tether?: { sourceId: string; targetId: string };
  /** Set while a proximity status's effects run: the holder and the player who came near. */
  proximity?: { sourceId: string; targetId: string };
  /** The `params` the cast was started with, read as `$castParams.<name>`. */
  params?: Record<string, number>;
}

/** Anything that carries statuses. */
type StatusHolder = Player | Enemy;

export class MechanicExecutor {
  /** Names the status whose effects are running, so damage dealt by a status can be attributed to it. */
  private causeOverride?: string;
  private readonly state: GameState;
  private readonly random: Random;
  private readonly damageResolver: DamageResolver;
  private readonly randomContext: RandomContext;
  private readonly statusDefinitions: Map<string, StatusDefinition>;
  private readonly castDefinitions: Record<string, CastDefinition>;
  private readonly areaDefinitions: Record<string, AreaDefinition>;
  private readonly enemyTemplates: Record<string, EnemyTemplate>;
  private readonly recalculateRoles: (group?: string, params?: Record<string, number>) => void;
  private readonly recalculatePositions: (group?: string, params?: Record<string, number>) => void;
  private readonly recalculateFacing: (group?: string) => void;
  private readonly batchDefinitions: Record<string, BatchDefinition>;
  /** Batches whose window is open, keyed by name, oldest first. Only the last one still takes new calls. */
  private readonly openBatches = new Map<string, { count: number; sources: string[]; closesAt: number }[]>();
  private readonly hasProximityStatuses: boolean;
  private readonly pendingEffects: { executeAt: number; effects: EffectDefinition[]; inside: Set<string>; sourceId: string; sourceName?: string; cast?: EffectContext }[] = [];
  /** Stores the outcomes of replayable rolls, keyed by `replayId`. */
  private readonly replayOutcomes: Map<string, Record<string, unknown>>;
  private readonly replayUses = new Map<string, number>();
  private readonly debug: boolean;
  private readonly tethers: TetherManager;

  constructor(
    state: GameState,
    random: Random,
    statuses: StatusDefinition[],
    casts: Record<string, CastDefinition> = {},
    randomContext: RandomContext,
    areas: Record<string, AreaDefinition> = {},
    recalculateRoles: (group?: string, params?: Record<string, number>) => void = () => undefined,
    recalculatePositions: (group?: string, params?: Record<string, number>) => void = () => undefined,
    enemyTemplates: Record<string, EnemyTemplate> = {},
    replayOutcomes: Map<string, Record<string, unknown>> = new Map(),
    debug = false,
    recalculateFacing: (group?: string) => void = () => undefined,
    batches: Record<string, BatchDefinition> = {},
    tetherDefinitions: Record<string, TetherDefinition> = {}
  ) {
    this.state = state;
    this.random = random;
    this.damageResolver = new DamageResolver(statuses);
    this.randomContext = randomContext;
    this.statusDefinitions = new Map(statuses.map((status) => [status.id, status]));
    this.hasProximityStatuses = statuses.some((status) => status.proximity !== undefined);
    this.castDefinitions = casts;
    this.areaDefinitions = areas;
    this.enemyTemplates = enemyTemplates;
    this.recalculateRoles = recalculateRoles;
    this.recalculatePositions = recalculatePositions;
    this.recalculateFacing = recalculateFacing;
    this.batchDefinitions = batches;
    this.replayOutcomes = replayOutcomes;
    this.debug = debug;
    this.tethers = new TetherManager(
      state,
      tetherDefinitions,
      (effects, sourceId, sourceName, context) => {
        const cast: EffectContext = { targetId: context.targetId, targetPosition: context.targetPosition, tether: context.tether };
        for (const effect of effects) this.executeEffect(effect, new Set(), sourceId, sourceName, cast);
      },
      (message, channel) => { if (channel === 'player' || this.debug) this.logEvent(message, channel); }
    );
  }

  /** Fires proximity statuses on players within range. Call after the tick's movement. */
  updateProximity(): void {
    if (!this.hasProximityStatuses) return;
    for (const holder of [...this.state.players, ...this.state.enemies]) {
      for (const instance of [...holder.statuses]) {
        if (!holder.alive) break;
        const definition = this.statusDefinitions.get(instance.definitionId);
        if (definition?.proximity && holder.statuses.includes(instance)) this.checkProximity(holder, instance, definition);
      }
    }
  }

  private checkProximity(holder: StatusHolder, instance: StatusInstance, definition: StatusDefinition): void {
    const trigger = definition.proximity!;
    const memory = instance.proximity ??= { inRange: [], lastHit: {} };
    const near = this.state.players
      .filter((player) => player.alive && player.id !== holder.id && pointDistance(player.position, holder.position) <= trigger.radius)
      .sort((a, b) => pointDistance(a.position, holder.position) - pointDistance(b.position, holder.position));
    const wasNear = new Set(memory.inRange);
    memory.inRange = near.map((player) => player.id);
    let hit = trigger.interval === undefined
      ? near.filter((player) => !wasNear.has(player.id))
      : near.filter((player) => this.state.time - (memory.lastHit[player.id] ?? -Infinity) >= trigger.interval!);
    if (trigger.fadeOnTrigger && trigger.interval === undefined) hit = hit.slice(0, 1);
    for (const target of hit) {
      // Earlier hits can kill the holder, remove the status or kill this target.
      if (!holder.alive || !holder.statuses.includes(instance)) return;
      if (!target.alive) continue;
      if (trigger.interval !== undefined) memory.lastHit[target.id] = this.state.time;
      const context: EffectContext = { targetId: target.id, targetPosition: { ...target.position }, proximity: { sourceId: holder.id, targetId: target.id } };
      for (const effect of trigger.effects) this.executeEffect(effect, new Set(), holder.id, definition.name, context);
      if (trigger.fadeOnTrigger && trigger.interval === undefined) { this.removeStatus(holder, definition.id, instance.stacks); return; }
    }
  }

  /** Advances tethers one tick; see `TetherManager.update`. */
  updateTethers(): void { this.tethers.update(); }

  private spawnTether(options: TetherSpawnOptions, sourceId: string, targets: Player[]): void {
    this.tethers.spawn(options, options.source ?? sourceId, options.targetEntity !== undefined ? [options.targetEntity] : targets.map((player) => player.id));
  }

  private removeTether(filter: { tether?: string; source?: string; targetEntity?: string }, targets: Player[] | undefined): void {
    const ids = filter.targetEntity !== undefined ? new Set([filter.targetEntity]) : targets ? new Set(targets.map((player) => player.id)) : undefined;
    this.tethers.remove({ tag: filter.tether, sourceId: filter.source, targetIds: ids });
  }

  /** Reads a single recorded replay value for this `replayId`. */
  private getReplay<T>(replayId: string | undefined, key: string): T | undefined {
    return replayId ? (this.replayOutcomes.get(replayId)?.[key] as T | undefined) : undefined;
  }

  private claimReplay(replayId: string | undefined): string | undefined {
    if (!replayId) return undefined;
    const use = this.replayUses.get(replayId) ?? 0;
    this.replayUses.set(replayId, use + 1);
    return `${replayId}#${use}`;
  }

  private pinnedTargets(target: EffectTarget | PlayerSelector, key: string | undefined, draw: () => Player[]): Player[] {
    if (!key || typeof target === 'string' || target.type !== 'random') return draw();
    const recorded = this.getReplay<string[]>(key, 'members')?.map((id) => this.state.players.find((player) => player.id === id));
    const chosen = recorded && recorded.every((player): player is Player => !!player?.alive) ? recorded : draw();
    this.setReplay(key, 'members', chosen.map((player) => player.id));
    return chosen;
  }

  /** Records a replayed value under this `replayId`. */
  private setReplay(replayId: string | undefined, key: string, value: unknown): void {
    if (!replayId) return;
    this.replayOutcomes.set(replayId, { ...this.replayOutcomes.get(replayId), [key]: value });
  }

  /** Re-rolls `lazy` random groups just before the event that names them resolves its references. */
  rollGroups(names: string[], eventId: string): void {
    for (const name of names) {
      const key = this.claimReplay(`${eventId}.${name}`);
      const index = this.randomContext.roll(name, this.getReplay<number>(key, 'index'));
      this.setReplay(key, 'index', index);
      const label = this.randomContext.rolledChoice(name);
      if (label) this.state.rolls[`${eventId}.${name}`] = label;
    }
  }

  execute(event: EncounterEvent): void {
    if (event.type === 'set_shotcall') this.setShotcall(event.text, event.duration);
    else if (event.type === 'clear_shotcall') this.state.shotcall = undefined;
    else if (event.type === 'set_mechanic') this.state.currentMechanic = event.mechanic;
    else if (event.type === 'apply_status') {
      if (event.targetEntity !== undefined) {
        const holder = this.statusHolder(event.targetEntity);
        if (holder) this.applyStatus(holder, event.status, event.duration, event.stacks ?? 1);
      } else if (event.target) {
        const target = event.target;
        const key = this.claimReplay(event.replayId);
        for (const player of this.pinnedTargets(target, key, () => selectPlayers(target, this.state, this.random))) this.applyStatus(player, event.status, event.duration, event.stacks ?? 1);
      }
    }
    else if (event.type === 'distribute_statuses') this.distributeStatuses(event, selectPlayers(event.target, this.state, this.random), this.claimReplay(event.replayId));
    else if (event.type === 'damage') this.applyDamage(selectPlayers(event.target, this.state, this.random), event.damage, undefined, `event ${event.id}`);
    else if (event.type === 'heal') this.healPlayers(selectPlayers(event.target, this.state, this.random), event.amount, event.full);
    else if (event.type === 'start_cast') {
      const key = this.claimReplay(event.replayId);
      const cast = this.resolveCastChoice(event.cast, event.castChoices, key);
      if (event.castChoices && event.castChoices.length > 1) this.state.rolls[event.id] = cast;
      // When the cast was rolled from `castChoices` and no `mechanic` was given, default the mechanic flag to
      // whichever cast got picked, so `{"type":"mechanic"}` position/role rules can react to the outcome.
      this.startCast(cast, event.source, event.mechanic ?? (event.castChoices ? cast : undefined), event.facing, key, event.params);
    }
    else if (event.type === 'remove_status') for (const player of selectPlayers(event.target, this.state, this.random)) this.removeStatus(player, event.status, event.stacks ?? 1);
    else if (event.type === 'spawn_area') this.spawnArea(this.randomContext.resolve(event));
    else if (event.type === 'set_background') this.state.background = event.image;
    else if (event.type === 'show_graphic') this.showGraphicEvent(event);
    else if (event.type === 'select_group') this.selectGroup(this.randomContext.resolve(event));
    else if (event.type === 'select_group_subset') this.selectGroupSubset(event);
    else if (event.type === 'for_each_group') this.forEachGroup(this.randomContext.resolve(event), new Set(), 'boss', undefined, undefined);
    else if (event.type === 'spawn_enemy') this.spawnEnemy(this.randomContext.resolve(event));
    else if (event.type === 'remove_enemy') this.removeEnemy(event.id);
    else if (event.type === 'spawn_tether') this.spawnTether(event, 'boss', event.target ? selectPlayers(event.target, this.state, this.random) : []);
    else if (event.type === 'remove_tether') this.removeTether(event, event.target ? selectPlayers(event.target, this.state, this.random) : undefined);
    else if (event.type === 'recalculate_facing') this.recalculateFacing(event.group);
    else if (event.type === 'set_focus') this.setFocus(selectPlayers(event.target, this.state, this.random), event.enemy, event.follow);
    else if (event.type === 'knock') this.applyKnock(selectPlayers(event.target, this.state, this.random), event, event.source ?? 'boss');
    else if (event.type === 'start_follow') this.startFollow(event.source ?? 'boss', event);
    else if (event.type === 'stop_follow') this.stopFollow(event.source ?? 'boss');
  }

  private setShotcall(text: string, duration?: number): void {
    // Roles are read when the call is made, since they can be reassigned between calls.
    text = text.replace(ROLE_REFERENCE, (reference, role: string) => {
      const holders = this.state.players.filter((player) => player.mechanicalRoles.includes(role)).map((player) => player.shotcallText ?? player.name);
      return holders.length > 0 ? holders.join(' and ') : reference;
    });
    this.state.shotcall = { text, createdAt: this.state.time, expiresAt: duration === undefined ? undefined : this.state.time + Math.max(0, duration) };
  }

  update(): void {
    for (const cast of [...this.state.casts]) {
      if (cast.completesAt > this.state.time) continue;
      const definition = this.castDefinitions[cast.definitionId];
      this.state.casts = this.state.casts.filter((active) => active.id !== cast.id);
      if (!definition) continue;
      const source = findEntity(this.state, cast.sourceId);
      const hasFacingCast = this.state.casts.some((active) => active.sourceId === cast.sourceId && (active.targetId !== undefined || active.direction !== undefined));
      if (source && !hasFacingCast) source.facingRuleActive = false;
      const context: EffectContext = { direction: cast.direction, targetId: cast.targetId, targetPosition: cast.targetPosition, params: cast.params };
      for (const rawEffect of definition.effects) this.executeEffect(rawEffect, new Set(), cast.sourceId, definition.name, context);
    }
    for (const pending of [...this.pendingEffects]) {
      if (pending.executeAt > this.state.time) continue;
      this.pendingEffects.splice(this.pendingEffects.indexOf(pending), 1);
      for (const rawEffect of pending.effects) this.executeEffect(rawEffect, pending.inside, pending.sourceId, pending.sourceName, pending.cast);
    }
    for (const [name, queue] of [...this.openBatches]) {
      while (queue[0] && queue[0].closesAt <= this.state.time) {
        const batch = queue.shift()!;
        for (const rawEffect of this.batchDefinitions[name]?.effects ?? []) this.executeEffect(this.randomContext.resolveAssigned(this.randomContext.resolveAssigned(rawEffect, batch.count, 'batchCount'), batch.sources, 'batchSources'), new Set());
      }
      if (queue.length === 0 && this.openBatches.get(name) === queue) this.openBatches.delete(name);
    }
  }

  private addToBatch(name: string, sourceId: string): void {
    const definition = this.batchDefinitions[name];
    if (!definition) return;
    const queue = this.openBatches.get(name) ?? [];
    const last = queue[queue.length - 1];
    if (last && (definition.maxCount === undefined || last.count < definition.maxCount)) { last.count += 1; last.sources.push(sourceId); }
    else {
      const opensAt = last && definition.overflow !== 'immediate' ? last.closesAt : this.state.time;
      queue.push({ count: 1, sources: [sourceId], closesAt: opensAt + (definition.window ?? DEFAULT_BATCH_WINDOW) });
    }
    this.openBatches.set(name, queue);
  }

  expireStatuses(): void {
    for (const holder of [...this.state.players, ...this.state.enemies]) {
      for (const status of [...holder.statuses]) {
        if (status.expiresAt !== undefined && status.expiresAt <= this.state.time) this.removeStatus(holder, status.definitionId, status.stacks, 'expired');
      }
    }
  }

  /** Removes expired temporary enemies and cancels their casts. */
  expireEnemies(): void {
    const expired = this.state.enemies.filter((enemy) => enemy.expiresAt !== undefined && enemy.expiresAt <= this.state.time);
    if (expired.length === 0) return;
    const expiredIds = new Set(expired.map((enemy) => enemy.id));
    this.state.enemies = this.state.enemies.filter((enemy) => !expiredIds.has(enemy.id));
    this.state.casts = this.state.casts.filter((cast) => !expiredIds.has(cast.sourceId));
    this.pruneGroups(expiredIds);
  }

  private pruneGroups(ids: Set<string>): void {
    for (const name of Object.keys(this.state.groups)) {
      const members = this.state.groups[name];
      if (members.some((entry) => ids.has(entry.id))) {
        this.state.groups[name] = members.filter((entry) => !ids.has(entry.id));
      }
    }
  }

  /** Kills every living player standing past a deadly arena border. A `wall` border never kills. */
  resolveArenaEdge(): void {
    const arena = this.state.arena;
    if (arena.edge !== 'deadly') return;
    const outside = new Set(this.state.players.filter((player) => player.alive && !isInsideArena(arena, player.position)).map((player) => player.id));
    if (outside.size === 0) return;
    this.executeEffect({ type: 'damage', target: 'inside', damage: { amount: 0, type: 'physical', fatal: true, bypassImmunity: true } }, outside, 'boss', 'the arena edge');
  }

  /** Resolves positions, including live `towards` targets. */
  private resolvePosition(value: PositionValue): Vector2 | undefined {
    if (isEntityPosition(value)) {
      const entity = findEntity(this.state, value.entity);
      return entity ? { ...entity.position } : undefined;
    }
    if (isPolarPosition(value) && value.angleFrom !== undefined) {
      const entity = findEntity(this.state, value.angleFrom);
      return entity ? resolvePositionValue({ ...value, angle: toPolarAngle(entity.position, value.origin ?? { x: 0, y: 0 }), angleFrom: undefined }) : undefined;
    }
    if (!isTowardsPosition(value)) return resolvePositionValue(value);
    const from = this.resolvePosition(value.from);
    const target = findEntity(this.state, value.target);
    if (!from || !target) return from;
    const gap = Math.hypot(target.position.x - from.x, target.position.y - from.y);
    const distance = Math.min(Number(value.distance), gap);
    if (gap === 0) return { ...from };
    const t = distance / gap;
    return { x: from.x + (target.position.x - from.x) * t, y: from.y + (target.position.y - from.y) * t };
  }

  private spawnArea(event: SpawnAreaEvent | SpawnAreaEffect, cast?: EffectContext): void {
    const definition = event.area ? this.areaDefinitions[event.area] : undefined;
    if (event.area && !definition) return;
    const resolved = { ...(definition ?? {}), ...event };
    if (!resolved.shape || resolved.radius === undefined || resolved.telegraphDuration === undefined || resolved.duration === undefined || !resolved.resolution) return;
    // `$castTarget` resolves to the triggering cast's live target. 
    if (resolved.direction === 'cast_target' && cast?.targetId === undefined) return;
    const anchorId = resolved.source === '$castTarget' ? cast?.targetId : resolved.source;
    const source = (resolved.position ? this.resolvePosition(resolved.position) : undefined) ?? findEntity(this.state, anchorId ?? '')?.position;
    if (!source) return;
    const base = {
      id: `effect-${this.state.effects.length + 1}`,
      position: { ...source }, rotation: 0, createdAt: this.state.time,
      telegraphDuration: resolved.telegraphDuration, duration: resolved.duration,
      radius: resolved.radius, element: resolved.element, mechanic: resolved.mechanic, resolution: resolved.resolution,
      telegraphColor: resolved.telegraphColor, executionColor: resolved.executionColor, label: resolved.label,
      tags: resolved.tags, sourceId: anchorId, excludeSource: resolved.excludeSource, telegraphStyle: resolved.telegraphStyle,
      areaGroup: resolved.areaGroup
    };
    if (resolved.direction === 'back') base.rotation = Math.PI;
    if (resolved.direction === 'nearest_player' || resolved.direction === 'random_player') {
      const sourceEntity = findEntity(this.state, resolved.source ?? '');
      if (sourceEntity) {
        const replayId = resolved.replayableDirection ? this.claimReplay(resolved.replayId) : undefined;
        // Reuse a recorded pick only while it still exists. 
        const recordedId = this.getReplay<string>(replayId, 'target');
        const recordedTarget = recordedId ? findEntity(this.state, recordedId) : undefined;
        const target = recordedTarget?.alive
          ? recordedTarget
          : (resolved.direction === 'nearest_player'
            ? this.state.players
              .filter((player) => player.alive && player.id !== sourceEntity.id)
              .sort((a, b) => Math.hypot(a.position.x - sourceEntity.position.x, a.position.y - sourceEntity.position.y) - Math.hypot(b.position.x - sourceEntity.position.x, b.position.y - sourceEntity.position.y))[0]
            : selectPlayers({ type: 'random', count: 1 }, this.state, this.random)[0]);
        if (target) {
          base.rotation = Math.atan2(target.position.y - sourceEntity.position.y, target.position.x - sourceEntity.position.x);
          this.setReplay(replayId, 'target', target.id);
        }
      }
    }
    // Keep the original cast direction when requested. 
    if (resolved.direction === 'cast_direction' && cast?.direction !== undefined) base.rotation = cast.direction;
    if (resolved.direction === 'facing') {
      const sourceEntity = findEntity(this.state, resolved.source ?? '');
      // A player source (the controlled one) must go through the accessor so the recorder knows its facing mattered.
      const sourceFacing = sourceEntity && 'controlled' in sourceEntity ? readFacing(this.state, sourceEntity as Player) : sourceEntity?.facing;
      if (sourceFacing !== undefined) base.rotation = (sourceFacing * Math.PI) / 180 - Math.PI / 2;
    }
    // Re-derive from the locked target's current position when requested. 
    if (resolved.direction === 'cast_target' && cast?.targetId !== undefined) {
      const sourceEntity = findEntity(this.state, resolved.source ?? '');
      const target = findEntity(this.state, cast.targetId);
      if (sourceEntity && target) base.rotation = Math.atan2(target.position.y - sourceEntity.position.y, target.position.x - sourceEntity.position.x);
    }
    if (resolved.aimAt !== undefined) {
      const aimed = findEntity(this.state, resolved.aimAt);
      if (aimed) base.rotation = Math.atan2(aimed.position.y - source.y, aimed.position.x - source.x);
    }
    if (resolved.rotationOffset) base.rotation += (resolved.rotationOffset * Math.PI) / 180;
    const effect: AreaEffect = resolved.shape === 'cone'
      ? { ...base, shape: 'cone', angle: resolved.angle ?? 60 }
      : resolved.shape === 'half_room'
        ? { ...base, shape: 'half_room', side: resolved.side ?? 'north' }
        : resolved.shape === 'donut'
          ? { ...base, shape: 'donut', innerRadius: resolved.innerRadius ?? 0 }
          : resolved.shape === 'line'
            ? { ...base, shape: 'line', width: resolved.width ?? 4, innerRadius: resolved.innerRadius ?? 0 }
            : { ...base, shape: 'circle' };
    this.state.effects.push(effect);
  }

  private showGraphicEvent(event: ShowGraphicEvent): void {
    const anchor: GraphicAnchor = event.position ? { type: 'position', position: event.position } : { type: 'entity', entity: event.source ?? 'boss' };
    this.spawnGraphic(event.image, anchor, event.radius, event.duration);
  }

  private spawnGraphic(image: string, anchor: GraphicAnchor, radius = 1.5, duration: number): void {
    this.state.worldGraphics.push({ id: `graphic-${this.state.worldGraphics.length + 1}-${this.state.time}`, image, anchor, radius, createdAt: this.state.time, duration });
  }

  private resolveCastChoice(cast: string | undefined, castChoices: string[] | undefined, replayId?: string): string {
    if (cast) return cast;
    if (!castChoices || castChoices.length === 0) throw new Error('start_cast requires either "cast" or "castChoices"');
    const recorded = this.getReplay<string>(replayId, 'cast');
    const chosen = recorded !== undefined && castChoices.includes(recorded) ? recorded : castChoices[this.random.integer(0, castChoices.length - 1)];
    this.setReplay(replayId, 'cast', chosen);
    return chosen;
  }

  private startCast(castId: string, sourceId: string, mechanic?: string, facing?: CastFacing, replayId?: string, params?: Record<string, number>): void {
    const definition = this.castDefinitions[castId];
    if (!definition || !findEntity(this.state, sourceId)) return;
    if (this.state.casts.some((cast) => cast.sourceId === sourceId && cast.definitionId === castId)) return;
    if (mechanic) this.state.currentMechanic = mechanic;
    // Instance facing overrides the default cast definition. 
    const effectiveFacing = facing ?? definition.facing;
    // Lock the target/direction once when the cast begins. 
    const resolved = effectiveFacing ? this.resolveFacing(effectiveFacing, sourceId, ('replayable' in effectiveFacing && effectiveFacing.replayable) ? replayId : undefined) : undefined;
    const source = findEntity(this.state, sourceId);
    const target = resolved ? findEntity(this.state, resolved.targetId) : undefined;
    if (source && target) {
      source.facing = toPolarAngle(target.position, source.position);
      source.facingRuleActive = true;
    }
    this.state.casts.push({ id: this.nextCastId(), definitionId: castId, sourceId, startedAt: this.state.time, completesAt: this.state.time + definition.castTime, targetId: resolved?.targetId, direction: resolved?.direction, targetPosition: resolved?.targetPosition, tetherId: resolved?.tetherId, revealsCaster: definition.revealCaster, casterGraphic: definition.casterGraphic && this.randomContext.resolve(definition.casterGraphic), targetIndicator: definition.targetIndicator, params });
  }

  /** Numbered from the live count, skipping any id still in use so finishing one cast never removes another. */
  private nextCastId(): string {
    let number = this.state.casts.length + 1;
    while (this.state.casts.some((cast) => cast.id === `cast-${number}`)) number += 1;
    return `cast-${number}`;
  }

  private resolveFacing(facing: CastFacing, sourceId: string, replayId?: string): { targetId: string; direction: number; targetPosition: Vector2; tetherId?: string } | undefined {
    const source = findEntity(this.state, sourceId);
    if (!source) return undefined;
    if (facing.type === 'tether') {
      const held = this.state.tethers.filter((tether) => tether.sourceId === sourceId && (facing.tether === undefined || tether.tag === facing.tether));
      const gap = (tether: { targetId: string }) => { const end = findEntity(this.state, tether.targetId); return end ? pointDistance(end.position, source.position) : 0; };
      const chosen = facing.pick === 'nearest' ? [...held].sort((a, b) => gap(a) - gap(b))[0] : facing.pick === 'farthest' ? [...held].sort((a, b) => gap(b) - gap(a))[0] : held[0];
      const end = chosen ? findEntity(this.state, chosen.targetId) : undefined;
      if (!chosen || !end) return undefined;
      return { targetId: end.id, direction: Math.atan2(end.position.y - source.position.y, end.position.x - source.position.x), targetPosition: { ...end.position }, tetherId: chosen.id };
    }
    // Reuse a recorded target only while it still exists. 
    const recordedId = this.getReplay<string>(replayId, 'target');
    const recordedTarget = recordedId ? findEntity(this.state, recordedId) : undefined;
    const target = recordedTarget?.alive ? recordedTarget : this.pickFacingTarget(facing, source);
    if (!target) return undefined;
    this.setReplay(replayId, 'target', target.id);
    return { targetId: target.id, direction: Math.atan2(target.position.y - source.position.y, target.position.x - source.position.x), targetPosition: { ...target.position } };
  }

  private pickFacingTarget(facing: CastFacing, source: Entity): Entity | undefined {
    if (facing.type === 'entity') return findEntity(this.state, facing.id);
    if (facing.type === 'random_player') return selectPlayers({ type: 'random', count: 1 }, this.state, this.random)[0];
    if (facing.type === 'with_status') {
      const holders = { type: 'with_status', status: facing.status } as const;
      const holder = selectPlayers(facing.pick === 'random' ? { type: 'random', count: 1, from: holders } : holders, this.state, this.random)[0];
      if (holder || facing.fallback !== 'random_player') return holder;
      return selectPlayers({ type: 'random', count: 1 }, this.state, this.random)[0];
    }
    if (facing.type === 'farthest_player') {
      return this.state.players.filter((player) => player.alive).sort((a, b) => pointDistance(b.position, source.position) - pointDistance(a.position, source.position))[0];
    }
    return selectPlayers({ type: 'nearest', source: source.id, count: 1 }, this.state, this.random)[0];
  }

  private selectGroup(event: SelectGroupEvent | { name: string; selector: SelectGroupEvent['selector']; replayId?: string }): void {
    // Reuse a recorded group only if everyone is still alive. 
    const key = this.claimReplay(event.replayId);
    const recorded = this.getReplay<string[]>(key, 'members');
    const recordedPlayers = recorded?.map((id) => this.state.players.find((player) => player.id === id));
    const selected = recordedPlayers?.every((player): player is typeof this.state.players[number] => !!player?.alive)
      ? recordedPlayers
      : selectPlayers(event.selector, this.state, this.random);
    this.state.groups[event.name] = selected.map((player) => ({ id: player.id, position: { ...player.position } }));
    this.setReplay(key, 'members', selected.map((player) => player.id));
  }

  private selectGroupSubset(event: SelectGroupSubsetEvent | { from: string; name: string; count: number; replayId?: string }): void {
    const source = this.state.groups[event.from] ?? [];
    const sourceIds = new Set(source.map((entry) => entry.id));
    const key = this.claimReplay(event.replayId);
    const recorded = this.getReplay<string[]>(key, 'members');
    const recordedValid = recorded && recorded.length === event.count && recorded.every((id) => sourceIds.has(id));
    const selected = recordedValid ? recorded!.map((id) => source.find((entry) => entry.id === id)!) : this.random.shuffle(source).slice(0, event.count);
    this.state.groups[event.name] = selected;
    this.setReplay(key, 'members', selected.map((entry) => entry.id));
  }

  private forEachGroup(event: ForEachGroupEvent | { group: string; effects: EffectDefinition[] }, inside: Set<string>, sourceId: string, sourceName?: string, cast?: EffectContext): void {
    const members = this.state.groups[event.group] ?? [];
    for (const member of members) {
      // Snapshot position is fixed; livePosition reads the current position. 
      const live = findEntity(this.state, member.id)?.position;
      if (!live) continue; // stale member (its entity expired/was removed since it was added to the group)
      const augmentedMember = { id: member.id, position: member.position, livePosition: { ...live } };
      for (const rawEffect of event.effects) {
        this.executeEffect(this.randomContext.resolveAssigned(rawEffect, augmentedMember, 'groupMember'), inside, sourceId, sourceName, cast);
      }
    }
  }

  private spawnEnemy(event: SpawnEnemyEvent | SpawnEnemyEffect): void {
    const template = event.enemy ? this.enemyTemplates[event.enemy] : undefined;
    if (event.enemy && !template) return;
    const resolved = { ...(template ?? {}), ...event };
    const position = this.resolvePosition(resolved.position);
    if (!position) return;
    const id = resolved.enemyId ?? `enemy-${this.state.enemies.length + 1}-${this.state.time}`;
    const enemy: Enemy = {
      id, type: 'enemy', name: resolved.name ?? 'Enemy', position: { ...position }, alive: true,
      style: resolved.style, graphic: resolved.graphic, forceVisible: resolved.forceVisible, botAvoidRadius: resolved.botAvoidRadius, invisible: resolved.invisible, statuses: [],
      expiresAt: resolved.expiresAfter !== undefined ? this.state.time + resolved.expiresAfter : undefined
    };
    const nearestPlayer = this.state.players
      .filter((player) => player.alive)
      .sort((a, b) => Math.hypot(a.position.x - position.x, a.position.y - position.y) - Math.hypot(b.position.x - position.x, b.position.y - position.y))[0];
    if (resolved.facing !== undefined) enemy.facing = resolved.facing;
    else if (nearestPlayer) enemy.facing = toPolarAngle(nearestPlayer.position, position);
    this.state.enemies.push(enemy);
    if (resolved.addToGroup) {
      const group = this.state.groups[resolved.addToGroup] ?? [];
      this.state.groups[resolved.addToGroup] = [...group, { id, position: { ...position } }];
    }
  }

  private removeEnemy(id: string): void {
    this.state.enemies = this.state.enemies.filter((enemy) => enemy.id !== id);
    this.state.casts = this.state.casts.filter((cast) => cast.sourceId !== id);
    this.pruneGroups(new Set([id]));
  }

  executeEffect(effect: EffectDefinition, inside: Set<string>, sourceId = 'boss', sourceName?: string, cast?: EffectContext): void {
    if (effect.type === 'delayed_effects') {
      // Resolve nested references when the delayed batch runs.
      const delay = this.randomContext.resolve(effect.delay);
      this.pendingEffects.push({ executeAt: this.state.time + delay, effects: effect.effects, inside, sourceId, sourceName, cast });
      return;
    }
    const resolvedEffect = this.randomContext.resolve(cast?.params ? this.randomContext.resolveAssigned(effect, cast.params, 'castParams') : effect);
    if (resolvedEffect.type === 'assign_distribution') {
      const key = this.claimReplay(resolvedEffect.replayId);
      const participants = this.state.players.filter((player) => player.alive && inside.has(player.id));
      const participantIds = new Set(participants.map((player) => player.id));
      const recorded = this.getReplay<{ playerId: string; value: unknown }[]>(key, 'pairs');
      const recordedValid = recorded && recorded.length === participants.length && recorded.every((pair) => participantIds.has(pair.playerId));
      if (recordedValid) {
        for (const pair of recorded!) this.applyAssignment(participants.find((player) => player.id === pair.playerId)!, this.randomContext.resolveAssigned(resolvedEffect.effect, pair.value));
      } else {
        const values = this.randomContext.rollDistribution(resolvedEffect.distribution);
        participants.forEach((player, index) => this.applyAssignment(player, this.randomContext.resolveAssigned(resolvedEffect.effect, values[index])));
        this.setReplay(key, 'pairs', participants.map((player, index) => ({ playerId: player.id, value: values[index] })));
      }
      return;
    }
    if (resolvedEffect.type === 'distribute_statuses') {
      this.distributeStatuses(resolvedEffect, this.effectTargets(resolvedEffect.target, inside, sourceId, cast), this.claimReplay(resolvedEffect.replayId));
      return;
    }
    if (resolvedEffect.type === 'start_cast') {
      const key = this.claimReplay(resolvedEffect.replayId);
      const cast = this.resolveCastChoice(resolvedEffect.cast, resolvedEffect.castChoices, key);
      if (resolvedEffect.castChoices && resolvedEffect.castChoices.length > 1) this.state.rolls[`${sourceName ?? sourceId} cast`] = cast;
      const mechanic = resolvedEffect.mechanic ?? (resolvedEffect.castChoices ? cast : undefined);
      this.startCast(cast, resolvedEffect.source ?? sourceId, mechanic, resolvedEffect.facing, key, resolvedEffect.params);
      return;
    }
    if (resolvedEffect.type === 'set_mechanic') { this.state.currentMechanic = resolvedEffect.mechanic; return; }
    if (resolvedEffect.type === 'recalculate_roles') { this.recalculateRoles(resolvedEffect.group, resolvedEffect.params); return; }
    if (resolvedEffect.type === 'recalculate_positions') { this.recalculatePositions(resolvedEffect.group, resolvedEffect.params); return; }
    if (resolvedEffect.type === 'recalculate_facing') { this.recalculateFacing(resolvedEffect.group); return; }
    if (resolvedEffect.type === 'set_focus') { this.setFocus(this.effectTargets(resolvedEffect.target, inside, sourceId, cast), resolvedEffect.enemy, resolvedEffect.follow); return; }
    if (resolvedEffect.type === 'spawn_area') { this.spawnArea({ ...resolvedEffect, source: resolvedEffect.source ?? sourceId }, cast); return; }
    if (resolvedEffect.type === 'select_group') { this.selectGroup(resolvedEffect); return; }
    if (resolvedEffect.type === 'select_group_subset') { this.selectGroupSubset(resolvedEffect); return; }
    if (resolvedEffect.type === 'for_each_group') { this.forEachGroup(resolvedEffect, inside, sourceId, sourceName, cast); return; }
    if (resolvedEffect.type === 'spawn_enemy') { this.spawnEnemy(cast?.targetId === undefined ? resolvedEffect : this.randomContext.resolveAssigned(resolvedEffect, cast.targetId, 'castTarget')); return; }
    if (resolvedEffect.type === 'remove_enemy') { this.removeEnemy(resolvedEffect.id); return; }
    if (resolvedEffect.type === 'spawn_tether') { this.spawnTether(resolvedEffect, sourceId, resolvedEffect.target ? this.effectTargets(resolvedEffect.target, inside, sourceId, cast) : []); return; }
    if (resolvedEffect.type === 'remove_tether') { this.removeTether(resolvedEffect, resolvedEffect.target ? this.effectTargets(resolvedEffect.target, inside, sourceId, cast) : undefined); return; }
    if (resolvedEffect.type === 'start_follow') { this.startFollow(resolvedEffect.source ?? sourceId, resolvedEffect, cast); return; }
    if (resolvedEffect.type === 'stop_follow') { this.stopFollow(resolvedEffect.source ?? sourceId); return; }
    if (resolvedEffect.type === 'add_to_batch') { this.addToBatch(resolvedEffect.batch, sourceId); return; }
    if (resolvedEffect.type === 'remove_status') {
      for (const player of this.effectTargets(resolvedEffect.target, inside, sourceId, cast)) this.removeStatus(player, resolvedEffect.status, resolvedEffect.stacks ?? 1);
      return;
    }
    if (resolvedEffect.type === 'show_graphic') { this.spawnGraphic(resolvedEffect.image, resolvedEffect.anchor ?? { type: 'entity', entity: sourceId }, resolvedEffect.radius, resolvedEffect.duration); return; }
    if (resolvedEffect.type === 'apply_status' && resolvedEffect.targetEntity !== undefined) {
      const holder = this.statusHolder(resolvedEffect.targetEntity);
      if (holder) {
        const key = this.claimReplay(resolvedEffect.replayId);
        const previous = this.getReplay<string>(key, 'status');
        const status = resolvedEffect.status ?? (previous !== undefined && resolvedEffect.statusChoices?.includes(previous) ? previous : this.pickStatus(resolvedEffect.statusChoices));
        if (status) {
          this.applyStatus(holder, status, resolvedEffect.duration, resolvedEffect.stacks ?? 1);
          if (!resolvedEffect.status) this.setReplay(key, 'status', status);
        }
      }
      return;
    }
    const effectTarget = resolvedEffect.target;
    if (effectTarget === undefined) return;
    const key = resolvedEffect.type === 'apply_status' ? this.claimReplay(resolvedEffect.replayId) : undefined;
    const targets = this.pinnedTargets(effectTarget, key, () => this.effectTargets(effectTarget, inside, sourceId, cast));
    if (resolvedEffect.type === 'damage') this.applyDamage(targets, resolvedEffect.damage, sourceName, cast?.area?.label);
    else if (resolvedEffect.type === 'heal') this.healPlayers(targets, resolvedEffect.amount, resolvedEffect.full);
    else if (resolvedEffect.type === 'knock') this.applyKnock(targets, resolvedEffect, sourceId, cast);
    else {
      const recorded = this.getReplay<{ playerId: string; status: string }[]>(key, 'statuses');
      const picked: { playerId: string; status: string }[] = [];
      for (const player of targets) {
        const previous = recorded?.find((entry) => entry.playerId === player.id)?.status;
        const status = resolvedEffect.status ?? (previous !== undefined && resolvedEffect.statusChoices?.includes(previous) ? previous : this.pickStatus(resolvedEffect.statusChoices));
        if (status) {
          this.applyStatus(player, status, resolvedEffect.duration, resolvedEffect.stacks ?? 1);
          picked.push({ playerId: player.id, status });
        }
      }
      if (!resolvedEffect.status) this.setReplay(key, 'statuses', picked);
    }
  }

  private effectTargets(target: EffectTarget, inside: Set<string>, sourceId: string, context?: EffectContext): Player[] {
    if (typeof target !== 'string') return selectPlayers(target, this.state, this.random);
    return this.state.players.filter((player) => {
      if (!player.alive) return false;
      if (target === 'all') return true;
      if (target === 'source') return player.id === sourceId;
      if (target === 'tethered') return player.id === context?.tether?.targetId;
      if (target === 'tether_source') return player.id === context?.tether?.sourceId;
      if (target === 'proximity_target') return player.id === context?.proximity?.targetId;
      if (target === 'cast_target') return player.id === context?.targetId;
      if (target === 'inside_others') return inside.has(player.id) && player.id !== context?.area?.sourceId;
      return target === 'inside' ? inside.has(player.id) : !inside.has(player.id);
    });
  }

  /** Starts a knock on each living player, replacing any knock already in progress. */
  private applyKnock(players: Player[], knock: KnockParams, sourceId: string, context?: EffectContext): void {
    const duration = knock.duration ?? DEFAULT_KNOCK_DURATION;
    if (!(duration > 0)) return;
    for (const player of players) {
      if (!player.alive) continue;
      // Immune players are skipped before anything else so facing modifiers can't consume their statuses either.
      if (this.isKnockImmune(player)) continue;
      const direction = this.knockHeading(player, knock.direction, sourceId, context);
      if (!direction) continue;
      let distance = knock.distance;
      for (const modifier of knock.facingModifiers ?? []) {
        if (!player.statuses.some((status) => status.definitionId === modifier.status)) continue;
        const scale = facingKnockScale(readFacing(this.state, player), direction, modifier);
        if (scale === undefined) continue;
        distance *= scale;
        if (modifier.consume) this.removeStatus(player, modifier.status);
      }
      player.knock = { direction, speed: distance / (duration / 1000), remaining: duration };
    }
  }

  /** Whether any status on the player is flagged `knockImmune`. */
  private isKnockImmune(player: Player): boolean {
    return player.statuses.some((status) => this.statusDefinitions.get(status.definitionId)?.knockImmune === true);
  }

  /** Unit vector for the knock, or undefined when its origin can't be resolved. */
  private knockHeading(player: Player, direction: KnockDirection, sourceId: string, context?: EffectContext): Vector2 | undefined {
    if (direction.type === 'linear') {
      const angle = Number(direction.angle);
      return Number.isFinite(angle) ? fromPolar(angle, 1) : undefined;
    }
    const origin = typeof direction.from === 'string'
      ? findEntity(this.state, direction.from)?.position
      : direction.from ? this.resolvePosition(direction.from) : (context?.area?.position ?? findEntity(this.state, sourceId)?.position);
    if (!origin) return undefined;
    const away = normalize(subtract(player.position, origin));
    // Standing exactly on the origin has no away direction, so fall back to north.
    return away.x === 0 && away.y === 0 ? fromPolar(DEFAULT_FACING, 1) : away;
  }

  private setFocus(players: Player[], enemy?: string, follow?: boolean): void {
    for (const player of players) {
      if (enemy !== undefined) player.focus = enemy;
      if (follow !== undefined) player.followFocus = follow;
    }
  }

  private startFollow(enemyId: string, settings: FollowInput, context?: EffectContext): void {
    const enemy = this.state.enemies.find((candidate) => candidate.id === enemyId);
    if (!enemy) return;
    let position = settings.position === 'cast_target_position'
      ? context?.targetPosition
      : (settings.position ? this.resolvePosition(settings.position) : undefined);
    if (settings.position !== undefined && !position) return;
    if (position && settings.toEdge) {
      const length = Math.hypot(position.x - enemy.position.x, position.y - enemy.position.y);
      if (length > 0) {
        const unit = { x: (position.x - enemy.position.x) / length, y: (position.y - enemy.position.y) / length };
        const reach = distanceToArenaEdge(this.state.arena, enemy.position, unit);
        position = { x: enemy.position.x + unit.x * reach, y: enemy.position.y + unit.y * reach };
      }
    }
    enemy.follow = { target: settings.target, position: position ? { ...position } : undefined, distance: settings.distance, moveSpeed: settings.moveSpeed, despawnOnArrival: settings.despawnOnArrival };
  }

  private stopFollow(enemyId: string): void {
    const enemy = this.state.enemies.find((candidate) => candidate.id === enemyId);
    if (enemy) enemy.follow = undefined;
  }

  private pickStatus(choices: string[] | undefined): string | undefined {
    return choices && choices.length > 0 ? choices[this.random.integer(0, choices.length - 1)] : undefined;
  }

  private healPlayers(players: typeof this.state.players, amount?: number, full?: boolean): void {
    for (const player of players) {
      if (!player.alive) continue;
      const max = player.maxHealth ?? player.health;
      player.health = full === false ? Math.min(max, player.health + (amount ?? 0)) : max;
    }
  }

  /**
   * `sourceName` is what the player sees in the log; `cause` is only for statistics and names whatever else
   * produced the damage (an area, a status, a timeline event) when there is no source name.
   */
  private applyDamage(players: typeof this.state.players, damage: DamageDefinition, sourceName?: string, cause?: string): void {
    for (const player of players) {
      const wasAlive = player.alive;
      const result = this.damageResolver.resolve(player, damage);
      for (const statusId of result.spent) this.removeStatus(player, statusId, player.statuses.find((status) => status.definitionId === statusId)?.stacks);
      if (result.killed && wasAlive) {
        this.state.deaths.push({
          time: this.state.time, playerId: player.id, playerName: player.name, roles: [...player.mechanicalRoles],
          source: sourceName ?? cause ?? this.causeOverride ?? 'unattributed damage', damageType: damage.type, fatal: result.fatal,
        });
        this.removeStatusesOnDeath(player);
      }
      const from = sourceName ? ` from ${sourceName}` : '';
      if (result.prevented) {
        const message = result.prevented === 'invulnerable' ? `took no damage${from}` : `survived${from} at 1 health`;
        if (player.controlled) this.logEvent(`You ${message}.`);
        else if (this.debug) this.logEvent(`${player.name} ${message}.`, 'debug');
      } else if (player.controlled) {
        if (result.fatal) this.logEvent(`You took fatal ${damage.type} damage${sourceName ? ` from ${sourceName}` : ''}.`);
        else this.logEvent(`${sourceName ? `You were hit by ${sourceName} for` : 'You were hit for'} ${Math.round(result.amount)} ${damage.type} damage.`);
      } else if (this.debug) {
        if (result.fatal) this.logEvent(`${player.name} took fatal ${damage.type} damage${sourceName ? ` from ${sourceName}` : ''}.`, 'debug');
        else this.logEvent(`${player.name} ${sourceName ? `was hit by ${sourceName} for` : 'was hit for'} ${Math.round(result.amount)} ${damage.type} damage.`, 'debug');
      }
    }
  }

  private distributeStatuses(effect: DistributeStatusesEffect, selectedPlayers: typeof this.state.players, replayId?: string): void {
    const selectedIds = new Set(selectedPlayers.map((player) => player.id));
    const recorded = this.getReplay<{ playerId: string; status: string }[]>(replayId, 'pairs');
    const recordedValid = recorded && recorded.every((pair) => selectedIds.has(pair.playerId));
    if (recordedValid) {
      for (const pair of recorded!) this.applyStatus(selectedPlayers.find((player) => player.id === pair.playerId)!, pair.status, effect.duration);
      return;
    }
    const players = this.random.shuffle(selectedPlayers);
    const statuses = this.random.shuffle(effect.statuses.map((status) => this.randomContext.resolve(status)));
    const pairs: { playerId: string; status: string }[] = [];
    for (let index = 0; index < Math.min(players.length, statuses.length); index += 1) {
      this.applyStatus(players[index], statuses[index], effect.duration);
      pairs.push({ playerId: players[index].id, status: statuses[index] });
    }
    this.setReplay(replayId, 'pairs', pairs);
  }

  private applyAssignment(player: typeof this.state.players[number], effect: ApplyStatusAssignment): void {
    if (effect.type === 'apply_status' && effect.status) this.applyStatus(player, effect.status, effect.duration);
  }

  /** The player or enemy with this id, if it can carry statuses. */
  private statusHolder(id: string): StatusHolder | undefined {
    const entity = findEntity(this.state, id);
    return entity && 'statuses' in entity ? entity as StatusHolder : undefined;
  }

  private applyStatus(player: StatusHolder, statusId: string, duration: number | undefined, stacks = 1): void {
    const definition = this.statusDefinitions.get(statusId);
    if (definition?.blockedBy?.some((blocker) => player.statuses.some((status) => status.definitionId === blocker))) return;
    const existing = player.statuses.find((status) => status.definitionId === statusId);
    const newExpiresAt = duration === undefined ? undefined : this.state.time + duration;
    const charges = definition?.damageImmunity?.charges;
    if (existing) {
      if (charges !== undefined) existing.charges = charges;
      const before = existing.stacks;
      if (definition?.maxStacks) existing.stacks = Math.min(definition.maxStacks, existing.stacks + stacks);
      // Permanent effects last longer than timed ones. 
      const isLonger = newExpiresAt === undefined ? existing.expiresAt !== undefined : existing.expiresAt !== undefined && newExpiresAt > existing.expiresAt;
      if (isLonger) existing.expiresAt = newExpiresAt;
      if (definition?.maxStacks && before < definition.maxStacks && existing.stacks >= definition.maxStacks) this.runStatusEffects(definition.onMaxStacks, player.id, statusId, definition.name);
      return;
    }
    player.statuses.push({ definitionId: statusId, appliedAt: this.state.time, expiresAt: newExpiresAt, stacks, charges });
    this.refreshControl(player);
    if ('controlled' in player && player.controlled && !definition?.hidden) this.logEvent(`You were affected by ${statusDisplayName(statusId, this.statusDefinitions)}.`);
    else if (this.debug) this.logEvent(`${player.name} gained ${statusDisplayName(statusId, this.statusDefinitions)}${definition?.hidden ? ' (hidden)' : ''}.`, 'debug');
    for (const effect of definition?.onApply ?? []) this.executeEffect(effect, new Set(), player.id);
    if (definition?.maxStacks && stacks >= definition.maxStacks) this.runStatusEffects(definition.onMaxStacks, player.id, statusId, definition.name);
  }

  private removeStatusesOnDeath(player: typeof this.state.players[number]): void {
    for (const status of [...player.statuses]) {
      const definition = this.statusDefinitions.get(status.definitionId);
      if (definition?.keepOnDeath) continue;
      const trigger = definition?.deathRemovalTrigger ?? 'none';
      this.removeStatus(player, status.definitionId, status.stacks, 'death', trigger);
    }
  }

  private removeStatus(
    player: StatusHolder,
    statusId: string,
    stacks = 1,
    reason: 'expired' | 'removed' | 'death' = 'removed',
    deathTrigger?: 'none' | 'remove' | 'early_remove' | 'expire'
  ): void {
    const index = player.statuses.findIndex((status) => status.definitionId === statusId);
    if (index === -1) return;
    const definition = this.statusDefinitions.get(statusId);
    const instance = player.statuses[index];
    if (definition?.maxStacks && instance.stacks > stacks) {
      instance.stacks -= stacks;
      return;
    }
    player.statuses.splice(index, 1);
    this.refreshControl(player);
    if (reason === 'death') {
      const effects = deathTrigger === 'remove'
        ? definition?.onRemove
        : deathTrigger === 'early_remove'
          ? definition?.onEarlyRemove
          : deathTrigger === 'expire'
            ? definition?.onExpire
            : [];
      const holder = deathTrigger === 'remove' && definition?.reassignIfDead
        ? selectPlayers({ type: 'random', count: 1 }, this.state, this.random)[0] ?? player
        : player;
      this.runStatusEffects(effects, holder.id, statusId, definition?.name);
    } else {
      const reasonEffects = reason === 'expired' ? definition?.onExpire : definition?.onEarlyRemove;
      this.runStatusEffects(reasonEffects, player.id, statusId, definition?.name);
      const holder = player.alive || !definition?.reassignIfDead ? player : (selectPlayers({ type: 'random', count: 1 }, this.state, this.random)[0] ?? player);
      this.runStatusEffects(definition?.onRemove, holder.id, statusId, definition?.name);
    }
    if ('controlled' in player && player.controlled && !definition?.hidden) this.logEvent(`Your ${statusDisplayName(statusId, this.statusDefinitions)} status ended.`);
    else if (this.debug) this.logEvent(`${player.name}'s ${statusDisplayName(statusId, this.statusDefinitions)}${definition?.hidden ? ' (hidden)' : ''} status ended.`, 'debug');
  }

  /** Runs a status hook's effects with the status named as the cause of any damage they deal. */
  private runStatusEffects(effects: EffectDefinition[] | undefined, holderId: string, statusId: string, statusName?: string): void {
    if (!effects?.length) return;
    const previous = this.causeOverride;
    this.causeOverride = `status: ${statusName ?? statusId}`;
    try { for (const effect of effects) this.executeEffect(effect, new Set(), holderId); }
    finally { this.causeOverride = previous; }
  }

  /** Recomputes root/stun from the statuses currently on the player. */
  private refreshControl(player: StatusHolder): void {
    const controls = player.statuses.map((status) => this.statusDefinitions.get(status.definitionId)?.control);
    player.rooted = controls.includes('root');
    player.stunned = controls.includes('stun');
  }

  private logEvent(message: string, channel: LogEntry['channel'] = 'player'): void {
    this.state.log.push({ id: `log-${this.state.log.length + 1}`, time: this.state.time, message, channel });
  }
}
