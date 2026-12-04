/**
 * U2 — Thế giới sân khấu thống nhất (Unified Stage, Obstacles, Planes & Multi-Prop Contact):
 * Kiểm chứng toàn bộ quy luật vật lý xuyên module trên ≥2 nhân vật (Tam, Lan) và ≥2 đạo cụ / mặt phẳng:
 *  1. Đi/chạy xuyên vật cản cùng plane → WALK_OBSTRUCTED (kèm tọa độ dừng an toàn); khác plane ('bg') → hợp lệ.
 *  2. Thả rơi (drop.ts): va bật với stage.obstacles cùng plane, cách ly 'bg', và tuân thủ prop.massKg khi va chạm hai vật.
 *  3. Đẩy/kéo (interact.ts): đẩy vật A tông trượt vật B cùng plane (bỏ qua 'bg'), đẩy vật qua mép kệ tự nghiêng rơi xuống sàn dưới,
 *     và chặn đẩy xuyên qua nhân vật khác đứng cùng plane.
 *  4. Nhảy (jump.ts): tự nâng vòng cung vượt rào thấp trên đất (cũng như hạ vòng cung chui trần thấp) + quét vật cản trong edgeFall.
 *  5. Mang tải (load.ts): đường cong tải nhân quả (0 trước frame grip) + giao cắt đa giác lồi SAT cho CARRY_OBSTRUCTED.
 *  6. Quét vật rơi trúng người (hits.ts): cách ly theo plane ('main' vs 'bg').
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, type Film, type FilmData } from '../schema/film.ts';
import { compilePhysicsIntents } from '../motion/intent.ts';
import { characterLoadAt } from '../motion/load.ts';
import { contactWorld, legsOf } from '../motion/character.ts';
import { propAngle, propPivot, propTimeline } from '../motion/props.ts';
import { dropBake } from './drop.ts';
import { interactionBake } from './interact.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ps-u2-'));
const packs = ['sample-m0', 'xuong-giay'].map((id) => {
  const p = loadArtPack(`assets/${id}`);
  return { id: p.id, version: p.version, manifestSha256: p.manifestSha256 };
});

function buildFilm(d: FilmData): Film {
  const p = join(tmp, `${d.id}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(p, JSON.stringify(d));
  return loadFilm(p, resolve('assets'));
}

function baseStage(): FilmData {
  return {
    schemaVersion: 1,
    id: 'u2-stage',
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 240 },
    packs,
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        { id: 'floor', y: 0, x0: -1200, x1: 1200, friction: 0.85, plane: 'main' },
        { id: 'bg-floor', y: 0, x0: -1200, x1: 1200, friction: 0.85, plane: 'bg' },
      ],
      obstacles: [],
    },
    props: [],
    characters: [
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -320, scale: 1.35, depth: 1, facing: 'right', on: 'floor' },
      { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 320, scale: 1.1, depth: 1, facing: 'left', on: 'floor' },
    ],
    camera: { keys: [{ frame: 0, x: 0, y: 240, zoom: 1, ease: 'linear' }, { frame: 239, x: 0, y: 240, zoom: 1 }] },
    timeline: [],
    walks: [],
    physics: [],
  };
}

test('U2.1 walk/run obstacle sweep (Tam & Lan): raw walks fail WALK_OBSTRUCTED; moveTo brakes with INTERRUPTED/WALK_BLOCKED; bg wall passes', () => {
  for (const [who, fromX, toX] of [['tam', -320, 220], ['lan', 320, -220]] as const) {
    const blocked = baseStage();
    blocked.stage.obstacles = [{ id: 'pillar', x0: -30, x1: 30, y0: 0, y1: 240, plane: 'main' }];

    // 1. Dữ liệu walks thô viết tay cố đi xuyên trụ → fail-closed WALK_OBSTRUCTED kèm tọa độ dừng gợi ý
    const rawBlocked = structuredClone(blocked);
    rawBlocked.walks = [{ character: who, start: 6, toX, speed: 120 }];
    assert.throws(() => buildFilm(rawBlocked), /WALK_OBSTRUCTED.*stop at x/i);

    // 2. Biên dịch ý định moveTo (hợp đồng T4 trong PLAN.md) → tự hãm dừng an toàn trước trụ, trả INTERRUPTED / WALK_BLOCKED
    const res = compilePhysicsIntents(blocked, [{ type: 'moveTo', character: who, start: 6, toX, speed: 120 }]);
    assert.equal(res.status, 'INTERRUPTED', `${who} should brake safely before same-plane pillar`);
    assert.equal(res.steps[0]!.code, 'WALK_BLOCKED', `${who}: ${res.steps[0]!.reason}`);
    assert.equal(typeof res.steps[0]!.metrics?.blockedFrame, 'number');
    void fromX;
  }

  // Cùng trụ đó trên mặt phẳng nền 'bg' → cả Tam và Lan đi qua bình thường!
  const bgOk = baseStage();
  bgOk.stage.obstacles = [{ id: 'bg-pillar', x0: -30, x1: 30, y0: 0, y1: 240, plane: 'bg' }];
  const resOk = compilePhysicsIntents(bgOk, [
    { type: 'moveTo', character: 'tam', start: 6, toX: 120, speed: 120 },
    { type: 'moveTo', character: 'lan', start: 6, toX: -120, speed: 120 },
  ]);
  assert.equal(resOk.status, 'SUCCESS', JSON.stringify(resOk.steps));
});

test('U2.2 drop.ts obstacles, plane isolation & prop.massKg momentum transfer', () => {
  // 1. Thả vật va vào tường cùng plane 'main' → ghi nhận tiếp xúc `obstacle:wall` và bật ngược thay vì xuyên tường; 'bg' bỏ qua.
  const makeDropWall = (obsPlane: 'main' | 'bg') => {
    const d = baseStage();
    d.stage.surfaces.push({ id: 'stand', y: 180, x0: -450, x1: -165, friction: 0.85, plane: 'main' });
    d.stage.surfaces.push({ id: 'pedestal', y: 295, x0: -320, x1: -130, friction: 0.85, plane: 'main' });
    d.props = [{ id: 'lantern-1', asset: 'lantern', x: -175, y: 295, scale: 0.85, rotation: 0, depth: 1, on: 'pedestal', massKg: 2.5 }];
    d.stage.obstacles = [{ id: 'wall', x0: -160, x1: -98, y0: 0, y1: 110, plane: obsPlane }];
    d.characters[0]!.on = 'stand';
    d.characters[0]!.x = -345;
    const res = compilePhysicsIntents(d, [
      { type: 'pickUp', character: 'tam', prop: 'lantern-1', hand: 'l', durationFrames: 120 },
      { type: 'moveTo', character: 'tam', toX: -235, speed: 100 },
      // Vung tay sang phải buông ở [-95, 420]: đèn rơi chéo xuống đập vào mặt trái tường [-55..15, 0..280] rồi bật xuống floor!
      { type: 'drop', character: 'tam', prop: 'lantern-1', onto: 'floor', hand: 'l', point: [-95, 420], durationFrames: 64 },
    ]);
    assert.equal(res.status, 'SUCCESS', `${obsPlane}: ${JSON.stringify(res.steps.at(-1))}`);
    return res.film!;
  };

  const fMain = makeDropWall('main');
  const fBg = makeDropWall('bg');
  const bMain = dropBake(fMain, 'drop-3');
  const bBg = dropBake(fBg, 'drop-3');
  assert.ok(
    bMain.contacts.some((c) => c.other === 'obstacle:wall'),
    `expected drop to contact obstacle:wall on main plane, got ${JSON.stringify(bMain.contacts)}`,
  );
  assert.ok(
    !bBg.contacts.some((c) => c.other === 'obstacle:wall'),
    'bg obstacle must not collide with main-plane drop',
  );

  // 2. Tuân thủ `prop.massKg` trong drop.ts: Lan thả `lantern-1` (nặng 5.5 kg vs nhẹ 0.4 kg) va vào `plant-1` của Tam đang nghỉ trên sàn!
  const runCollideMass = (lanternKg: number, plantKg: number) => {
    const raw = JSON.parse(readFileSync('examples/films/m3-collide.json', 'utf8')) as FilmData;
    raw.stage.surfaces.push({ id: 'lan-step', y: 120, x0: -900, x1: -340 });
    raw.characters[1]!.on = 'lan-step';
    raw.timeline.find((t) => t.clip === 'give')!.bind.points = { meet: { x: -245, y: 480 } };
    raw.props.find((q) => q.id === 'plant-1')!.massKg = plantKg;
    raw.props.find((q) => q.id === 'lantern-1')!.massKg = lanternKg;
    const film = buildFilm(raw);
    const plantBake = dropBake(film, 'drop-plant');
    const xBeforeHit = plantBake.poses.find((q) => q.state === 'rest')!.x;
    const xEnd = plantBake.poses.at(-1)!.x;
    return Math.abs(xEnd - xBeforeHit);
  };

  const shiftHeavyHitsLight = runCollideMass(5.5, 0.4);
  const shiftLightHitsHeavy = runCollideMass(0.4, 5.5);
  assert.ok(
    shiftHeavyHitsLight > shiftLightHitsHeavy + 40,
    `prop.massKg must govern drop collision impulse: 5.5kg→0.4kg shifted ${shiftHeavyHitsLight.toFixed(2)} px vs 0.4kg→5.5kg ${shiftLightHitsHeavy.toFixed(2)} px`,
  );
});

test('U2.3 interact.ts multi-prop push, ledge tip-over & same-plane character blocking (Tam & Lan)', () => {
  // 1. Đẩy vật A tông trượt vật B cùng plane 'main', trong khi vật C ở plane 'bg' đứng yên!
  {
    const d = baseStage();
    d.props = [
      { id: 'crate-a', asset: 'table', x: -160, y: 0, scale: 0.95, rotation: 0, depth: 1, on: 'floor', massKg: 6.0, outlineCollider: true },
      { id: 'pot-b', asset: 'plant', x: 75, y: 0, scale: 0.9, rotation: 0, depth: 1, on: 'floor', massKg: 2.0, outlineCollider: true },
      { id: 'pot-bg', asset: 'plant', x: 75, y: 0, scale: 0.9, rotation: 0, depth: 2, on: 'bg-floor', massKg: 2.0, outlineCollider: true },
    ];
    d.characters[0]!.x = -465;
    d.characters[1]!.x = 680;
    const res = compilePhysicsIntents(d, [
      { id: 'push-ab', type: 'push', character: 'tam', prop: 'crate-a', start: 8, durationFrames: 64, forceN: 165, direction: 1, hand: 'l', propFriction: 0.32 },
    ]);
    assert.equal(res.status, 'SUCCESS', JSON.stringify(res.steps));
    const f = res.film!;
    const last = f.data.output.durationFrames - 1;
    const potBX = propPivot(f, 'pot-b', last, (ci, ct) => contactWorld(f, ci, last, ct))[0];
    const potBgX = propPivot(f, 'pot-bg', last, (ci, ct) => contactWorld(f, ci, last, ct))[0];
    assert.ok(potBX > 110, `expected pushed crate-a to knock same-plane pot-b forward from x=75, got ${potBX.toFixed(1)}`);
    assert.equal(potBgX, 75, 'bg prop must remain untouched');
  }

  // 2. Đẩy vật qua mép kệ cao (`bench` x1 = -120): khi khối tâm vượt mép kệ, vật mở khóa xoay, lật rơi xuống `floor` (y ≈ 0), nhân vật nhả tay an toàn!
  {
    const d = baseStage();
    d.stage.surfaces.push({ id: 'ledge-shelf', y: 115, x0: -450, x1: -145, friction: 0.85, plane: 'main' });
    d.props = [
      { id: 'pot-edge', asset: 'plant', x: -205, y: 115, scale: 0.85, rotation: 0, depth: 1, on: 'ledge-shelf', massKg: 2.2, outlineCollider: true },
    ];
    d.characters[0]!.x = -380;
    const res = compilePhysicsIntents(d, [
      { id: 'push-off-ledge', type: 'push', character: 'tam', prop: 'pot-edge', start: 8, durationFrames: 48, forceN: 95, direction: 1, hand: 'l', propFriction: 0.3 },
    ]);
    assert.ok(res.status === 'SUCCESS' || res.status === 'INTERRUPTED', JSON.stringify(res.steps));
    const f = res.film!;
    const last = f.data.output.durationFrames - 1;
    const endPiv = propPivot(f, 'pot-edge', last, (ci, ct) => contactWorld(f, ci, last, ct));
    const endAng = propAngle(f, 'pot-edge', last);
    assert.ok(endPiv[1] < 60, `expected pot pushed off ledge (y=115) to fall onto floor, got y=${endPiv[1].toFixed(1)}`);
    assert.ok(Math.abs(endAng) > 10, `expected pot pushed off ledge to tip/rotate, got angle=${endAng.toFixed(1)}°`);
  }

  // 3. Đẩy vật đụng nhân vật khác đứng cùng plane 'main' → bị chặn lại (không xuyên người); nếu nhân vật kia ở 'bg' → đi xuyên qua hình chiếu!
  for (const lanOn of ['floor', 'bg-floor'] as const) {
    const d = baseStage();
    d.props = [
      { id: 'crate-block', asset: 'table', x: -120, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 5.0, outlineCollider: true },
    ];
    d.characters[0]!.x = -440;
    d.characters[1]!.x = 125;
    d.characters[1]!.on = lanOn;
    const res = compilePhysicsIntents(d, [
      { id: 'push-toward-lan', type: 'push', character: 'tam', prop: 'crate-block', start: 8, durationFrames: 68, forceN: 165, direction: 1, hand: 'l', propFriction: 0.32 },
    ]);
    assert.ok(res.film, JSON.stringify(res.steps));
    const bake = interactionBake(res.film!, 'push-toward-lan');
    if (lanOn === 'floor') {
      assert.equal(bake.push!.blockedByWall, true, 'same-plane character must physically block pushed crate');
      assert.ok(bake.push!.displacementPx < 95, `crate should stop before Lan at x=125, disp=${bake.push!.displacementPx.toFixed(1)}`);
    } else {
      assert.equal(bake.push!.blockedByWall, false, 'bg character must not block main-plane push');
      assert.ok(bake.push!.displacementPx > 120, `crate should slide past bg Lan, disp=${bake.push!.displacementPx.toFixed(1)}`);
    }
  }
});

test('U2.4 jump.ts raises arc to vault over low ground hurdle (Tam & Lan) and sweeps obstacles during edgeFall', () => {
  // 1. Cả Tam và Lan tự nâng vòng cung nhảy vượt rào chắn thấp cao 72 px trên sàn (vòng cung mặc định ~50 px sẽ va rào, nâng cung sẽ qua!)
  for (const [who, startX, toX] of [['tam', -135, 135], ['lan', 115, -115]] as const) {
    const d = baseStage();
    d.characters[0]!.x = startX;
    d.characters[1]!.x = startX;
    d.stage.obstacles = [{ id: 'low-hurdle', x0: -12, x1: 12, y0: 0, y1: 72, plane: 'main' }];
    const res = compilePhysicsIntents(d, [{ type: 'jumpTo', character: who, start: 8, toSurface: 'floor', toX }]);
    assert.equal(res.status, 'SUCCESS', `${who} should vault 72px hurdle by raising jump arc: ${JSON.stringify(res.steps)}`);
  }

  // 2. Chế độ allowEdgeFall: nếu đường rơi xuống hố va phải vật cản cùng plane → chặn JUMP_OBSTRUCTED!
  {
    const d = baseStage();
    d.stage.surfaces = [
      { id: 'left-bank', y: 0, x0: -900, x1: -115, friction: 0.85, plane: 'main' },
      { id: 'right-ledge', y: 55, x0: 105, x1: 900, friction: 0.85, plane: 'main' },
      { id: 'pit-floor', y: -120, x0: -900, x1: 900, friction: 0.85, plane: 'main' },
    ];
    d.stage.obstacles = [{ id: 'pit-spike-box', x0: 40, x1: 110, y0: -60, y1: 10, plane: 'main' }];
    d.characters[0]!.on = 'left-bank';
    d.characters[0]!.x = -190;
    d.characters[1]!.on = 'right-ledge';
    const res = compilePhysicsIntents(d, [
      { type: 'jumpTo', character: 'tam', start: 10, toSurface: 'right-ledge', toX: 102, mode: 'allowEdgeFall', fallOnto: 'pit-floor' },
    ]);
    assert.equal(res.status, 'FAILED');
    assert.equal(res.steps[0]!.code, 'JUMP_OBSTRUCTED', res.steps[0]!.reason);
  }
});

test('U2.5 load.ts causal load curve (0 lean/squat before grip frame) & SAT rotated polygon carry obstacle check', () => {
  const d = baseStage();
  d.stage.surfaces.push({ id: 'bench', y: 120, x0: -400, x1: 400, friction: 0.85, plane: 'main' });
  d.props = [{ id: 'heavy-lantern', asset: 'lantern', x: -165, y: 120, scale: 0.85, rotation: 0, depth: 1, on: 'bench', massKg: 4.2 }];
  d.characters[0]!.x = -330;
  const res = compilePhysicsIntents(d, [
    { type: 'pickUp', character: 'tam', prop: 'heavy-lantern', start: 20, hand: 'l', durationFrames: 124 },
  ]);
  assert.equal(res.status, 'SUCCESS', JSON.stringify(res.steps));
  const f = res.film!;
  const gripSeg = propTimeline(f).get('heavy-lantern')!.find((s) => s.holders.length > 0)!;
  const L = legsOf(f.rigs.get('xuong-giay')!, f.packs.get('xuong-giay')!, 'tam')[0]!.L;

  for (let fr = 0; fr < gripSeg.from; fr++) {
    const ld = characterLoadAt(f, 0, fr, L);
    assert.equal(ld.loadRatio, 0, `expected causal 0 load before grip frame ${gripSeg.from}, got ${ld.loadRatio} at f=${fr}`);
  }
  assert.ok(characterLoadAt(f, 0, gripSeg.from + 12, L).loadRatio > 0.5, 'expected full counterbalance ramp after grip');

  // Kiểm SAT vs AABB khi cầm vật nghiêng -45°: góc hộp AABB chồng lên obstacle nhưng đa giác xoay thực tế tách hẳn khỏi obstacle!
  const satData = baseStage();
  satData.stage.surfaces.push({ id: 'shelf', y: 145, x0: -400, x1: 400, friction: 0.85, plane: 'main' });
  satData.props = [{ id: 'tilted', asset: 'lantern', x: -155, y: 145, scale: 0.85, rotation: -45, depth: 1, massKg: 1.5 }];
  satData.characters[0]!.x = -235;
  satData.timeline = [
    { character: 'tam', clip: 'pick-up', start: 10, durationFrames: 124, bind: { active: 'l', roles: { item: 'tilted' } }, layer: 1 },
    { character: 'tam', clip: 'carry', start: 134, durationFrames: 106, bind: { active: 'l' }, layer: 1 },
  ];
  const fBase = buildFilm(satData);
  const a = fBase.assets.get('lantern')!;
  const hull = [
    [0, 0],
    [a.width, 0],
    [a.width, a.height],
    [0, a.height],
  ] as [number, number][];
  // Tìm đỉnh phải nhất (maxX) trong toàn bộ quỹ đạo cầm nghiêng -45°: góc trên-phải AABB tại đúng frame cực đại đó là tam giác rỗng ngoài bao lồi xoay -45°!
  let peakMaxX = -Infinity;
  let peakMaxY = -Infinity;
  for (let fr = 0; fr < satData.output.durationFrames; fr++) {
    const piv = propPivot(fBase, 'tilted', fr, (ci, ct) => contactWorld(fBase, ci, fr, ct));
    const worldPts = hull.map(([qx, qy]) => {
      const dx = (qx - a.pivot[0]) * 0.85;
      const dy = (a.pivot[1] - qy) * 0.85;
      const rad = (-45 * Math.PI) / 180;
      return [piv[0] + dx * Math.cos(rad) - dy * Math.sin(rad), piv[1] + dx * Math.sin(rad) + dy * Math.cos(rad)] as const;
    });
    const mx = Math.max(...worldPts.map((q) => q[0]));
    const my = Math.max(...worldPts.map((q) => q[1]));
    if (mx > peakMaxX) peakMaxX = mx;
    if (my > peakMaxY) peakMaxY = my;
  }
  satData.stage.obstacles = [{ id: 'corner-nook', x0: peakMaxX - 5, x1: peakMaxX + 20, y0: peakMaxY - 5, y1: peakMaxY + 20, plane: 'main' }];
  assert.doesNotThrow(() => buildFilm(satData), 'SAT carry check must not false-positive in empty corner of rotated AABB');
});

test('U2.6 hits.ts plane isolation: main-plane falling prop ignores character standing on bg plane', () => {
  const makeHitScene = (lanSurface: 'floor' | 'bg-floor') => {
    const d = baseStage();
    d.stage.surfaces.push({ id: 'high-deck', y: 260, x0: -500, x1: -120, friction: 0.85, plane: 'main' });
    d.stage.surfaces.push({ id: 'deck-prop', y: 380, x0: -450, x1: -120, friction: 0.85, plane: 'main' });
    d.props = [{ id: 'pot', asset: 'plant', x: -155, y: 380, scale: 0.85, rotation: 0, depth: 1, on: 'deck-prop' }];
    d.characters[0]!.on = 'high-deck';
    d.characters[0]!.x = -325;
    d.characters[1]!.x = 15;
    d.characters[1]!.on = lanSurface;
    return compilePhysicsIntents(d, [
      { type: 'pickUp', character: 'tam', prop: 'pot', start: 4, hand: 'l', durationFrames: 120 },
      { type: 'moveTo', character: 'tam', toX: -180, speed: 95 },
      // Tam đứng ở mép high-deck (x=-180, y=260) vươn tay buông chậu qua mép kệ (x=-25) rơi thẳng xuống Lan ở x=15!
      { type: 'drop', character: 'tam', prop: 'pot', onto: 'floor', hand: 'l', point: [-25, 495], durationFrames: 76 },
    ]);
  };

  const hitMain = makeHitScene('floor');
  assert.equal(hitMain.status, 'FAILED', JSON.stringify(hitMain.steps));
  assert.equal(hitMain.steps.at(-1)!.code, 'PHYSICS_HITS_CHARACTER', hitMain.steps.at(-1)!.reason);

  const passBg = makeHitScene('bg-floor');
  assert.equal(passBg.status, 'SUCCESS', `bg character must not trigger PHYSICS_HITS_CHARACTER: ${JSON.stringify(passBg.steps)}`);
});
