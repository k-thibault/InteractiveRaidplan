// Run with: npx tsx scripts/check-earthquake.ts
import { readFileSync } from 'node:fs';
import { Simulation } from '../src/simulation/Simulation';
import { deriveSeed } from '../src/dev/BatchRun';
import type { Encounter } from '../src/encounters/Encounter';

const SEEDS = 20;
const encounter = JSON.parse(readFileSync(new URL('../public/encounters/earthquake.json', import.meta.url), 'utf8')) as Encounter;
const priority: Record<string, number> = { h1: 4, h2: 3, mt: 2, ot: 1, m1: 4, m2: 3, r1: 1, r2: 2 };
const lasers = [{ at: 31550, soakers: 1 }, { at: 39100, soakers: 2 }, { at: 58700, soakers: 3 }, { at: 63700, soakers: 3 }, { at: 68700, soakers: 3 }, { at: 90850, soakers: 3 }, { at: 95850, soakers: 3 }, { at: 100850, soakers: 3 }, { at: 119400, soakers: 2 }, { at: 126950, soakers: 1 }];
const rounds = [24200, 31700, 51300, 59300, 64300, 83450, 91450, 96450, 111900, 119450];
const slamHitAts = [75200, 126950];
const damageOf = (area: string): number => (encounter.areas![area].resolution[0].effects[0] as { damage: { amount: number } }).damage.amount;
const soakDamage = damageOf('kefka-soak'), knockDamage = damageOf('knockdown-share'), frostDamage = damageOf('frost-aoe');
const tally = (counts: Map<string, number>, id: string): void => { counts.set(id, (counts.get(id) ?? 0) + 1); };

const problems = new Map<string, number>();
const note = (problem: string): void => { problems.set(problem, (problems.get(problem) ?? 0) + 1); };
const exactBearing = (p: { x: number; y: number }): number => ((Math.atan2(p.x, -p.y) * 180) / Math.PI + 360) % 360;
const bearing = (p: { x: number; y: number }): number => Math.round(exactBearing(p));

for (let index = 0; index < SEEDS; index += 1) {
  const sim = new Simulation(encounter, { seed: deriveSeed(5, index), replayOutcomes: new Map() });
  sim.start();
  const health = new Map<string, number>();
  const hit = lasers.map(() => new Set<string>());
  const layoutSeen = new Set<number>();
  const slamHit = new Set<string>();
  const soaks = new Map<string, number>(), knocks = new Map<string, number>();
  let slamBearing: number | undefined;
  let kefkaChecked = false;
  const crustSpent = new Set<string>();
  let rolesChecked = false;
  for (let tick = 0; tick < Math.ceil(encounter.duration / (1000 / 60)) + 60 && !sim.state.completed && sim.state.deaths.length === 0; tick += 1) {
    sim.tick(1000 / 60);
    const { players, enemies, tethers, time } = sim.state;

    if (!rolesChecked && time > 8300) {
      rolesChecked = true;
      for (let order = 1; order <= 8; order += 1) if (players.filter((p) => p.mechanicalRoles.includes(`bait-${order}`)).length !== 1) note(`soak order ${order} is not held by exactly one player`);
      for (const set of ['set-support', 'set-damage']) {
        const members = players.filter((p) => p.mechanicalRoles.includes(set));
        const flex = members.filter((p) => p.mechanicalRoles.includes('type-flex'));
        if (flex.length !== 1) { note(`${set} does not have exactly one flex`); continue; }
        const orderStatus = (p: typeof flex[0]) => p.statuses.find((s) => ['first', 'second', 'third'].includes(s.definitionId))?.definitionId;
        const pair = members.filter((p) => orderStatus(p) === orderStatus(flex[0]));
        if (pair.length !== 2 || pair.some((p) => priority[p.id] < priority[flex[0].id])) note(`${set} flex is not the later of its pair`);
      }
    }

    if (rounds.some((at) => time >= at && time < at + 17)) {
      const numbers = tethers.filter((t) => sim.state.casts.some((c) => c.sourceId === t.sourceId)).map((t) => Number(t.sourceId.slice(4)));
      for (const soaker of players.filter((p) => p.mechanicalRoles.includes('soaker'))) {
        const mine = soaker.mechanicalRoles.filter((r) => /^orb-\d$/.test(r)).map((r) => Number(r.slice(4)));
        const sorted = [...numbers].sort((a, b) => a - b);
        const want = soaker.mechanicalRoles.includes('type-damage') ? sorted[0] : soaker.mechanicalRoles.includes('type-support') ? sorted[sorted.length - 1] : sorted[sorted.length - 2];
        if (mine.length !== 1 || mine[0] !== want) note(`${soaker.id} picked orb ${mine} instead of ${want}`);
      }
    }

    for (const spawnedAt of [24100, 51200, 83400, 111900]) if (time > spawnedAt && time < spawnedAt + 20) {
      const orbs = enemies.filter((e) => /^orb-\d$/.test(e.id));
      const angles = orbs.map((e) => bearing(e.position));
      if (angles.some((angle, i) => i > 0 && angle <= angles[i - 1])) note('orbs are not numbered clockwise from north');
      const decoys = (ids: RegExp) => enemies.filter((e) => ids.test(e.id));
      const middle = decoys(/^decoy-[1-4]$/);
      const extra = decoys(/^decoy-[5-8]$/);
      if (middle.length !== 4 || new Set(middle.map((e) => bearing(e.position) % 90)).size !== 1) note('decoys do not share one cardinal or intercardinal layout');
      if (extra.length !== 4 || extra.some((e) => Math.abs((exactBearing(e.position) % 90) - 72.5) > 0.05 || Math.abs(Math.hypot(e.position.x, e.position.y) - 5.5) > 0.05)) note('extra decoys are not 17.5 degrees counterclockwise of the cardinals at radius 5.5');
      if (middle.length > 0) layoutSeen.add(bearing(middle[0].position) % 90);
    }

    const striker = enemies.find((e) => e.id === 'striker');
    if (striker && time > 121000) slamBearing = exactBearing(striker.position);
    const kefka = enemies.find((e) => e.id === 'kefka');
    if (kefka && !kefkaChecked) {
      kefkaChecked = true;
      const turned = (((kefka.facing! - (slamBearing ?? 0) - 180) % 360) + 360) % 360;
      if (Math.hypot(kefka.position.x, kefka.position.y) > 0.01 || Math.min(turned, 360 - turned) > 0.5) note('kefka does not spawn in the middle facing away from the slam position');
    }
    if (striker && slamHitAts.some((at) => time >= at - 10 && time < at - 10 + 17)) {
      const length = Math.hypot(striker.position.x, striker.position.y);
      for (const p of players) if (Math.abs(p.position.x * striker.position.y - p.position.y * striker.position.x) / length < 4) slamHit.add(p.id);
    }

    for (const p of players) {
      const before = health.get(p.id) ?? p.health;
      health.set(p.id, p.health);
            if (time > 9000 && !p.statuses.some((s) => s.definitionId === 'crust')) crustSpent.add(p.id);
      const lost = Math.round(before - p.health);
      if (time > 128500 && lost > 0) { if (lost === soakDamage) tally(soaks, p.id); else if (lost === knockDamage) tally(knocks, p.id); else note(lost === frostDamage ? 'a frost aoe hit someone' : `unexpected finale damage ${lost}`); }
      if (p.health < before) lasers.forEach((laser, i) => { if (time >= laser.at && time <= laser.at + 300) hit[i].add(p.id); });
    }
  }
  lasers.forEach((laser, i) => { if (hit[i].size !== laser.soakers) note(`laser ${i + 1} hit ${hit[i].size} players instead of its ${laser.soakers} soakers`); });
  for (const [name, counts] of [['soak', soaks], ['knock down', knocks]] as const) if (counts.size !== 8 || [...counts.values()].some((n) => n !== 1)) note(`not everyone took exactly one ${name}`);
  if (!kefkaChecked) note('kefka never spawned');
  if (slamHit.size > 0) note(`slam hit ${[...slamHit].join(', ')}`);
  if (crustSpent.size !== 8 || sim.state.players.some((p) => p.statuses.some((s) => s.definitionId === 'crust'))) note('not every crust was spent');
  if (!sim.state.completed || sim.state.failed) note('all-bot run did not complete');
}

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ` (${detail})`}`); if (!ok) failures += 1; }
check(`orb soak roles, picks, layouts and laser hits hold over ${SEEDS} seeds`, problems.size === 0, [...problems].map(([k, v]) => `${v}x ${k}`).join('; '));
process.exit(failures === 0 ? 0 : 1);
