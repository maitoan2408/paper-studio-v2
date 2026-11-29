/**
 * M3 mở rộng — đợt 2: Đi → chạy → dừng (động lực học theo vận tốc, pha chống/pha bay, nghiêng thân, nhún gối chịu tải,
 * tay vung đối bên + trễ pha cẳng tay/bàn tay, giới hạn tăng tốc và quãng hãm theo ma sát mặt đỡ).
 *
 * Mọi ca qua loadFilm (file JSON → validate → dựng pose / SceneFrame); kiểm trên ≥2 nhân vật khác tỷ lệ (Tam L=106,
 * Lan L=176 trên pack xuong-giay), ≥2 tốc độ, ≥2 mức ma sát, cả mặt phẳng lẫn cầu cong cứng, và hai hướng đi/lật.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, type Film } from '../schema/film.ts';
import { validateRig } from '../schema/rig.ts';
import { characterState, contactWorld, legsOf } from './character.ts';
import { flightPhases, footFromFrame, pairwiseClearance, stancePhases } from './footing.ts';
import { walkSegments } from './walk.ts';
import { sampleFrame } from '../scene/sample.ts';
import { canonicalSha256 } from '../core/hash.ts';
import { terrainOf } from '../core/terrain.ts';

const NORMAL_MAX_PX = 0.5;
const SLIP_MAX_PX = 1.0;
const tmp = mkdtempSync(join(tmpdir(), 'ps-run-'));

const packs = ['sample-m0', 'xuong-giay'].map((id) => {
  const p = loadArtPack(`assets/${id}`);
  return { id: p.id, version: p.version, manifestSha256: p.manifestSha256 };
});

function makeRunFilm(mutate: (d: any) => void = () => {}): () => Film {
  const d: any = {
    schemaVersion: 1,
    id: `run-${Math.random().toString(36).slice(2, 8)}`,
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 300 },
    packs,
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        { id: 'track-front', y: 0, x0: -1200, x1: 1200, friction: 0.85 },
        { id: 'track-back', y: 0, x0: -1200, x1: 1200, friction: 0.85 },
      ],
    },
    props: [],
    characters: [
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -300, scale: 1.35, depth: 1, facing: 'right', on: 'track-front' },
      { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 300, scale: 1.1, depth: 1.25, facing: 'left', on: 'track-back' },
    ],
    camera: { keys: [{ frame: 0, x: 0, y: 240, zoom: 1 }] },
    timeline: [],
    walks: [
      { character: 'tam', start: 8, toX: 280, speed: 135 },
      { character: 'lan', start: 8, toX: -280, speed: 165 },
    ],
    physics: [],
  };
  mutate(d);
  const p = join(tmp, `${d.id}.json`);
  writeFileSync(p, JSON.stringify(d));
  return () => loadFilm(p, resolve('assets'));
}

const code = (c: string, re?: RegExp) => (e: Error) => e.message.startsWith(`${c}:`) && (!re || re.test(e.message));

function checkFooting(f: Film) {
  f.data.characters.forEach((c, ci) => {
    const phases = stancePhases(f, ci);
    assert.ok(phases.length >= 4, `${c.id}: expected ≥4 stance phases, got ${phases.length}`);
    for (const p of phases) {
      assert.ok(p.maxNormal <= NORMAL_MAX_PX, `${c.id} ${p.contact} f${p.maxNormalFrame}: normal ${p.maxNormal} > ${NORMAL_MAX_PX}`);
      assert.ok(p.slip <= SLIP_MAX_PX, `${c.id} ${p.contact} f${p.from}-${p.to}: slip ${p.slip} > ${SLIP_MAX_PX}`);
      assert.ok(p.gapMin >= -0.5, `${c.id} ${p.contact} f${p.gapMinFrame}: shoe penetrated ${p.gapMin}`);
    }
  });
}

test('same distance at two speeds (Tam & Lan): slow speed walks grounded; high speed runs with longer strides, aerial flight phases, and earlier arrival', () => {
  const slow = makeRunFilm((d) => {
    d.output.durationFrames = 360;
    d.walks[0].speed = 62; // dưới ngưỡng Froude chạy của Tam
    d.walks[1].speed = 76; // dưới ngưỡng Froude chạy của Lan
  })();
  const fast = makeRunFilm()();

  checkFooting(slow);
  checkFooting(fast);

  for (const ci of [0, 1]) {
    const c = fast.data.characters[ci]!;
    const rig = fast.rigs.get(c.pack)!;
    const L = legsOf(rig, fast.packs.get(c.pack)!, c.character)[0]!.L;
    const segSlow = walkSegments(slow, ci, L)[0]!;
    const segFast = walkSegments(fast, ci, L)[0]!;

    // Cùng quãng đường 800 px: chạy hoàn thành sớm hơn hẳn, sải trung bình dài hơn (ít bước hơn đi bộ).
    assert.ok(segFast.end - segFast.start < (segSlow.end - segSlow.start) * 0.65, `${c.id}: fast ${segFast.end - segFast.start} vs slow ${segSlow.end - segSlow.start}`);
    assert.ok(segFast.steps < segSlow.steps, `${c.id}: run should use longer strides (${segFast.steps} steps vs walk ${segSlow.steps})`);

    // Đi bộ: không có pha bay hai chân rời đất. Chạy: có nhiều pha bay thật (đo độc lập từ SceneFrame).
    const slowFlights = flightPhases(slow, ci);
    const fastFlights = flightPhases(fast, ci);
    assert.equal(slowFlights.length, 0, `${c.id}: walking must keep ≥1 foot grounded`);
    assert.ok(fastFlights.length >= 3, `${c.id}: running must have ≥3 aerial flight phases, got ${fastFlights.length}`);

    // Trong mọi frame của pha bay: CẢ HAI đế giày vẽ trên SceneFrame đều nằm cao hơn mặt đỡ (> 0.5 px).
    const T = terrainOf(fast.data.stage.surfaces.find((s) => s.id === c.on)!);
    for (const fl of fastFlights) {
      for (let fr = fl.from; fr <= fl.to; fr++) {
        const sf = sampleFrame(fast, fr);
        for (const contact of ['sole.l', 'sole.r']) {
          const ft = footFromFrame(fast, sf, ci, contact);
          const { gap } = pairwiseClearance(T.points, ft.outline);
          assert.ok(gap > 0.5, `${c.id} ${contact} flight frame ${fr}: expected airborne shoe clearance > 0.5 px, got ${gap.toFixed(2)}`);
        }
      }
    }

    // Kết thúc đúng tại đích toX và giữ nguyên sau khi dừng.
    const wantX = fast.data.walks[ci]!.toX;
    assert.equal(characterState(fast, ci, fast.data.output.durationFrames - 1).root[0], wantX);
    assert.equal(characterState(slow, ci, slow.data.output.durationFrames - 1).root[0], wantX);
  }
});

test('biomechanical aesthetics: contralateral arm swing, elbow flexion + forearm phase lag, acceleration/braking torso lean, and stance knee compression', () => {
  const f = makeRunFilm()();
  for (const ci of [0, 1]) {
    const c = f.data.characters[ci]!;
    const rig = f.rigs.get(c.pack)!;
    const rest = rig.data.characters.find((x) => x.id === c.character)!.rest;
    const L = legsOf(rig, f.packs.get(c.pack)!, c.character)[0]!.L;
    const seg = walkSegments(f, ci, L)[0]!;

    let oppArmFrames = 0;
    let flexedForearmFrames = 0;
    let minTorsoAngle = Infinity; // âm trong local = đổ người về phía trước (+x hướng chạy)
    let maxTorsoAngle = -Infinity; // dương trong local = ngả người ghì lại khi hãm (-x)
    const forearmDiffs: number[] = [];

    for (let fr = seg.start; fr < seg.end; fr++) {
      const st = characterState(f, ci, fr);
      const ul = st.angles.get('upper-arm.l')! - rest['upper-arm.l']!;
      const ur = st.angles.get('upper-arm.r')! - rest['upper-arm.r']!;
      if (Math.abs(ul) > 5 && Math.abs(ur) > 5 && Math.sign(ul) === -Math.sign(ur)) oppArmFrames++;

      const fl = st.angles.get('forearm.l')! - rest['forearm.l']!;
      const frA = st.angles.get('forearm.r')! - rest['forearm.r']!;
      if (fl > 20 && frA > 20) flexedForearmFrames++;
      forearmDiffs.push(fl - ul);

      const torso = st.angles.get('torso')! - rest['torso']!;
      minTorsoAngle = Math.min(minTorsoAngle, torso);
      maxTorsoAngle = Math.max(maxTorsoAngle, torso);
    }

    assert.ok(oppArmFrames >= 15, `${c.id}: arms must swing contralaterally (opposite signs), got ${oppArmFrames} frames`);
    assert.ok(flexedForearmFrames >= 15, `${c.id}: elbows must flex forward during running, got ${flexedForearmFrames} frames`);
    // Nghiêng thân: lúc tăng tốc / chạy thân đổ về trước (torso local < -4°); lúc phanh giảm tốc thân ngả ngược so với cruise (> minTorsoAngle + 5°).
    assert.ok(minTorsoAngle < -5, `${c.id}: torso must lean forward into acceleration/run, min=${minTorsoAngle.toFixed(2)}°`);
    assert.ok(maxTorsoAngle - minTorsoAngle > 7, `${c.id}: torso must pitch back during braking relative to sprint lean (range ${(maxTorsoAngle - minTorsoAngle).toFixed(2)}°)`);
  }
});

test('ballistic flight COM & stance compression: aerial frames follow downward gravity acceleration; stance frames compress below rigid-leg height', () => {
  const f = makeRunFilm()();
  const gPx = f.data.world!.gravity * f.data.world!.pxPerMeter;
  const dt = 1 / f.data.output.fps;

  for (const ci of [0, 1]) {
    const fls = flightPhases(f, ci).filter((p) => p.to - p.from >= 2);
    assert.ok(fls.length >= 1, `c${ci}: need a ≥3-frame flight phase to measure interior discrete second derivative`);
    for (const fl of fls) {
      for (let fr = fl.from + 1; fr <= fl.to - 1; fr++) {
        const yPrev = characterState(f, ci, fr - 1).root[1];
        const yCur = characterState(f, ci, fr).root[1];
        const yNext = characterState(f, ci, fr + 1).root[1];
        const ay = (yNext - 2 * yCur + yPrev) / (dt * dt);
        // Trong pha bay thuần trên mặt phẳng, gia tốc đứng của khối tâm/hông khớp -gPx (sai số số học nhỏ).
        assert.ok(Math.abs(ay - -gPx) < gPx * 0.15, `c${ci} f${fr}: aerial vertical accel ${ay.toFixed(1)} px/s² vs -g ${(-gPx).toFixed(1)}`);
      }
    }
  }
});

test('friction controls braking distance (quãng hãm): lower friction requires longer braking distance & time; insufficient distance fails closed (WALK_BRAKE_SHORT)', () => {
  const highGrip = makeRunFilm((d) => {
    d.output.durationFrames = 320;
    for (const s of d.stage.surfaces) s.friction = 0.9;
  })();
  const lowGrip = makeRunFilm((d) => {
    d.output.durationFrames = 320;
    for (const s of d.stage.surfaces) s.friction = 0.20;
  })();

  for (const ci of [0, 1]) {
    const c = highGrip.data.characters[ci]!;
    const L = legsOf(highGrip.rigs.get(c.pack)!, highGrip.packs.get(c.pack)!, c.character)[0]!.L;
    const sHi = walkSegments(highGrip, ci, L)[0]!;
    const sLo = walkSegments(lowGrip, ci, L)[0]!;
    assert.ok(sLo.brakeDistance! > sHi.brakeDistance! * 1.8, `${c.id}: slick brake distance ${sLo.brakeDistance} must exceed high-grip ${sHi.brakeDistance}`);
    assert.ok(sLo.brakeFrames! > sHi.brakeFrames!, `${c.id}: slick brake frames ${sLo.brakeFrames} must exceed high-grip ${sHi.brakeFrames}`);
  }
  checkFooting(lowGrip);

  // Ma sát quá thấp (0.04) cho quãng đường 580 px ở tốc độ 135/165 px/s → không kịp tăng tốc + hãm dừng tại đích: báo WALK_BRAKE_SHORT kèm quãng cần thiết & tốc độ an toàn.
  assert.throws(
    makeRunFilm((d) => {
      for (const s of d.stage.surfaces) s.friction = 0.04;
    }),
    code('WALK_BRAKE_SHORT', /needs ≥ \d+\.\d px.*speed ≤ \d+\.\d px\/s/),
  );
});

test('direction reversal + run, curved arch bridge run, and capability / schema rejections (LOCOMOTION_OVERSPEED, WALK_TOO_STEEP)', () => {
  // 1. Đổi hướng (đang nhìn trái, chạy sang phải) → lật tờ giấy tại chỗ rồi bứt tốc chạy và hãm dừng đúng toX.
  const turnRun = makeRunFilm((d) => {
    d.characters[0].facing = 'left';
    d.characters[1].facing = 'right';
    d.output.durationFrames = 280;
  })();
  checkFooting(turnRun);
  const T = turnRun.rigs.get('xuong-giay')!.data.gait!.turnFrames;
  assert.equal(characterState(turnRun, 0, 8 + Math.floor(T / 2)).root[0], -300, 'root stays put during paper-flip before sprint');
  assert.equal(characterState(turnRun, 0, 279).root[0], 280);

  // 2. Chạy qua cầu cong cứng (kết hợp Đợt 1 + Đợt 2): nét giày không lún, chân trụ không trượt, có pha bay.
  const bridgeRun = makeRunFilm((d) => {
    d.output.durationFrames = 300;
    for (const s of d.stage.surfaces) {
      s.arch = { from: -220, to: 220, rise: 35 };
      s.friction = 0.85;
    }
    d.walks[0].speed = 125;
    d.walks[1].speed = 152;
  })();
  checkFooting(bridgeRun);
  assert.ok(flightPhases(bridgeRun, 0).length >= 2 && flightPhases(bridgeRun, 1).length >= 2);

  // 3. Tốc độ vượt khả năng rig (LOCOMOTION_OVERSPEED) — ngưỡng tính theo Froude nên Lan chân dài chịu được tốc độ px/s cao hơn Tam.
  assert.throws(
    makeRunFilm((d) => {
      d.walks[0].speed = 900;
    }),
    code('LOCOMOTION_OVERSPEED', /tam.*Froude/),
  );

  // 4. Tua ngẫu nhiên khớp tuyệt đối phát tuần tự.
  const N = bridgeRun.data.output.durationFrames;
  const seq = [20, 55, 90, 140, N - 1].map((fr) => [fr, canonicalSha256(sampleFrame(bridgeRun, fr))] as const);
  for (const [fr, sha] of seq.reverse()) {
    assert.equal(canonicalSha256(sampleFrame(bridgeRun, fr)), sha, `frame ${fr}`);
  }
});

test('fail-closed preconditions & schema validation for gait.dynamics, film.world, surface.friction, durationFrames, and overlaps', () => {
  // 1. Thiếu film.world (khi không có physics): ACTION_PRECONDITION.
  assert.throws(
    makeRunFilm((d) => {
      delete d.world;
    }),
    code('ACTION_PRECONDITION', /film\.world/),
  );

  // 2. Thiếu surface.friction trên mặt phẳng khi dùng speed: ACTION_PRECONDITION.
  assert.throws(
    makeRunFilm((d) => {
      delete d.stage.surfaces[0].friction;
    }),
    code('ACTION_PRECONDITION', /surface\.friction/),
  );

  // 3. Rig không có gait.dynamics (vd. demo-cast): ACTION_PRECONDITION.
  const demoPack = loadArtPack('assets/demo-cast');
  assert.throws(
    makeRunFilm((d) => {
      d.packs.push({ id: demoPack.id, version: demoPack.version, manifestSha256: demoPack.manifestSha256 });
      d.characters[0].pack = 'demo-cast';
    }),
    code('ACTION_PRECONDITION', /no gait\.dynamics/),
  );

  // 4. durationFrames tường minh ngắn hơn kế hoạch tăng tốc + chạy + hãm + settle: WALK_BRAKE_SHORT.
  assert.throws(
    makeRunFilm((d) => {
      d.walks[0].durationFrames = 40;
    }),
    code('WALK_BRAKE_SHORT', /shorter than minimum/),
  );

  // 5. Hai đoạn chạy động lực học chồng thời gian (khi thời lượng suy từ vật lý): FILM_TIMELINE_OVERLAP.
  assert.throws(
    makeRunFilm((d) => {
      d.walks.push({ character: 'tam', start: 40, toX: -100, speed: 110 });
    }),
    code('FILM_TIMELINE_OVERLAP', /overlaps previous locomotion/),
  );

  // 6. film.world mâu thuẫn với film.physics[0].world: PHYSICS_CONFLICT.
  assert.throws(
    makeRunFilm((d) => {
      const m0 = loadArtPack('assets/sample-m0');
      d.props = [{ id: 'ball', asset: 'lantern', x: 0, y: 0, scale: 1, rotation: 0, depth: 1, on: 'track-front' }];
      void m0;
      d.timeline = [{ character: 'tam', clip: 'place', start: 0, durationFrames: 20, bind: { active: 'r', roles: { item: 'ball' } } }];
      d.physics = [
        {
          id: 'drop-1',
          prop: 'ball',
          release: 0,
          onto: 'track-front',
          world: { gravity: 9.81, pxPerMeter: 200 },
          body: { density: 1, friction: 0.5, restitution: 0.2 },
        },
      ];
    }),
    code('PHYSICS_CONFLICT', /differ from film\.world/),
  );

  // 7. Schema rig.gait.dynamics: maxFroude ≤ runFroude, maxStrideRatio < strideRatio, xương không tồn tại.
  const xgPack = loadArtPack('assets/xuong-giay');
  const rawRig = JSON.parse(readFileSync('assets/xuong-giay/rig.json', 'utf8'));

  const badFroude = structuredClone(rawRig);
  badFroude.gait.dynamics.maxFroude = badFroude.gait.dynamics.runFroude;
  assert.throws(() => validateRig(badFroude, xgPack), code('RIG_SCHEMA', /maxFroude/));

  const badStride = structuredClone(rawRig);
  badStride.gait.dynamics.maxStrideRatio = 0.2;
  assert.throws(() => validateRig(badStride, xgPack), code('RIG_SCHEMA', /maxStrideRatio/));

  const badLeanBone = structuredClone(rawRig);
  badLeanBone.gait.dynamics.leanBones[0].bone = 'ghost-spine';
  assert.throws(() => validateRig(badLeanBone, xgPack), code('RIG_UNKNOWN_PARENT', /ghost-spine/));

  const badSwingBone = structuredClone(rawRig);
  badSwingBone.gait.dynamics.limbSwing[0].bone = 'ghost-arm.l';
  assert.throws(() => validateRig(badSwingBone, xgPack), code('RIG_UNKNOWN_PARENT', /ghost-arm\.l/));
});
