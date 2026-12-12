/**
 * U3 — Địa hình cong nhất quán, tất định xuyên kiến trúc & bóng tiếp xúc động toàn diện:
 * Kiểm chứng trên ≥2 nhân vật (Tam, Lan) và ≥2 đạo cụ (lantern, plant):
 *  1. walk.ts: thành phần trọng lực dọc dốc g·sin(θ) làm tăng quãng phanh khi đổ dốc và tăng quãng lấy đà khi leo dốc trên mặt arch;
 *     không còn lũy thừa số mũ phân số `** 1.5` gây lệch ULP giữa các kiến trúc CPU.
 *  2. props.ts: `placePivot` hỗ trợ đặt đạo cụ có kiểm soát trực tiếp lên mặt cầu cong `arch` (tiếp tuyến chính xác, không xuyên mặt cầu).
 *  3. interact.ts: khép chân trả quyền điều khiển (`push`/`pull` & `impact` `recover`) trên mặt cầu cong tính theo chiều dài cung `xAt(arc(...))`
 *     nên độ giật đế giày tại `controlEnd` = 0 px.
 *  4. sample.ts: bóng tiếp xúc nghiêng theo mặt cong `arch`, cắt gọn ở mép vực `[x0, x1]`, trải dưới thân khi ngã `ragdoll`,
 *     và sinh bóng tiếp xúc động `shadow:prop:<id>` co/mờ theo độ cao dưới đạo cụ.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, type Film, type FilmData } from '../schema/film.ts';
import { terrainOf } from '../core/terrain.ts';
import { artToLocal, rotate } from '../core/space.ts';
import { compilePhysicsIntents } from './intent.ts';
import { rigLegLength, walkSegments } from './walk.ts';
import { contactWorld } from './character.ts';
import { propAngle, propPivot } from './props.ts';
import { propOutlineArt } from './load.ts';
import { interactionBake } from '../physics/interact.ts';
import { cameraAt, projectAt, sampleFrame } from '../scene/sample.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ps-u3-'));
const packs = ['sample-m0', 'xuong-giay'].map((id) => {
  const p = loadArtPack(`assets/${id}`);
  return { id: p.id, version: p.version, manifestSha256: p.manifestSha256 };
});

function buildFilm(d: FilmData): Film {
  const p = join(tmp, `${d.id}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(p, JSON.stringify(d));
  return loadFilm(p, resolve('assets'));
}

function archStage(): FilmData {
  return {
    schemaVersion: 1,
    id: 'u3-arch',
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 360 },
    packs,
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        {
          id: 'bridge',
          y: 0,
          x0: -480,
          x1: 480,
          arch: { from: -360, to: 360, rise: 95 },
          friction: 0.72,
          plane: 'main',
        },
      ],
      obstacles: [],
      contactShadows: { opacity: 0.3, fill: '#1a1410', radiusScale: 1 },
    },
    props: [],
    characters: [
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -340, scale: 1.35, depth: 1, facing: 'right', on: 'bridge' },
      { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 340, scale: 1.1, depth: 1, facing: 'left', on: 'bridge' },
    ],
    camera: { keys: [{ frame: 0, x: 0, y: 240, zoom: 1, ease: 'linear' }, { frame: 359, x: 0, y: 240, zoom: 1 }] },
    timeline: [],
    walks: [],
    physics: [],
  };
}

test('U3.1 walk.ts slope gravity g*sin(theta) on arch (Tam & Lan) + zero fractional ** operators', () => {
  // 1. Không còn toán tử lũy thừa mũ thập phân (** 1.5, ** 0.5) trong walk.ts và jump.ts.
  for (const rel of ['src/motion/walk.ts', 'src/motion/jump.ts']) {
    const src = readFileSync(rel, 'utf8');
    assert.ok(!/\*\*\s*\d+\.\d+/.test(src), `${rel} must not use fractional ** exponentiation`);
  }

  // 2. Trên sườn cầu dốc (friction 0.45, rise 48 trên [-360, 360]): chạy ĐỔ DỐC có quãng phanh dài hơn hẳn chạy LEO DỐC!
  for (const [charId, speed] of [['tam', 82], ['lan', 75]] as const) {
    const mkSlopeRun = (fromX: number, toX: number) => {
      const d = archStage();
      d.stage.surfaces[0] = {
        id: 'bridge',
        y: 0,
        x0: -560,
        x1: 560,
        arch: { from: -360, to: 360, rise: 48 },
        friction: 0.45,
        plane: 'main',
      };
      const ci = d.characters.findIndex((c) => c.id === charId);
      d.characters = [d.characters[ci]!];
      d.characters[0]!.x = fromX;
      d.characters[0]!.facing = toX > fromX ? 'right' : 'left';
      return compilePhysicsIntents(d, [{ type: 'moveTo', character: charId, start: 4, toX, speed }]);
    };

    const upRes = mkSlopeRun(-280, -30);
    const downRes = mkSlopeRun(30, 280);
    assert.equal(upRes.status, 'SUCCESS', JSON.stringify(upRes.steps));
    assert.equal(downRes.status, 'SUCCESS', JSON.stringify(downRes.steps));
    // Cùng độ dài cung đối xứng: khi ĐỔ DỐC, trọng lực kéo xuôi chiều làm quãng phanh `brakeDistancePx` DÀI HƠN HẲN khi LEO DỐC!
    const upBrake = walkSegments(upRes.film!, 0, rigLegLength(upRes.film!, 0))[0]!.brakeDistance!;
    const downBrake = walkSegments(downRes.film!, 0, rigLegLength(downRes.film!, 0))[0]!.brakeDistance!;
    assert.ok(
      downBrake > upBrake * 1.25,
      `${charId}: downhill braking (${downBrake.toFixed(1)} px) must exceed uphill braking (${upBrake.toFixed(1)} px) on arch`,
    );
  }
});

test('U3.2 props.ts placePivot on curved arch surface (Tam & Lan × lantern & plant) + PROP_PLACE_OFF_SURFACE guard', () => {
  for (const [charId, propAsset, propScale, benchY, startX, pickX, placeX] of [
    ['tam', 'lantern', 0.82, 95, -390, -255, -75],
    ['lan', 'plant', 0.85, 135, 345, 255, 75],
  ] as const) {
    const d = archStage();
    d.output.durationFrames = 480;
    d.stage.surfaces = [
      { id: 'floor', y: 0, x0: -560, x1: 560, friction: 0.85, plane: 'main' },
      { id: 'arch-bench', y: benchY, x0: -320, x1: 320, arch: { from: -240, to: 240, rise: 42 }, friction: 0.85, plane: 'main' },
      { id: 'side-stand', y: benchY + 20, x0: -480, x1: 480, friction: 0.85, plane: 'main' },
    ];
    d.props = [
      { id: 'item-1', asset: propAsset, x: pickX, y: benchY + 20, scale: propScale, rotation: 0, depth: 1, on: 'side-stand', massKg: 2.0, outlineCollider: true },
    ];
    const ci = d.characters.findIndex((c) => c.id === charId);
    d.characters = [d.characters[ci]!];
    d.characters[0]!.on = 'floor';
    d.characters[0]!.x = startX;

    // Nhặt từ kệ → đi tới bàn vòm cong `arch-bench` → ĐẶT trực tiếp lên mặt vòm cong `arch-bench` → nhặt lại từ mặt vòm cong!
    const res = compilePhysicsIntents(d, [
      { id: 'pick-1', type: 'pickUp', character: charId, prop: 'item-1', hand: 'l', durationFrames: 124 },
      { id: 'walk-1', type: 'moveTo', character: charId, toX: placeX + (charId === 'tam' ? -152 : 95), speed: 100 },
      { id: 'place-arch', type: 'place', character: charId, prop: 'item-1', surface: 'arch-bench', x: placeX, hand: 'l', durationFrames: 144 },
      { id: 'pick-2', type: 'pickUp', character: charId, prop: 'item-1', hand: 'l', durationFrames: 124 },
    ]);
    assert.equal(res.status, 'SUCCESS', `${charId}/${propAsset}: ${JSON.stringify(res.steps.at(-1))}`);

    const f = res.film!;
    const placeEnd = res.steps.find((s) => s.id === 'place-arch')!.endFrame;
    const piv = propPivot(f, 'item-1', placeEnd, (idx, ct) => contactWorld(f, idx, placeEnd, ct));
    const ang = propAngle(f, 'item-1', placeEnd);
    const asset = f.assets.get(propAsset)!;
    const T = terrainOf(f.data.stage.surfaces.find((s) => s.id === 'arch-bench')!);
    const corners = propOutlineArt(f, 'item-1').map((pt) => {
      const l = artToLocal(pt, asset.pivot);
      const r = rotate([l[0] * propScale, l[1] * propScale], ang);
      return [piv[0] + r[0], piv[1] + r[1]] as const;
    });
    const clearances = corners.map(([wx, wy]) => wy - T.height(wx));
    const minClearance = Math.min(...clearances);
    assert.ok(minClearance >= -0.25, `${charId}/${propAsset}: placed prop penetrated arch by ${minClearance.toFixed(3)} px`);
    assert.ok(minClearance <= 1.5, `${charId}/${propAsset}: placed prop floats ${minClearance.toFixed(3)} px above arch`);
  }

  // Đặt ngoài mép mặt cầu cong `arch-bench` [-320, 320] → báo PROP_PLACE_OFF_SURFACE!
  const dOff = archStage();
  dOff.stage.surfaces = [
    { id: 'floor', y: 0, x0: -560, x1: 560, friction: 0.85, plane: 'main' },
    { id: 'arch-bench', y: 95, x0: -320, x1: 320, arch: { from: -240, to: 240, rise: 42 }, friction: 0.85, plane: 'main' },
    { id: 'side-stand', y: 115, x0: -520, x1: 520, friction: 0.85, plane: 'main' },
  ];
  dOff.props = [{ id: 'item-1', asset: 'lantern', x: -255, y: 115, scale: 0.82, rotation: 0, depth: 1, on: 'side-stand', massKg: 2.0, outlineCollider: true }];
  dOff.characters = [dOff.characters[0]!];
  dOff.characters[0]!.on = 'floor';
  dOff.characters[0]!.x = -390;
  const resOff = compilePhysicsIntents(dOff, [
    { type: 'pickUp', character: 'tam', prop: 'item-1', hand: 'l', durationFrames: 124 },
    { type: 'place', character: 'tam', prop: 'item-1', surface: 'arch-bench', x: -390, hand: 'l', durationFrames: 124 },
  ]);
  assert.equal(resOff.status, 'FAILED');
  assert.ok(['FILM_NOT_ON_SURFACE', 'PROP_PLACE_OFF_SURFACE'].includes(resOff.steps.at(-1)!.code!));
});

test('U3.3 interact.ts zero-jump foot handover on curved arch for push & recover (Tam & Lan)', () => {
  for (const [charId, dir, walkTo] of [
    ['tam', 1, 175],
    ['lan', -1, -165],
  ] as const) {
    // 1. Push trên cầu cong `bridge` (đạo cụ đặt trên bệ phẳng cao y=55 kề đỉnh vòm → nhân vật đứng trên mặt cầu cong `bridge` đẩy rồi bàn giao sang moveTo!)
    const d = archStage();
    d.output.durationFrames = 360;
    d.stage.surfaces = [
      { id: 'bridge', y: 0, x0: -480, x1: 480, arch: { from: -340, to: 340, rise: 55 }, friction: 0.82, plane: 'main' },
      { id: 'deck', y: 55, x0: -480, x1: 480, friction: 0.72, plane: 'main' },
    ];
    d.props = [
      { id: 'crate', asset: 'table', x: dir > 0 ? 45 : -45, y: 55, scale: 0.95, rotation: 0, depth: 1, on: 'deck', massKg: 4.5, outlineCollider: true },
    ];
    const ci = d.characters.findIndex((c) => c.id === charId);
    d.characters = [d.characters[ci]!];
    d.characters[0]!.on = 'bridge';
    d.characters[0]!.x = dir > 0 ? -245 : 235;
    d.characters[0]!.facing = dir > 0 ? 'right' : 'left';

    const res = compilePhysicsIntents(d, [
      { id: 'arch-push', type: 'push', character: charId, prop: 'crate', durationFrames: 42, forceN: 120, direction: dir, hand: 'l' },
      { id: 'post-walk', type: 'moveTo', character: charId, toX: walkTo, speed: 95 },
    ]);
    assert.equal(res.status, 'SUCCESS', `${charId} push on arch: ${JSON.stringify(res.steps.at(-1))}`);
    const f = res.film!;
    const ce = interactionBake(f, res.steps.find((s) => s.id === 'arch-push')!.id).push!.controlEnd;
    for (const foot of ['sole.l', 'sole.r']) {
      const a = contactWorld(f, 0, ce - 1, foot);
      const b = contactWorld(f, 0, ce, foot);
      const jumpPx = Math.hypot(b[0] - a[0], b[1] - a[1]);
      assert.ok(jumpPx < 0.25, `${charId} ${foot} jumped ${jumpPx.toFixed(3)} px at curved push controlEnd=${ce}`);
    }

    // 2. Impact `recover` trên cầu cong `bridge` → bàn giao sang moveTo!
    const dImp = archStage();
    dImp.stage.surfaces[0]!.arch = { from: -360, to: 360, rise: 45 };
    dImp.characters = [dImp.characters[ci]!];
    const targetX = dir > 0 ? -90 : 90;
    dImp.characters[0]!.x = targetX;
    const impMass = charId === 'tam' ? 12.5 : 10.0;
    dImp.props = [
      { id: 'ball', asset: 'lantern', x: targetX - dir * 240, y: 195, scale: 0.9, rotation: 0, depth: 1, massKg: impMass },
    ];
    const resImp = compilePhysicsIntents(dImp, [
      {
        id: 'hit-rec',
        type: 'impact',
        target: charId,
        prop: 'ball',
        onto: 'bridge',
        start: 8,
        velocity: [dir * 950, 110],
        body: { massKg: impMass, friction: 0.65, restitution: 0.2 },
      },
      { type: 'moveTo', character: charId, toX: dir > 0 ? 170 : -170, speed: 95 },
    ]);
    assert.equal(resImp.status, 'SUCCESS', `${charId} recover on arch: ${JSON.stringify(resImp.steps.at(-1))}`);
    const fImp = resImp.film!;
    const impBake = interactionBake(fImp, 'hit-rec').impact!;
    assert.equal(impBake.reaction, 'recover');
    for (const foot of ['sole.l', 'sole.r']) {
      const a = contactWorld(fImp, 0, impBake.controlEnd - 1, foot);
      const b = contactWorld(fImp, 0, impBake.controlEnd, foot);
      const jumpPx = Math.hypot(b[0] - a[0], b[1] - a[1]);
      assert.ok(jumpPx < 0.25, `${charId} ${foot} jumped ${jumpPx.toFixed(3)} px at curved recover controlEnd=${impBake.controlEnd}`);
    }
  }
});

test('U3.4 sample.ts contactShadows: arch tilt, cliff-edge clamp, ragdoll torso shadow & dynamic prop contact shadows', () => {
  // 1. Bóng nghiêng theo độ dốc mặt cầu cong (Tam ở sườn trái đi lên, Lan ở sườn phải đi xuống).
  const dArch = archStage();
  dArch.characters[0]!.x = -200; // sườn trái dốc lên sang phải → sy bên phải nhỏ hơn sy bên trái (trục màn hình y hướng xuống!)
  dArch.characters[1]!.x = 200;  // sườn phải dốc xuống sang phải → sy bên phải lớn hơn sy bên trái
  const fArch = buildFilm(dArch);
  const sfArch = sampleFrame(fArch, 0);
  const shTam = sfArch.shapes!.find((s) => s.id === 'shadow:tam')!;
  const shLan = sfArch.shapes!.find((s) => s.id === 'shadow:lan')!;
  // k=0 là cực phải (cos 0 = +1), k=8 là cực trái (cos π = -1)
  assert.ok(shTam.points[0]![1] < shTam.points[8]![1] - 6, `Tam shadow on ascending arch must tilt upward to the right: ${JSON.stringify([shTam.points[0], shTam.points[8]])}`);
  assert.ok(shLan.points[0]![1] > shLan.points[8]![1] + 6, `Lan shadow on descending arch must tilt downward to the right: ${JSON.stringify([shLan.points[0], shLan.points[8]])}`);

  // 2. Kẹp mép vực `[x0, x1]` + bóng tiếp xúc động cho đạo cụ `shadow:prop:<id>` co/mờ khi rơi và tắt trên vực trống!
  const dCliff = archStage();
  dCliff.stage.surfaces = [
    { id: 'cliff', y: 120, x0: -500, x1: -40, friction: 0.85, plane: 'main' },
    { id: 'far-floor', y: -120, x0: 160, x1: 600, friction: 0.85, plane: 'main' },
  ];
  dCliff.characters[0]!.on = 'cliff';
  dCliff.characters[0]!.x = -93; // bàn chân trước sát mép vực x1 = -40 (~ -41.2)!
  dCliff.characters = [dCliff.characters[0]!];
  dCliff.props = [
    { id: 'pot-ground', asset: 'plant', x: -240, y: 120, scale: 0.9, rotation: 0, depth: 1, on: 'cliff', massKg: 2.0 },
    { id: 'lantern-air', asset: 'lantern', x: -150, y: 780, scale: 0.9, rotation: 0, depth: 1, massKg: 4.0 },
  ];
  dCliff.interactions = [
    // Ném lantern-air bay ngang cao qua đầu Tam (y=780 > đỉnh đầu 712 trên mặt cliff y=120) từ (-150) vọt qua khe vực trống (-40..160) sang far-floor (allowMiss: true)!
    { type: 'impact', id: 'fly-over', prop: 'lantern-air', target: 'tam', onto: 'far-floor', launchFrame: 2, velocity: [420, 60], allowMiss: true, body: { density: 1.5, friction: 0.5, restitution: 0.1 } },
  ];
  const fCliff = buildFilm(dCliff);
  const sfCliff0 = sampleFrame(fCliff, 4);
  const edgeScreenX = projectAt(fCliff, cameraAt(fCliff, 4), -40, 120, 1).sx;
  const shCliffTam = sfCliff0.shapes!.find((s) => s.id === 'shadow:tam')!;
  const maxShadowSx = Math.max(...shCliffTam.points.map((p) => p[0]));
  assert.ok(maxShadowSx <= edgeScreenX + 0.5, `shadow must not protrude past cliff edge x1=-40 (${edgeScreenX.toFixed(1)}), got ${maxShadowSx.toFixed(1)}`);

  // Đạo cụ trên mặt đất vs đạo cụ bay cao vs đạo cụ bay qua khe vực trống (-40..160)
  const shPotGround = sfCliff0.shapes?.find((s) => s.id === 'shadow:prop:pot-ground');
  const shLanternHigh = sfCliff0.shapes?.find((s) => s.id === 'shadow:prop:lantern-air');
  assert.ok(shPotGround, 'grounded prop must emit dynamic contact shadow shadow:prop:pot-ground');
  assert.ok(shLanternHigh, 'airborne prop above cliff must emit attenuated contact shadow shadow:prop:lantern-air');
  assert.ok(shLanternHigh.opacity! < shPotGround.opacity!, `high airborne prop shadow (${shLanternHigh.opacity}) must be fainter than grounded prop shadow (${shPotGround.opacity})`);

  // Tìm frame mà lantern-air đang bay ngang qua khe trống x ∈ (-20, 140) (không có mặt đỡ bên dưới) → bóng phải biến mất!
  let checkedGapFrame = false;
  for (let fr = 5; fr < 60; fr++) {
    const px = propPivot(fCliff, 'lantern-air', fr, (idx, ct) => contactWorld(fCliff, idx, fr, ct))[0];
    if (px > 10 && px < 110) {
      const shGap = sampleFrame(fCliff, fr).shapes?.find((s) => s.id === 'shadow:prop:lantern-air');
      assert.equal(shGap, undefined, `prop shadow must disappear over open chasm at x=${px.toFixed(1)} (frame ${fr})`);
      checkedGapFrame = true;
      break;
    }
  }
  assert.ok(checkedGapFrame, 'expected lantern-air to cross open chasm (-40..160)');

  // 3. Bóng nhân vật khi ngã `ragdoll`: bao phủ dưới toàn bộ thân nằm thay vì chỉ bám vào hai đế giày!
  const fFall = loadFilm('examples/films/m3-push-impact.json', resolve('assets'));
  const fallEnd = fFall.data.output.durationFrames - 1;
  const sfFall = sampleFrame(fFall, fallEnd);
  const shFallLan = sfFall.shapes!.find((s) => s.id === 'shadow:lan')!;
  const lanParts = sfFall.sprites.filter((s) => s.id.startsWith('lan/'));
  const bodyScreenMidX = (Math.min(...lanParts.map((s) => s.x)) + Math.max(...lanParts.map((s) => s.x))) / 2;
  const shMinX = Math.min(...shFallLan.points.map((p) => p[0]));
  const shMaxX = Math.max(...shFallLan.points.map((p) => p[0]));
  const shMidX = (shMinX + shMaxX) / 2;
  assert.ok(Math.abs(shMidX - bodyScreenMidX) < 30, `fallen character shadow center (${shMidX.toFixed(1)}) should track lying body center (${bodyScreenMidX.toFixed(1)})`);
  assert.ok(shMaxX - shMinX > 110, `fallen character shadow width (${(shMaxX - shMinX).toFixed(1)} px) should span lying body`);
});
