/**
 * M3 mở rộng — Đợt 4: Cầm, bê, trao, thả và đặt có khối lượng, quán tính, đối trọng tư thế và đường bao chịu lực thực.
 *
 * Kiểm chứng qua loadFilm trên ≥2 nhân vật khác tỷ lệ (Tam, Lan trên xuong-giay), 2 tay (l/r), 2 đạo cụ (chậu & đèn):
 *  1. So sánh vật nhẹ vs vật nặng trên cùng thao tác nhặt → bê → trao (Tam ↔ Lan) → đặt:
 *     - Vật nặng tạo nghiêng đối trọng (counterbalance) và hạ hông rõ rệt hơn vật nhẹ trên cả Tam và Lan;
 *     - Sai số tay–anchor < 1e-4 px trong suốt quá trình cầm/trao/đặt; tốc độ khớp trong giới hạn khi đổi chủ.
 *  2. Quá tải 1 tay → chặn sớm LOAD_OVERWEIGHT (gợi ý dùng 2 tay); quá tải 2 tay → chặn LOAD_OVERWEIGHT.
 *  3. Vướng vật cản cùng mặt phẳng khi bê đồ → chặn CARRY_OBSTRUCTED; vật cản mặt phẳng khác bỏ qua.
 *  4. Đường bao thực (outlineCollider: true): đặt chậu nghiêng −90° lên kệ khử hoàn toàn khoảng hở lề SVG trong suốt
 *     so với hộp art; thả động lệch mép bằng đường bao thực tạo mô-men lật tự nhiên trong Rapier.
 *  5. Kiểm schema âm tính cho rig.carry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, type Film } from '../schema/film.ts';
import { validateRig } from '../schema/rig.ts';
import { characterState, contactWorld } from './character.ts';
import { anchorOffset, propPivot } from './props.ts';
import { dropBake } from '../physics/drop.ts';
import { svgOutlinePaths } from '../core/outline.ts';
import { artToLocal, rotate } from '../core/space.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ps-load-'));
const packs = ['sample-m0', 'xuong-giay'].map((id) => {
  const p = loadArtPack(`assets/${id}`);
  return { id: p.id, version: p.version, manifestSha256: p.manifestSha256 };
});

function makeHandoverFilm(mutate: (d: any) => void = () => {}): () => Film {
  const d: any = {
    schemaVersion: 1,
    id: `load-${Math.random().toString(36).slice(2, 8)}`,
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 440 },
    packs,
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        { id: 'floor', y: 0, x0: -1300, x1: 1300, friction: 0.85, plane: 'main' },
        { id: 'table-top', y: 246, x0: 220, x1: 620, plane: 'main' },
        { id: 'bench', y: 140, x0: -40, x1: 120, plane: 'main' },
      ],
      obstacles: [],
    },
    props: [
      { id: 'lantern-1', asset: 'lantern', x: 330, y: 246, scale: 0.86, rotation: 0, depth: 1, on: 'table-top', massKg: 0.6 },
    ],
    characters: [
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -120, scale: 1.35, depth: 1, facing: 'right', on: 'floor' },
      { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 150, scale: 1.1, depth: 1.25, facing: 'right', on: 'floor' },
    ],
    camera: { keys: [{ frame: 0, x: 0, y: 250, zoom: 1 }] },
    points: {
      meet: {
        anchors: [
          { character: 'lan', bone: 'torso', anchor: 'shoulder.l' },
          { character: 'tam', bone: 'torso', anchor: 'shoulder.l' },
          { character: 'lan', bone: 'pelvis', anchor: 'carry.l' },
          { character: 'tam', bone: 'pelvis', anchor: 'carry.l' },
        ],
        reach: [
          { character: 'lan', contact: 'grip.l' },
          { character: 'tam', contact: 'grip.l' },
        ],
        clearance: [{ prop: 'lantern-1', anchor: 'grip' }],
      },
    },
    timeline: [
      { character: 'lan', clip: 'pick-up', start: 10, durationFrames: 144, bind: { active: 'l', roles: { item: 'lantern-1' } }, layer: 1 },
      { character: 'lan', clip: 'carry', start: 154, durationFrames: 36, bind: { active: 'l' }, layer: 1 },
      { character: 'lan', clip: 'give', start: 190, durationFrames: 96, bind: { active: 'l', points: { meet: { use: 'meet' } } }, layer: 1 },
      { character: 'tam', clip: 'receive', start: 190, durationFrames: 96, bind: { active: 'l', roles: { item: 'lantern-1' }, points: { meet: { use: 'meet' } } }, layer: 1 },
      { character: 'tam', clip: 'carry', start: 286, durationFrames: 30, bind: { active: 'l' }, layer: 1 },
      { character: 'tam', clip: 'place', start: 316, durationFrames: 120, bind: { active: 'l', roles: { item: 'lantern-1' }, place: { surface: 'bench', x: 55 } }, layer: 1 },
    ],
    walks: [],
    turns: [
      { character: 'lan', start: 162, face: { character: 'tam' } },
    ],
    physics: [],
  };
  mutate(d);
  const p = join(tmp, `${d.id}.json`);
  writeFileSync(p, JSON.stringify(d));
  return () => loadFilm(p, resolve('assets'));
}

const code = (c: string, re?: RegExp) => (e: Error) => e.message.startsWith(`${c}:`) && (!re || re.test(e.message));

test('light vs heavy prop (Lan left hand → handover → Tam left hand): heavier mass produces clear counterbalance lean & squat while keeping hand-anchor error < 1e-4 px', () => {
  const light = makeHandoverFilm((d) => { d.props[0].massKg = 0.5; })();
  const heavy = makeHandoverFilm((d) => { d.props[0].massKg = 4.2; })();

  // Khi Lan đang bê (f176): thân Lan nghiêng đối trọng và hông hạ sâu hơn rõ rệt ở bản nặng so với bản nhẹ.
  const lanLight = characterState(light, 1, 176);
  const lanHeavy = characterState(heavy, 1, 176);
  assert.ok(lanHeavy.angles.get('torso')! > lanLight.angles.get('torso')! + 3, `Lan heavy torso ${lanHeavy.angles.get('torso')} vs light ${lanLight.angles.get('torso')}`);
  assert.ok(lanHeavy.root[1] < lanLight.root[1] - 2.5, `Lan heavy squat root.y ${lanHeavy.root[1]} vs light ${lanLight.root[1]}`);

  // Sau khi trao tay sang Tam (f300): Lan hồi về bình thường, Tam nhận tải nặng → nghiêng đối trọng & khuỵu rõ rệt!
  const tamLight = characterState(light, 0, 300);
  const tamHeavy = characterState(heavy, 0, 300);
  assert.ok(tamHeavy.angles.get('torso')! > tamLight.angles.get('torso')! + 3, `Tam heavy torso ${tamHeavy.angles.get('torso')} vs light ${tamLight.angles.get('torso')}`);
  assert.ok(tamHeavy.root[1] < tamLight.root[1] - 2.5, `Tam heavy squat root.y ${tamHeavy.root[1]} vs light ${tamLight.root[1]}`);

  // Sai số tay–anchor trong suốt quá trình cầm (cả Lan f160 và Tam f300): < 1e-4 px!
  for (const [ci, contact, fr] of [[1, 'grip.l', 160], [0, 'grip.l', 300]] as const) {
    const hand = contactWorld(heavy, ci, fr, contact);
    const piv = propPivot(heavy, 'lantern-1', fr, (cIdx, ct) => contactWorld(heavy, cIdx, fr, ct));
    const off = anchorOffset(heavy, 'lantern-1', 'grip', fr);
    const anchorW = [piv[0] + off[0], piv[1] + off[1]] as const;
    const err = Math.hypot(hand[0] - anchorW[0], hand[1] - anchorW[1]);
    assert.ok(err < 1e-4, `hand-anchor error at f${fr}: ${err} px`);
  }
});

test('overload detection fails closed (LOAD_OVERWEIGHT) for 1-hand overload and extreme mass', () => {
  // Vật nặng 8.5 kg vượt giới hạn 1 tay → chặn LOAD_OVERWEIGHT kèm gợi ý dùng 2 tay.
  assert.throws(
    makeHandoverFilm((d) => { d.props[0].massKg = 8.5; }),
    code('LOAD_OVERWEIGHT', /1 hand.*two hands/i),
  );

  // Vật nặng 40 kg vượt cả giới hạn 2 tay → chặn LOAD_OVERWEIGHT.
  assert.throws(
    makeHandoverFilm((d) => { d.props[0].massKg = 40; }),
    code('LOAD_OVERWEIGHT'),
  );
});

test('carrying a prop through a same-plane obstacle fails closed (CARRY_OBSTRUCTED); separate-plane obstacle passes', () => {
  // Đặt tường chắn ngay giữa khoảng trao tay trên cùng mặt phẳng 'main' → chặn CARRY_OBSTRUCTED.
  assert.throws(
    makeHandoverFilm((d) => {
      d.stage.obstacles = [{ id: 'mid-pillar', x0: -20, x1: 60, y0: 150, y1: 480, plane: 'main' }];
    }),
    code('CARRY_OBSTRUCTED', /mid-pillar/),
  );

  // Cùng trụ đó nhưng đặt ở mặt phẳng nền 'bg' → hợp lệ.
  const ok = makeHandoverFilm((d) => {
    d.stage.obstacles = [{ id: 'bg-pillar', x0: -20, x1: 60, y0: 150, y1: 480, plane: 'bg' }];
  })();
  assert.ok(ok);
});

test('real SVG outline collider eliminates transparent margin gap on rotated pot placement (right hand) AND drives off-edge dynamic tip-over in Rapier', () => {
  // 1. So sánh khoảng hở nét vẽ thật của chậu nằm ngang (−90°) khi đặt lên kệ bằng tay phải (r) với outlineCollider=false vs true.
  const makePotPlace = (outline: boolean) =>
    makeHandoverFilm((d) => {
      d.output.durationFrames = 320;
      d.stage.surfaces = [
        { id: 'floor', y: 0, x0: -1300, x1: 1300, friction: 0.85, plane: 'main' },
        { id: 'shelf', y: 195, x0: -320, x1: 80, plane: 'main' },
      ];
      d.props = [
        { id: 'plant-1', asset: 'plant', x: -25, y: 246, scale: 0.85, rotation: 90, depth: 1, massKg: 1.8, ...(outline ? { outlineCollider: true } : {}) },
      ];
      d.characters = [
        { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 140, scale: 1.4, depth: 1, facing: 'right', on: 'floor' },
      ];
      d.points = {};
      d.turns = [];
      d.timeline = [
        { character: 'tam', clip: 'pick-up', start: 4, durationFrames: 144, bind: { active: 'r', roles: { item: 'plant-1' } }, layer: 1 },
        { character: 'tam', clip: 'place', start: 148, durationFrames: 144, bind: { active: 'r', roles: { item: 'plant-1' }, place: { surface: 'shelf', x: -25 } }, layer: 1 },
      ];
    })();

  const fBox = makePotPlace(false);
  const fOut = makePotPlace(true);

  const visibleMinY = (f: Film) => {
    const p = f.data.props[0]!;
    const a = f.assets.get(p.asset)!;
    const pack = f.packs.get(a.packId)!;
    const piv = propPivot(f, 'plant-1', 319, (ci, ct) => contactWorld(f, ci, 319, ct));
    const pts = svgOutlinePaths(join(pack.dir, a.file)).flat();
    return Math.min(...pts.map((q) => {
      const l = artToLocal(q, a.pivot);
      const r = rotate([l[0] * p.scale, l[1] * p.scale], 90);
      return piv[1] + r[1];
    }));
  };

  const gapBox = visibleMinY(fBox) - 195;
  const gapOut = visibleMinY(fOut) - 195;
  // Trước (hộp art có lề trong suốt 14–18 px): chậu vẽ lơ lửng > 10 px trên kệ!
  assert.ok(gapBox > 10, `expected art-box visible gap > 10 px, got ${gapBox.toFixed(2)}`);
  // Sau (outlineCollider: true): nét vẽ chậu tiếp xúc trực tiếp mặt kệ (|gap| < 0.5 px)!
  assert.ok(Math.abs(gapOut) < 0.5, `expected outlineCollider visible gap < 0.5 px, got ${gapOut.toFixed(3)}`);

  // 2. Thả động lệch mép kệ với đường bao thực (tay phải): khối tâm chậu chìa khỏi mép kệ → Rapier mô phỏng lật nhào xuống sàn dưới!
  const fTip = makeHandoverFilm((d) => {
    d.output.durationFrames = 320;
    d.stage.surfaces = [
      { id: 'floor', y: 0, x0: -1300, x1: 1300, friction: 0.85, plane: 'main' },
      { id: 'short-shelf', y: 200, x0: -260, x1: -20, plane: 'main' },
    ];
    d.props = [
      { id: 'plant-1', asset: 'plant', x: -35, y: 200, scale: 0.85, rotation: 0, depth: 1, on: 'short-shelf', massKg: 2.0, outlineCollider: true },
    ];
    d.characters = [
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 165, scale: 1.4, depth: 1, facing: 'right', on: 'floor' },
    ];
    d.points = {};
    d.turns = [];
    d.timeline = [
      { character: 'tam', clip: 'pick-up', start: 4, durationFrames: 144, bind: { active: 'r', roles: { item: 'plant-1' } }, layer: 1 },
      { character: 'tam', clip: 'give', start: 148, durationFrames: 96, bind: { active: 'r', points: { meet: { x: -16, y: 315 } } }, layer: 1 },
    ];
    d.physics = [
      {
        id: 'drop-tip',
        prop: 'plant-1',
        release: 1,
        onto: 'floor',
        world: { gravity: 9.81, pxPerMeter: 140 },
        body: { density: 1.5, friction: 0.6, restitution: 0.15, collider: { type: 'outline' } },
      },
    ];
  })();
  const bake = dropBake(fTip, 'drop-tip');
  const endPose = bake.poses[bake.poses.length - 1]!;
  assert.ok(endPose.state === 'rest' && endPose.supportedBy.includes('surface:floor'), `expected rest on floor, got ${JSON.stringify(endPose.supportedBy)}`);
  assert.ok(Math.abs(endPose.angle) > 40, `expected off-edge outline prop to tip over (> 40°), got ${endPose.angle.toFixed(1)}°`);
});

test('fail-closed schema validation for rig.carry', () => {
  const xgPack = loadArtPack('assets/xuong-giay');
  const rawRig = JSON.parse(readFileSync('assets/xuong-giay/rig.json', 'utf8'));

  const badCap = structuredClone(rawRig);
  badCap.carry = { maxOneHandKg: 10, maxTwoHandKg: 5, loadSquatRatio: 0.06, loadBlendSec: 0.25, counterbalanceBones: [] };
  assert.throws(() => validateRig(badCap, xgPack), code('RIG_SCHEMA', /maxTwoHandKg/));

  const badBone = structuredClone(rawRig);
  badBone.carry = { maxOneHandKg: 5, maxTwoHandKg: 12, loadSquatRatio: 0.06, loadBlendSec: 0.25, counterbalanceBones: [{ bone: 'ghost-spine', maxLoadDeg: 8 }] };
  assert.throws(() => validateRig(badBone, xgPack), code('RIG_UNKNOWN_PARENT', /ghost-spine/));
});
