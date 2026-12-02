/**
 * M3 mở rộng — Đợt 5: Đẩy/kéo hai chiều, va chạm có xung lực, giữ thăng bằng & ngã đa đoạn Rapier.
 *
 * Kiểm chứng đầy đủ theo PLAN.md §6 Đợt 5 trên ≥2 nhân vật khác tỷ lệ (Tam & Lan, xuong-giay):
 *  1. Đẩy cùng lực & cùng thời gian: vật nhẹ đi xa hơn vật nặng rõ rệt trên cả Tam và Lan; kéo ngược chiều hợp lệ.
 *  2. Tường chắn trên cùng mặt phẳng chặn thùng → CẢ thùng lẫn nhân vật đều dừng ngay tại tường.
 *  3. Va chạm 3 mức từ cả hai phía (trái → phải và phải → trái) trên Tam & Lan:
 *     - Nhẹ (brace): đứng vững tại chỗ, giật thân trên có tắt dần;
 *     - Trung bình (recover): 1–2 bước bù giữ thăng bằng đúng chiều xung lực rồi ổn định;
 *     - Mạnh (fall): chuyển liên tục sang ngã đa đoạn Rapier có khớp & bone.limits, chống xuyên sàn (minFloorClearancePx ≥ 0), đạt tư thế nghỉ!
 *  4. Lướt qua ở mặt phẳng khác (plane: 'bg' vs 'main'): KHÔNG va chạm, nhân vật đứng yên.
 *  5. Tất định khi tua ngẫu nhiên & băm physicsBakeRecord khớp.
 *  6. Fail-closed: vượt lực đẩy tối đa (INTERACTION_OVERFORCE) & schema rig.balance sai.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, type Film } from '../schema/film.ts';
import { validateRig } from '../schema/rig.ts';
import { characterState } from '../motion/character.ts';
import { sampleFrame } from '../scene/sample.ts';
import { interactionBake } from './interact.ts';
import { bakeSha256, physicsBakeRecord } from './bake.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ps-interact-'));
const packs = ['sample-m0', 'xuong-giay'].map((id) => {
  const p = loadArtPack(`assets/${id}`);
  return { id: p.id, version: p.version, manifestSha256: p.manifestSha256 };
});

function makeFilm(mutate: (d: any) => void): () => Film {
  const d: any = {
    schemaVersion: 1,
    id: `inter-${Math.random().toString(36).slice(2, 8)}`,
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 180 },
    packs,
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        { id: 'floor', y: 0, x0: -900, x1: 900, friction: 0.85, plane: 'main' },
      ],
      obstacles: [],
    },
    props: [
      // Vật đẩy/kéo: bàn (thân chịu lực cao 181–247 px) — chậu cây thấp hơn tầm tay thấp nhất của rig khi đứng (A0 phiếu 02-12).
      { id: 'crate', asset: 'table', x: 50, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 4.0 },
    ],
    characters: [
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -300, scale: 1.3, depth: 1, facing: 'right', on: 'floor' },
      { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 320, scale: 1.08, depth: 1.2, facing: 'left', on: 'floor' },
    ],
    camera: { keys: [{ frame: 0, x: 0, y: 240, zoom: 1 }] },
    timeline: [],
    walks: [],
    interactions: [],
    physics: [],
  };
  mutate(d);
  const p = join(tmp, `${d.id}.json`);
  writeFileSync(p, JSON.stringify(d));
  return () => loadFilm(p, resolve('assets'));
}

const code = (c: string, re?: RegExp) => (e: Error) => e.message.startsWith(`${c}:`) && (!re || re.test(e.message));

test('push light vs heavy under identical force & duration (Tam & Lan): light prop slides much farther; pull reverses cleanly', () => {
  for (const [charId, startX, propX, dir] of [
    ['tam', -300, 50, 1],
    ['lan', 320, 80, -1],
  ] as const) {
    const runPush = (massKg: number) => {
      const f = makeFilm((d) => {
        d.characters[0].x = -300;
        d.characters[1].x = 320;
        d.props[0].x = propX;
        d.props[0].massKg = massKg;
        d.interactions = [
          { type: 'push', id: 'p1', character: charId, prop: 'crate', start: 10, durationFrames: 48, forceN: 140, direction: dir, hand: 'l', propFriction: 0.45 },
        ];
      })();
      return interactionBake(f, 'p1').push!;
    };
    const light = runPush(4.0);
    const heavy = runPush(18.0);
    assert.ok(
      Math.abs(light.displacementPx) > Math.abs(heavy.displacementPx) * 2.0 && Math.abs(light.displacementPx) > 80,
      `${charId}: light disp ${light.displacementPx.toFixed(1)} vs heavy ${heavy.displacementPx.toFixed(1)}`,
    );
    assert.equal(Math.sign(light.displacementPx), dir);
    assert.equal(Math.sign(light.charDisplacementPx), dir);
  }

  // Kéo (pull): Tam đứng bên trái (-300), kéo bàn (50) sang trái (−1).
  const fPull = makeFilm((d) => {
    d.interactions = [
      { type: 'pull', id: 'pull-1', character: 'tam', prop: 'crate', start: 10, durationFrames: 36, forceN: 120, direction: -1, hand: 'l' },
    ];
  })();
  const pullInfo = interactionBake(fPull, 'pull-1').push!;
  assert.ok(pullInfo.displacementPx < -30, `expected leftward pull displacement, got ${pullInfo.displacementPx.toFixed(1)}`);
  assert.ok(pullInfo.charDisplacementPx < -30, `expected Tam to step back with pull, got ${pullInfo.charDisplacementPx.toFixed(1)}`);
  // Kiểm chứng thực trên SceneFrame (phát hiện hồi quy nếu propPivot bỏ qua interactionPropPose!).
  const sf0 = sampleFrame(fPull, 0).sprites.find((s) => s.id === 'crate')!;
  const sfEnd = sampleFrame(fPull, 60).sprites.find((s) => s.id === 'crate')!;
  assert.ok(sfEnd.x < sf0.x - 25, `expected crate sprite to move left in SceneFrame: ${sf0.x} → ${sfEnd.x}`);
});

test('wall-blocked push: static obstacle on same plane stops BOTH crate AND pushing character', () => {
  const fFree = makeFilm((d) => {
    d.interactions = [
      { type: 'push', id: 'p-free', character: 'tam', prop: 'crate', start: 10, durationFrames: 60, forceN: 150, direction: 1, hand: 'l' },
    ];
  })();
  const fWall = makeFilm((d) => {
    d.stage.obstacles = [{ id: 'stop-wall', x0: 330, x1: 380, y0: 0, y1: 300, plane: 'main' }];
    d.interactions = [
      { type: 'push', id: 'p-wall', character: 'tam', prop: 'crate', start: 10, durationFrames: 60, forceN: 150, direction: 1, hand: 'l' },
    ];
  })();
  const freeInfo = interactionBake(fFree, 'p-free').push!;
  const wallInfo = interactionBake(fWall, 'p-wall').push!;
  assert.equal(wallInfo.blockedByWall, true);
  assert.ok(wallInfo.blockedFrame > 10 && wallInfo.blockedFrame < 70, `blockedFrame=${wallInfo.blockedFrame}`);
  assert.ok(wallInfo.displacementPx < freeInfo.displacementPx * 0.5, `wall disp ${wallInfo.displacementPx} should be much less than free ${freeInfo.displacementPx}`);
  // Nhân vật cũng dừng lại cùng thùng, không xuyên qua thùng hay tường!
  assert.ok(Math.abs(wallInfo.charDisplacementPx - wallInfo.displacementPx) < 5, `char disp ${wallInfo.charDisplacementPx} must track stopped crate ${wallInfo.displacementPx}`);
});

test('3-tier dynamic impact (brace / recover / articulated fall) from BOTH sides on Tam & Lan + separate-plane pass-by', () => {
  const runImpact = (opts: { target: 'tam' | 'lan'; fromSide: 'left' | 'right'; massKg: number; speedPx: number; plane?: string }) => {
    const isTam = opts.target === 'tam';
    const cx = isTam ? -200 : 200;
    const dir = opts.fromSide === 'left' ? 1 : -1;
    const f = makeFilm((d) => {
      d.output.durationFrames = 180;
      d.characters = [
        { id: opts.target, pack: 'xuong-giay', rig: 'biped-demo', character: opts.target, x: cx, scale: isTam ? 1.3 : 1.08, depth: 1, facing: isTam ? 'right' : 'left', on: 'floor' },
      ];
      d.props = [
        { id: 'bag', asset: 'lantern', x: cx - dir * 240, y: 170, scale: 0.9, rotation: 0, depth: 1, massKg: opts.massKg },
      ];
      d.interactions = [
        {
          type: 'impact',
          id: 'hit-1',
          prop: 'bag',
          target: opts.target,
          launchFrame: 8,
          velocity: [dir * opts.speedPx, 110],
          angularVel: -dir * 90,
          ...(opts.plane ? { plane: opts.plane } : {}),
          onto: 'floor',
          body: { massKg: opts.massKg, friction: 0.65, restitution: 0.2 },
        },
      ];
    })();
    return { f, info: interactionBake(f, 'hit-1').impact! };
  };

  // 1. Va nhẹ (brace) từ trái sang phải trên Tam: đứng vững tại chỗ, giật thân trên!
  const brace = runImpact({ target: 'tam', fromSide: 'left', massKg: 3.0, speedPx: 750 });
  assert.equal(brace.info.hit, true);
  assert.equal(brace.info.reaction, 'brace', `impulse=${brace.info.impulseNs.toFixed(1)} N·s`);
  assert.equal(brace.info.direction, 1);
  const preBrace = characterState(brace.f, 0, brace.info.impactFrame - 1);
  const peakBrace = characterState(brace.f, 0, brace.info.impactFrame + 5);
  assert.ok(Math.abs(peakBrace.root[0] - preBrace.root[0]) < 1e-4, 'brace keeps feet planted');
  assert.ok(Math.abs(peakBrace.angles.get('torso')! - preBrace.angles.get('torso')!) > 2, 'brace recoils torso visibly');

  // 2. Va trung bình (recover) từ phải sang trái trên Lan: bước bù giữ thăng bằng theo chiều −1 rồi đứng vững!
  const recover = runImpact({ target: 'lan', fromSide: 'right', massKg: 10.0, speedPx: 950 });
  assert.equal(recover.info.hit, true);
  assert.equal(recover.info.reaction, 'recover', `impulse=${recover.info.impulseNs.toFixed(1)} N·s`);
  assert.equal(recover.info.direction, -1);
  assert.ok(recover.info.recoverySteps >= 1 && recover.info.recoveryDisplacementPx < -25, `recover steps=${recover.info.recoverySteps}, disp=${recover.info.recoveryDisplacementPx}`);

  // 3. Va mạnh (fall) từ trái sang phải trên Tam & từ phải sang trái trên Lan:
  //    chuyển liên tục sang ragdoll đa đoạn Rapier có bone.limits, chống xuyên sàn (minFloorClearancePx ≥ 0) & đạt tư thế nghỉ!
  for (const [target, fromSide, wantDir] of [['tam', 'left', 1], ['lan', 'right', -1]] as const) {
    const heavy = runImpact({ target, fromSide, massKg: 26.0, speedPx: 1200 });
    assert.equal(heavy.info.hit, true);
    assert.equal(heavy.info.reaction, 'fall', `${target} impulse=${heavy.info.impulseNs.toFixed(1)} N·s`);
    assert.equal(heavy.info.direction, wantDir);
    assert.ok(Math.sign(heavy.info.transitionVxPx) === wantDir, `velocity continuity direction ${heavy.info.transitionVxPx}`);
    // Liên tục vị trí tại frame chuyển điều khiển (0 px jump).
    const beforeFall = characterState(heavy.f, 0, heavy.info.impactFrame - 1);
    const atFall = characterState(heavy.f, 0, heavy.info.impactFrame);
    assert.ok(Math.hypot(atFall.root[0] - beforeFall.root[0], atFall.root[1] - beforeFall.root[1]) < 1e-4, '0 px discontinuity at fall start');
    // Chống xuyên sàn tuyệt đối & đạt trạng thái nằm nghỉ.
    assert.ok(heavy.info.minFloorClearancePx >= -0.01, `floor penetration: ${heavy.info.minFloorClearancePx}`);
    assert.ok(heavy.info.fallRestFrame > heavy.info.impactFrame, `expected fall to reach rest pose, got ${heavy.info.fallRestFrame}`);
    // Cơ thể thực sự ngã xuống thấp hơn tư thế đứng.
    const restPose = characterState(heavy.f, 0, heavy.info.fallRestFrame);
    assert.ok(restPose.root[1] < beforeFall.root[1] - 60, `fallen root.y ${restPose.root[1]} vs standing ${beforeFall.root[1]}`);
    // Pose vẽ ra phải là pose vật lý: khớp Rapier tôn trọng bone.limits nên góc kẹp ≈ góc mô phỏng và
    // không cần "nâng bù" root để chữa xuyên sàn (đã có lỗi giới hạn không được áp → nâng 82 px/frame, lộn nhào).
    assert.ok(heavy.info.maxPoseErrorPx <= 1, `${target} pose/physics mismatch: ${heavy.info.maxPoseErrorPx.toFixed(2)} px`);
    assert.ok(heavy.info.maxPoseCorrectionPx <= 1, `${target} root lifted ${heavy.info.maxPoseCorrectionPx.toFixed(2)} px`);
    // Ngã không lộn nhào: tổng góc quay (gỡ vòng) của xương gốc trong cú ngã ≤ 120°.
    const rootBone = heavy.f.rigs.get('xuong-giay')!.order[0]!.id;
    let prev = characterState(heavy.f, 0, heavy.info.impactFrame).angles.get(rootBone)!;
    let turned = 0;
    let maxTurn = 0;
    for (let fr = heavy.info.impactFrame + 1; fr < heavy.f.data.output.durationFrames; fr++) {
      const a = characterState(heavy.f, 0, fr).angles.get(rootBone)!;
      turned += ((a - prev + 540) % 360) - 180;
      maxTurn = Math.max(maxTurn, Math.abs(turned));
      prev = a;
    }
    assert.ok(maxTurn <= 120, `${target} root bone tumbled ${maxTurn.toFixed(0)}° during fall`);
  }

  // 4. Lướt qua ở mặt phẳng khác (plane: 'bg' vs 'main'): KHÔNG va chạm dù bay thẳng qua tọa độ màn ảnh nhân vật!
  const passBy = runImpact({ target: 'tam', fromSide: 'left', massKg: 26.0, speedPx: 1200, plane: 'bg' });
  assert.equal(passBy.info.samePlane, false);
  assert.equal(passBy.info.hit, false);
  assert.equal(passBy.info.reaction, 'none');
  const t0 = characterState(passBy.f, 0, 0);
  const t80 = characterState(passBy.f, 0, 80);
  assert.equal(t80.root[0], t0.root[0]);
});

test('recovery steps are physical and feasible for the rig: sweep of medium impacts on Tam & Lan from both sides never yields a motion the validator rejects', () => {
  // Kịch bản đuổi bắt (m3-chase) lộ lỗi: bước bù dùng thời lượng cứng 24/16 frame → cẳng chân Tam quay 15,6°/frame > 12.
  // Hợp đồng: (1) mọi phim nạp được (validator đầy đủ không chặn chuyển động do engine tự sinh); (2) khi chọn bước bù, thân
  // bắt đầu lùi đúng bằng vận tốc sau va v0 = J / m (liên tục vận tốc); (3) rig không kịp bước ⇒ ngã, kèm lý do.
  const rawRig = JSON.parse(readFileSync('assets/xuong-giay/rig.json', 'utf8'));
  let recovers = 0;
  let rejected = 0;
  for (const target of ['tam', 'lan'] as const) {
    for (const fromSide of ['left', 'right'] as const) {
      for (const massKg of [6, 9, 12, 16, 20]) {
        const isTam = target === 'tam';
        const cx = isTam ? -200 : 200;
        const dir = fromSide === 'left' ? 1 : -1;
        const scale = isTam ? 1.3 : 1.08;
        const f = makeFilm((d) => {
          d.output.durationFrames = 150;
          d.characters = [{ id: target, pack: 'xuong-giay', rig: 'biped-demo', character: target, x: cx, scale, depth: 1, facing: isTam ? 'right' : 'left', on: 'floor' }];
          d.props = [{ id: 'bag', asset: 'lantern', x: cx - dir * 240, y: 330, scale: 0.9, rotation: 0, depth: 1, massKg }];
          d.interactions = [{ type: 'impact', id: 'hit-1', prop: 'bag', target, launchFrame: 8, velocity: [dir * 900, -60], angularVel: -dir * 60, onto: 'floor', body: { massKg, friction: 0.65, restitution: 0.2 } }];
        })(); // loadFilm = validator đầy đủ (giới hạn khớp + maxDegPerFrame)
        const info = interactionBake(f, 'hit-1').impact!;
        const label = `${target} from ${fromSide} ${massKg} kg J=${info.impulseNs.toFixed(1)} → ${info.reaction}`;
        if (info.recoveryRejected) rejected++;
        if (info.reaction !== 'recover') continue;
        recovers++;
        const v0 = (info.impulseNs / (rawRig.balance.bodyMassKg * scale)) * 140; // px/s
        const x0 = characterState(f, 0, info.impactFrame).root[0];
        const x1 = characterState(f, 0, info.impactFrame + 1).root[0];
        const vStart = Math.abs(x1 - x0) * 24;
        assert.ok(Math.abs(vStart - v0) / v0 < 0.12, `${label}: start speed ${vStart.toFixed(0)} px/s vs v0 ${v0.toFixed(0)} px/s`);
      }
    }
  }
  assert.ok(recovers > 0, 'sweep must contain at least one recovery-step case');
  assert.ok(recovers + rejected > 0);
});

test('fall near a ledge edge: body parts hanging over the gap are not "under the floor" (pose stays the physical pose)', () => {
  // m3-chase: Tam ngã trên bậc y=45 rồi trượt ra mép; phép đo xuyên sàn kẹp x vào [x0, x1] của mặt đang đứng nên phần
  // thân lơ lửng trên khe bị coi là lún 70 px ⇒ root bị nâng sai. Đúng hình học collider: chỉ điểm nằm trên một mặt đỡ
  // thật (trong [x0, x1] của nó) và lún trong tấm mới bị chặn; điểm trên khe tự do.
  for (const [target, scale, facing, dir] of [['tam', 1.3, 'right', -1], ['lan', 1.08, 'left', 1]] as const) {
    const edgeX = dir < 0 ? 95 : -95;
    const cx = edgeX - dir * 150;
    const f = makeFilm((d) => {
      d.output.durationFrames = 170;
      d.stage.surfaces = [
        { id: 'low', y: -95, x0: -900, x1: 900, friction: 0.85, plane: 'main' },
        dir < 0 ? { id: 'ledge', y: 45, x0: 95, x1: 900, friction: 0.85, plane: 'main' } : { id: 'ledge', y: 45, x0: -900, x1: -95, friction: 0.85, plane: 'main' },
      ];
      d.characters = [{ id: target, pack: 'xuong-giay', rig: 'biped-demo', character: target, x: cx, scale, depth: 1, facing, on: 'ledge' }];
      d.props = [{ id: 'bag', asset: 'lantern', x: cx - dir * 240, y: 420, scale: 0.9, rotation: 0, depth: 1, massKg: 26 }];
      d.interactions = [{ type: 'impact', id: 'hit-1', prop: 'bag', target, launchFrame: 8, velocity: [dir * 1300, 40], angularVel: dir * 80, onto: 'low', body: { massKg: 26, friction: 0.65, restitution: 0.2 } }];
    })();
    const info = interactionBake(f, 'hit-1').impact!;
    assert.equal(info.reaction, 'fall', `${target}: J=${info.impulseNs.toFixed(1)}`);
    // Pose vẽ = pose vật lý (FK so với thân Rapier) — ngưỡng chặt 1 px.
    assert.ok(info.maxPoseErrorPx <= 1, `${target} near edge: pose/physics mismatch ${info.maxPoseErrorPx.toFixed(2)} px`);
    // Nâng bù còn lại = độ lún tiếp xúc mềm của Rapier ở frame đập sàn (đo: Lan 1,68 px tại f38, lệch pose 0,01 px); trước
    // khi sửa phép đo mép là 140 px. Giới hạn ở mức một bước tiếp xúc, không phải lệch tư thế.
    assert.ok(info.maxPoseCorrectionPx <= 2, `${target} near edge: root lifted ${info.maxPoseCorrectionPx.toFixed(2)} px`);
  }
});

test('determinism across random frame seek and deterministic physicsBakeRecord SHA', () => {
  const make = () =>
    makeFilm((d) => {
      d.id = 'inter-det';
      d.interactions = [
        { type: 'push', id: 'p1', character: 'tam', prop: 'crate', start: 10, durationFrames: 40, forceN: 130, direction: 1, hand: 'l' },
      ];
    })();
  const f1 = make();
  const f2 = make();
  const frames = [179, 0, 65, 22, 120, 10, 49];
  for (const fr of frames) {
    assert.deepStrictEqual(sampleFrame(f1, fr), sampleFrame(f2, fr), `frame ${fr} mismatch on random seek`);
  }
  const b1 = physicsBakeRecord(f1);
  const b2 = physicsBakeRecord(f2);
  assert.ok(b1 && b1.interactions?.length === 1);
  assert.equal(bakeSha256(b1), bakeSha256(b2));
});

test('fail-closed: INTERACTION_OVERFORCE and invalid rig.balance schema are rejected', () => {
  assert.throws(
    makeFilm((d) => {
      d.interactions = [
        { type: 'push', id: 'too-hard', character: 'tam', prop: 'crate', start: 10, durationFrames: 30, forceN: 900, direction: 1 },
      ];
    }),
    code('INTERACTION_OVERFORCE'),
  );

  const xgPack = loadArtPack('assets/xuong-giay');
  const rawRig = JSON.parse(readFileSync('assets/xuong-giay/rig.json', 'utf8'));

  const badThresh = structuredClone(rawRig);
  badThresh.balance.recoverImpulseNs = badThresh.balance.braceImpulseNs;
  assert.throws(() => validateRig(badThresh, xgPack), code('RIG_SCHEMA', /recoverImpulseNs/));

  const badBone = structuredClone(rawRig);
  badBone.balance.pushBones.push({ bone: 'no-such-spine', deg: 5 });
  assert.throws(() => validateRig(badBone, xgPack), code('RIG_UNKNOWN_PARENT', /no-such-spine/));

  const badChain = structuredClone(rawRig);
  badChain.balance.fall.oneWayChains = ['leg.l', 'tail'];
  assert.throws(() => validateRig(badChain, xgPack), code('RIG_SCHEMA', /ik chain "tail"/));

  const noFall = structuredClone(rawRig);
  delete noFall.balance.fall;
  assert.throws(() => validateRig(noFall, xgPack), code('RIG_SCHEMA', /fall/));
});
