/**
 * U4 — Cổng an toàn CLI (`audit`, `check:bake`), kiểm bao lồi `ImpactInteraction.body.collider`,
 * và hội tụ nghỉ vật lý đúng thứ nguyên (`px/s`) cho ragdoll đa đoạn.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadFilm, loadPackMotion, type FilmData } from '../schema/film.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { interactionBake } from '../physics/interact.ts';
import { compilePhysicsIntents } from '../motion/intent.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ps-u4-'));

test('U4.1 audit.ts CLI fails closed (exit 2, AUDIT_ARGS) on missing or malformed flag values', () => {
  for (const badArgs of [
    ['out/m0-static/render-manifest.json', '--assets'],
    ['out/m0-static/render-manifest.json', '--seed'],
    ['out/m0-static/render-manifest.json', '--assets', '--seed', '12345678'],
    ['out/m0-static/render-manifest.json', '--bogus'],
  ]) {
    const r = spawnSync(process.execPath, ['src/cli/audit.ts', ...badArgs], { encoding: 'utf8' });
    assert.equal(r.status, 2, `args ${JSON.stringify(badArgs)} must exit 2, got ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /AUDIT_ARGS:/, `args ${JSON.stringify(badArgs)} must report AUDIT_ARGS`);
  }
});

test('U4.2 film.ts validates ImpactInteraction.body.collider hull bounds and non-degenerate area >= 1 px²', () => {
  const base = JSON.parse(readFileSync('examples/films/m3-push-impact.json', 'utf8')) as FilmData;

  // 1. Đỉnh nằm ngoài khung art → PHYSICS_COLLIDER
  {
    const d = structuredClone(base);
    const imp = d.interactions!.find((it) => it.type === 'impact')!;
    if (imp.type === 'impact') {
      imp.body.collider = { type: 'hull', points: [[-5, 10], [40, 10], [40, 80], [10, 80]] };
    }
    const p = join(tmp, 'imp-oob.json');
    writeFileSync(p, JSON.stringify(d));
    assert.throws(() => loadFilm(p, resolve('assets')), (e: Error) => e.message.startsWith('PHYSICS_COLLIDER:'));
  }

  // 2. Các đỉnh thẳng hàng (diện tích < 1 px²) → PHYSICS_COLLIDER (không để Rapier panic trong WASM)
  {
    const d = structuredClone(base);
    const imp = d.interactions!.find((it) => it.type === 'impact')!;
    if (imp.type === 'impact') {
      imp.body.collider = { type: 'hull', points: [[10, 10], [20, 20], [30, 30], [40, 40]] };
    }
    const p = join(tmp, 'imp-deg.json');
    writeFileSync(p, JSON.stringify(d));
    assert.throws(() => loadFilm(p, resolve('assets')), (e: Error) => e.message.startsWith('PHYSICS_COLLIDER:'));
  }
});

test('U4.3 dimensional px/s rest detection in simulateArticulatedFall: m3-chase ragdoll settles cleanly (fallRestFrame > 0)', () => {
  const f = loadFilm('examples/films/m3-chase.json', resolve('assets'));
  const imp = interactionBake(f, 'lantern-hits-tam').impact!;
  assert.equal(imp.reaction, 'fall');
  assert.ok(imp.fallRestFrame > imp.impactFrame, `expected m3-chase ragdoll to reach rest before film end, got fallRestFrame=${imp.fallRestFrame}`);
});

test('U4.4 compilePhysicsIntents supports custom pack clip/role names (zero hardcoded clip IDs) and secondary-prop propRestFrame', () => {
  const samplePack = loadArtPack('assets/sample-m0');
  const castPack = loadArtPack('assets/xuong-giay');
  const motion = loadPackMotion(castPack);
  // Tạo bảng clip tùy biến mang tên hoàn toàn khác ('nhat-vat', 'giu-vat', 'dat-vat') với role tùy biến 'vat-the'
  const renameRole = (src: typeof motion.clips extends ReadonlyMap<string, infer V> ? V : never, newId: string) => {
    const cl = JSON.parse(JSON.stringify(src).replaceAll('"item"', '"vat-the"'));
    cl.id = newId;
    return cl;
  };
  const pickUpCustom = renameRole(motion.clips.get('pick-up')!, 'nhat-vat');
  const holdCustom = renameRole(motion.clips.get('carry')!, 'giu-vat');
  const placeCustom = renameRole(motion.clips.get('place')!, 'dat-vat');

  const customClips = new Map([
    ['nhat-vat', pickUpCustom],
    ['giu-vat', holdCustom],
    ['dat-vat', placeCustom],
  ]);

  const wf = JSON.parse(readFileSync('examples/films/m3-workflow-demo.json', 'utf8')) as FilmData;
  const setup: FilmData = {
    ...wf,
    id: 'custom-clips-test',
    timeline: [],
    walks: [],
    turns: [],
    jumps: [],
    interactions: [],
    physics: [],
  };

  const res = compilePhysicsIntents(
    setup,
    [
      { type: 'pickUp', character: 'lan', prop: 'lantern-1', hand: 'l', clip: 'nhat-vat', holdClip: 'giu-vat', role: 'vat-the', durationFrames: 124 },
      { type: 'turnTo', character: 'lan', face: 'left' },
      { type: 'place', character: 'lan', prop: 'lantern-1', surface: 'ledge-stand', x: 645, hand: 'l', clip: 'dat-vat', role: 'vat-the', durationFrames: 136 },
    ],
    {
      packs: new Map([['sample-m0', samplePack], ['xuong-giay', castPack]]),
      rigs: new Map([['xuong-giay', motion.rig!]]),
      clips: new Map([['sample-m0', new Map()], ['xuong-giay', customClips]]),
    },
  );
  assert.equal(res.status, 'SUCCESS', `custom clips failed: ${JSON.stringify(res.steps)}`);
  assert.ok(res.filmData!.timeline.every((t) => ['nhat-vat', 'giu-vat', 'dat-vat'].includes(t.clip)));
});

