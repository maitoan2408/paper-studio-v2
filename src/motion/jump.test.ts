/**
 * M3 mở rộng — Đợt 3: Nhảy đạn đạo và đáp + quét vật cản + trượt mép rơi + bóng tiếp xúc động.
 *
 * Kiểm chứng qua loadFilm trên ≥2 nhân vật khác tỷ lệ (Tam L=106, Lan L=176 trên xuong-giay):
 *  1. Hai độ rộng khe × hai cao độ đáp (lên bậc & xuống bậc): đối chiếu thời gian bay, đỉnh parabol và vận tốc
 *     với bài toán ném xiên giải tích bằng ĐƠN VỊ MÉT; kiểm khóa chân trụ trước/sau nhảy và đi tiếp trên mặt mới.
 *  2. Khe quá rộng hoặc bậc quá cao (đích bắt buộc): chặn sớm JUMP_UNREACHABLE trước khi giậm.
 *  3. Quét thể tích: trần/vật chắn cùng mặt phẳng vật lý chặn JUMP_OBSTRUCTED; vật ở mặt phẳng khác lướt qua.
 *  4. Chạm mép mất trụ và rơi (mode: 'allowEdgeFall'): dù một chân còn gần mặt sàn vẫn mất trụ, rơi xuống mặt dưới.
 *  5. Bóng tiếp xúc động: co/mờ khi bay cao, biến mất khi qua khe rỗng, hiện lại trên mặt đáp.
 *  6. Tất định (tua ngẫu nhiên) và tiền điều kiện/schema âm tính.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, type Film } from '../schema/film.ts';
import { validateRig } from '../schema/rig.ts';
import { characterState, legsOf } from './character.ts';
import { jumpPlans } from './jump.ts';
import { stancePhases, footFromFrame, pairwiseClearance } from './footing.ts';
import { sampleFrame } from '../scene/sample.ts';
import { canonicalSha256 } from '../core/hash.ts';
import { terrainOf } from '../core/terrain.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ps-jump-'));
const packs = ['sample-m0', 'xuong-giay'].map((id) => {
  const p = loadArtPack(`assets/${id}`);
  return { id: p.id, version: p.version, manifestSha256: p.manifestSha256 };
});

function makeJumpFilm(mutate: (d: any) => void = () => {}): () => Film {
  const d: any = {
    schemaVersion: 1,
    id: `jump-${Math.random().toString(36).slice(2, 8)}`,
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 240 },
    packs,
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      contactShadows: { fill: '#1a1410', opacity: 0.3, radiusScale: 1 },
      surfaces: [
        { id: 'left-bank', y: 0, x0: -900, x1: -120, friction: 0.85, plane: 'main', look: { fill: '#7c5333', thickness: 28, depth: 1 } },
        { id: 'right-ledge', y: 55, x0: 100, x1: 900, friction: 0.85, plane: 'main', look: { fill: '#6c4930', thickness: 28, depth: 1 } },
        { id: 'pit-floor', y: -110, x0: -900, x1: 900, friction: 0.85, plane: 'main', look: { fill: '#4e3524', thickness: 24, depth: 1.4 } },
      ],
      obstacles: [],
    },
    props: [],
    characters: [
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -200, scale: 1.35, depth: 1, facing: 'right', on: 'left-bank' },
      { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: -340, scale: 1.1, depth: 1.25, facing: 'right', on: 'left-bank' },
    ],
    camera: { keys: [{ frame: 0, x: 0, y: 220, zoom: 1 }] },
    timeline: [],
    walks: [
      { character: 'lan', start: 8, toX: -180, speed: 120 },
    ],
    jumps: [
      { character: 'tam', start: 16, toSurface: 'right-ledge', toX: 185 },
      { character: 'lan', start: 68, toSurface: 'right-ledge', toX: 290 },
    ],
    physics: [],
  };
  mutate(d);
  const p = join(tmp, `${d.id}.json`);
  writeFileSync(p, JSON.stringify(d));
  return () => loadFilm(p, resolve('assets'));
}

const code = (c: string, re?: RegExp) => (e: Error) => e.message.startsWith(`${c}:`) && (!re || re.test(e.message));

test('two gap widths × two landing elevations (Tam & Lan): analytical SI projectile flight time/apex, weighted landing compression, and continued walking on landing surface', () => {
  // Biến thể A: nhảy lên bậc (y: 0 → +55, khe 220 px) rồi đi tiếp trên mặt đích.
  const stepUp = makeJumpFilm((d) => {
    d.walks.push({ character: 'tam', start: 110, toX: 380, speed: 110 });
  })();

  // Biến thể B: khe hẹp hơn (140 px), nhảy xuống bậc (y: 0 → -40).
  const stepDown = makeJumpFilm((d) => {
    d.stage.surfaces[0].x1 = -70;
    d.stage.surfaces[1].x0 = 70;
    d.stage.surfaces[1].y = -40;
    d.characters[0].x = -130;
    d.jumps[0] = { character: 'tam', start: 16, toSurface: 'right-ledge', toX: 135 };
    d.jumps[1] = { character: 'lan', start: 68, toSurface: 'right-ledge', toX: 220 };
  })();

  for (const [label, f] of [['stepUp', stepUp], ['stepDown', stepDown]] as const) {
    const { gravity: g, pxPerMeter: ppm } = f.data.world!;
    const fps = f.data.output.fps;

    for (const ci of [0, 1]) {
      const c = f.data.characters[ci]!;
      const L = legsOf(f.rigs.get(c.pack)!, f.packs.get(c.pack)!, c.character)[0]!.L;
      const plans = jumpPlans(f, ci, L);
      assert.equal(plans.length, 1, `${label} ${c.id}: expected 1 jump plan`);
      const jp = plans[0]!;

      // Đối chiếu giải tích theo đơn vị MÉT: x(t) = x0 + vx*t, y(t) = y0 + vy*t - ½ g t².
      const tFlight = jp.airFrames / fps;
      const dxM = (jp.toX - jp.fromX) / ppm;
      const dyM = (jp.landHipY - jp.takeoffHipY) / ppm;
      const vxM = jp.vx0 / ppm;
      const vyM = jp.vy0 / ppm;
      assert.ok(Math.abs(vxM * tFlight - dxM) < 1e-4, `${label} ${c.id}: horizontal projectile mismatch`);
      assert.ok(Math.abs(vyM * tFlight - 0.5 * g * tFlight * tFlight - dyM) < 1e-4, `${label} ${c.id}: vertical projectile mismatch`);

      // Thời điểm đạt đỉnh và độ cao đỉnh lý thuyết (m): t_apex = vy/g, h_apex = y0 + vy²/(2g).
      const tApexTheory = vyM / g;
      const yApexTheoryM = jp.takeoffHipY / ppm + (vyM * vyM) / (2 * g);
      assert.ok(Math.abs(jp.apexTimeSec - tApexTheory) < 1e-4, `${label} ${c.id}: apex time mismatch`);
      assert.ok(Math.abs(jp.apexHipY / ppm - yApexTheoryM) < 1e-4, `${label} ${c.id}: apex height mismatch`);

      // Đo quỹ đạo hông thực tế trong các frame bay nội bộ: khớp phương trình parabol trọng lực −g.
      const gPx = g * ppm;
      const dt = 1 / fps;
      let maxHipY = -Infinity;
      for (let fr = jp.airStart + 1; fr < jp.airEnd; fr++) {
        const yPrev = characterState(f, ci, fr - 1).root[1];
        const yCur = characterState(f, ci, fr).root[1];
        const yNext = characterState(f, ci, fr + 1).root[1];
        const ay = (yNext - 2 * yCur + yPrev) / (dt * dt);
        assert.ok(Math.abs(ay - -gPx) < gPx * 0.05, `${label} ${c.id} f${fr}: ay=${ay.toFixed(1)} vs -g=${(-gPx).toFixed(1)}`);
        maxHipY = Math.max(maxHipY, yCur);
      }
      assert.ok(Math.abs(maxHipY / ppm - yApexTheoryM) < 0.03, `${label} ${c.id}: sampled peak ${(maxHipY / ppm).toFixed(3)}m vs theory ${yApexTheoryM.toFixed(3)}m`);

      // Nhún gối hấp thụ lực khi đáp: hông hạ xuống dưới độ cao nghỉ rồi hồi phục về đúng độ cao nghỉ trên mặt mới.
      const restHipAfter = characterState(f, ci, jp.end).root[1];
      let minRecoverHip = Infinity;
      for (let fr = jp.airEnd; fr <= jp.end; fr++) {
        minRecoverHip = Math.min(minRecoverHip, characterState(f, ci, fr).root[1]);
      }
      assert.ok(restHipAfter - minRecoverHip > 4, `${label} ${c.id}: landing compression too small (${(restHipAfter - minRecoverHip).toFixed(2)} px)`);

      // Pha trụ trước & sau nhảy: không trượt, đế giày đúng mặt đỡ.
      const phases = stancePhases(f, ci);
      assert.ok(phases.length >= 2);
      for (const p of phases) {
        assert.ok(p.maxNormal <= 0.5, `${label} ${c.id} ${p.contact} f${p.maxNormalFrame}: normal ${p.maxNormal}`);
        assert.ok(p.slip <= 1.0, `${label} ${c.id} ${p.contact} f${p.from}-${p.to}: slip ${p.slip}`);
        assert.ok(p.gapMin >= -0.5, `${label} ${c.id} ${p.contact} f${p.gapMinFrame}: gap ${p.gapMin}`);
      }
    }
  }

  // Tam đi tiếp tới x=380 trên right-ledge sau khi đáp.
  assert.equal(characterState(stepUp, 0, 239).root[0], 380);
});

test('impossible gap or elevation fails closed BEFORE takeoff with JUMP_UNREACHABLE', () => {
  // Khe quá rộng (620 px) vượt quá khả năng giậm của rig.
  assert.throws(
    makeJumpFilm((d) => {
      d.stage.surfaces[1].x0 = 420;
      d.jumps = [{ character: 'tam', start: 16, toSurface: 'right-ledge', toX: 500 }];
    }),
    code('JUMP_UNREACHABLE', /exceeds max jump reach/i),
  );

  // Bậc quá cao (+360 px) vượt quá vận tốc giậm đứng tối đa.
  assert.throws(
    makeJumpFilm((d) => {
      d.stage.surfaces[1].y = 360;
      d.jumps = [{ character: 'tam', start: 16, toSurface: 'right-ledge', toX: 185 }];
    }),
    code('JUMP_UNREACHABLE', /elevation|reach/i),
  );
});

test('volume sweep detects low ceiling / obstacle on same physics plane (JUMP_OBSTRUCTED) and ignores obstacle on separate plane', () => {
  // Trần thấp ngay trên khe ở cùng mặt phẳng 'main' → chặn trước khi giậm.
  assert.throws(
    makeJumpFilm((d) => {
      d.stage.obstacles = [{ id: 'low-beam', x0: -90, x1: 90, y0: 250, y1: 310, plane: 'main' }];
    }),
    code('JUMP_OBSTRUCTED', /low-beam/),
  );

  // Cùng xà trần đó nhưng nằm ở mặt phẳng nền 'bg' → không va chạm, nhảy đạt.
  const pass = makeJumpFilm((d) => {
    d.stage.obstacles = [{ id: 'bg-beam', x0: -90, x1: 90, y0: 250, y1: 310, plane: 'bg' }];
  })();
  assert.equal(characterState(pass, 0, 120).root[0], 185);
});

test('edge-miss fall (mode: allowEdgeFall): touching the ledge edge loses footing and tumbles onto pit-floor even while feet are near the ledge', () => {
  const f = makeJumpFilm((d) => {
    d.output.durationFrames = 200;
    d.walks = [];
    d.jumps = [
      // Tam nhảy sát mép trái của right-ledge (x0=100) với mode allowEdgeFall → chạm mép, mất trụ và rơi xuống pit-floor (y=-110).
      { character: 'tam', start: 16, toSurface: 'right-ledge', toX: 98, mode: 'allowEdgeFall', fallOnto: 'pit-floor' },
    ];
  })();

  const L = legsOf(f.rigs.get('xuong-giay')!, f.packs.get('xuong-giay')!, 'tam')[0]!.L;
  const jp = jumpPlans(f, 0, L)[0]!;
  assert.ok(jp.edgeFall, 'expected edgeFall plan when landing on/past ledge edge in allowEdgeFall mode');
  assert.ok(jp.edgeFall.edgeContactFrame > jp.airStart);
  assert.ok(jp.edgeFall.fallLandFrame > jp.edgeFall.edgeContactFrame);

  // Sau khi rơi xong, Tam đứng/nằm nghỉ trên mặt pit-floor (y = -110), KHÔNG lơ lửng trên right-ledge (y = +55).
  const endState = characterState(f, 0, 199);
  assert.ok(endState.root[1] < 120, `expected root on pit-floor (y=-110 + hip), got ${endState.root[1]}`);
  const sfEnd = sampleFrame(f, 199);
  const pitT = terrainOf(f.data.stage.surfaces.find((s) => s.id === 'pit-floor')!);
  for (const contact of ['sole.l', 'sole.r']) {
    const ft = footFromFrame(f, sfEnd, 0, contact);
    const { gap } = pairwiseClearance(pitT.points, ft.outline);
    assert.ok(gap >= -0.5 && gap < 6, `pit-floor ${contact} gap=${gap.toFixed(2)}`);
  }
});

test('dynamic contact shadows track ground below character, fade with height, disappear over empty gap, and stay deterministic on random seek', () => {
  // 1. Có pit-floor bên dưới: bóng mờ đi rõ rệt khi bay qua khe.
  const fPit = makeJumpFilm()();
  const L = legsOf(fPit.rigs.get('xuong-giay')!, fPit.packs.get('xuong-giay')!, 'tam')[0]!.L;
  const jpPit = jumpPlans(fPit, 0, L)[0]!;
  const sfGround = sampleFrame(fPit, 0);
  const shGround = sfGround.shapes?.find((s) => s.id === 'shadow:tam');
  assert.ok(shGround, 'expected contact shadow shape for tam on left-bank');
  assert.ok((shGround.opacity ?? 1) > 0.25 && (shGround.opacity ?? 1) <= 0.31);
  const midFr = Math.round((jpPit.airStart + jpPit.airEnd) / 2);
  const shPit = sampleFrame(fPit, midFr).shapes?.find((s) => s.id === 'shadow:tam');
  assert.ok(shPit && (shPit.opacity ?? 1) < (shGround.opacity ?? 1) * 0.6, 'shadow over deep pit must attenuate significantly');

  // 2. Khe rỗng hoàn toàn (không có pit-floor): bóng biến mất giữa khe rồi hiện lại trên right-ledge.
  const fOpen = makeJumpFilm((d) => {
    d.stage.surfaces = d.stage.surfaces.filter((s: any) => s.id !== 'pit-floor');
  })();
  const midX = characterState(fOpen, 0, midFr).root[0];
  assert.ok(midX > -120 && midX < 100, `mid flight x=${midX} should be over gap`);
  assert.equal(sampleFrame(fOpen, midFr).shapes?.find((s) => s.id === 'shadow:tam'), undefined, 'contact shadow disappears over open gap');
  const shLand = sampleFrame(fOpen, jpPit.end).shapes?.find((s) => s.id === 'shadow:tam');
  assert.ok(shLand && (shLand.opacity ?? 1) > 0.25, 'expected contact shadow shape for tam on right-ledge');

  // Tua ngẫu nhiên khớp tuyệt đối tuần tự.
  const frames = [0, jpPit.airStart, midFr, jpPit.airEnd, jpPit.end, 239];
  const hashes = frames.map((fr) => [fr, canonicalSha256(sampleFrame(fOpen, fr))] as const);
  for (const [fr, sha] of hashes.reverse()) {
    assert.equal(canonicalSha256(sampleFrame(fOpen, fr)), sha, `random seek mismatch at frame ${fr}`);
  }
});

test('fail-closed preconditions & schema validation for gait.jump, film.jumps, and stage.obstacles', () => {
  // Thiếu film.world → ACTION_PRECONDITION.
  assert.throws(
    makeJumpFilm((d) => {
      delete d.world;
    }),
    code('ACTION_PRECONDITION', /film\.world/),
  );

  // Rig thiếu gait.jump (demo-cast) → ACTION_PRECONDITION.
  const demoPack = loadArtPack('assets/demo-cast');
  assert.throws(
    makeJumpFilm((d) => {
      d.packs.push({ id: demoPack.id, version: demoPack.version, manifestSha256: demoPack.manifestSha256 });
      d.characters[0].pack = 'demo-cast';
    }),
    code('ACTION_PRECONDITION', /gait\.jump/),
  );

  // Chồng thời gian giữa walk và jump → FILM_TIMELINE_OVERLAP.
  assert.throws(
    makeJumpFilm((d) => {
      d.jumps[1].start = 20; // chồng walk của lan bắt đầu f8
    }),
    code('FILM_TIMELINE_OVERLAP'),
  );

  // Rig schema âm tính: xương không tồn tại trong gait.jump.poseBones.
  const xgPack = loadArtPack('assets/xuong-giay');
  const rawRig = JSON.parse(readFileSync('assets/xuong-giay/rig.json', 'utf8'));
  const bad = structuredClone(rawRig);
  bad.gait.jump = {
    maxLaunchVyRatio: 1.0,
    maxLaunchVxRatio: 0.6,
    crouchRatio: 0.16,
    landCompressionRatio: 0.18,
    crouchSec: 0.25,
    recoverSec: 0.3,
    tuckRatio: 0.14,
    poseBones: [{ bone: 'ghost-bone', crouchDeg: 10, takeoffDeg: -5, apexDeg: 0, landDeg: 10 }],
  };
  assert.throws(() => validateRig(bad, xgPack), code('RIG_UNKNOWN_PARENT', /ghost-bone/));
});
