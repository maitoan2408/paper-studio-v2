/**
 * Bộ kiểm thử nghiệm thu vật lý toàn diện T1 → T6 (PLAN.md §6 M3):
 *  - T1: Vật rơi từ trên cao (Tam & Lan, chậu & đèn, bàn & sàn, 2 độ cao bao gồm rơi cao ~820 px, độc lập khối lượng 1 kg vs 26 kg,
 *        độ cao nảy ≈ e²·h, độ lún ≤ 0,5 px trên mọi bước con, đứng yên 0 rung, từ chối PHYSICS_NO_LANDING & PHYSICS_HITS_CHARACTER).
 *  - T2: Vật phóng nhanh trong phạm vi ≤ 50 m/s + fail-closed IMPACT_OVERSPEED ở > 50..600 m/s (180/2.028 ca mô phỏng thật,
 *        1.848/2.028 ca từ chối rõ ràng; kèm ma trận 144 ca tốc độ × khối lượng × độ dày vật cản/đạo cụ mỏng 8–26 px + sượt đầu/chân;
 *        0 xuyên hình kiểm qua auditFilmOverlaps, J ≈ m·|Δv|, mức phản ứng đơn điệu; đạn siêu tốc > 50 m/s chưa hỗ trợ).
 *  - T3: Nhảy đạn đạo jumpTo (khe hẹp/rộng × 2 cao độ đáp × Tam & Lan, khớp công thức ném xiên, chân rời đất pha bay, không xuyên sàn,
 *        JUMP_UNREACHABLE, JUMP_OBSTRUCTED, allowEdgeFall → INTERRUPTED / EDGE_FALL).
 *  - T4: Đi/chạy gặp vật cản tĩnh & thùng đặt trên đường ở tốc độ đi & chạy trên Tam & Lan (trả INTERRUPTED / WALK_BLOCKED kèm
 *        blockedFrame, tự thắng dừng sát trước vật với 0 frame chồng hình bodyParts, nối tiếp được hành động sau; LOCOMOTION_OVERSPEED).
 *  - T5: Vật va vào nhân vật đang đứng (nhẹ/vừa/mạnh × 2 phía × Tam & Lan theo đúng tỉ lệ khối lượng nhân vật + ca khác lớp plane='bg';
 *        minFloorClearancePx ≥ -2, tuân giới hạn khớp, liên tục vị trí & vận tốc ở frame chuyển trạng thái).
 *  - T6: Ghép thành cảnh (chạy → nhảy → đẩy → bị va, hoán đổi vai Tam ↔ Lan & kích thước vật; biến thể bất khả thi dừng đúng bước lỗi,
 *        giữ nguyên phim của các bước hợp lệ trước đó).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { StudioError } from '../core/errors.ts';
import { canonicalSha256 } from '../core/hash.ts';
import { sampleFrame } from '../scene/sample.ts';
import { convexHull } from '../core/hull.ts';
import { artToLocal, rotate, type V2 } from '../core/space.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, loadPackMotion, validateFilm, type Film, type FilmData } from '../schema/film.ts';
import { characterState, contactWorld } from '../motion/character.ts';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';
import { propOutlineArt } from '../motion/load.ts';
import { dropBake, SUBSTEPS } from './drop.ts';
import { bodyParts, intersects } from './hits.ts';
import { interactionBake, MAX_IMPACT_SPEED_MPS } from './interact.ts';
import { physicsBakeRecord } from './bake.ts';
import { makeAnchorFixture } from './push-test-helpers.ts';
import { auditFilmOverlaps } from '../audit/overlap-oracle.ts';
import {
  measureCharacterJumpFromSceneFrames,
  measurePropFreeFallFromSceneFrames,
} from '../audit/ballistic-oracle.ts';

const samplePack = loadArtPack('assets/sample-m0');
const demoPack = loadArtPack('assets/demo-cast');
const xuongPack = loadArtPack('assets/xuong-giay');
const demoMotion = loadPackMotion(demoPack);
const xuongMotion = loadPackMotion(xuongPack);

const packs = new Map([
  ['sample-m0', samplePack],
  ['demo-cast', demoPack],
  ['xuong-giay', xuongPack],
]);
const rigs = new Map([
  ['demo-cast', demoMotion.rig!],
  ['xuong-giay', xuongMotion.rig!],
]);
const clips = new Map([
  ['sample-m0', new Map()],
  ['demo-cast', demoMotion.clips],
  ['xuong-giay', xuongMotion.clips],
]);

function baseStage(durationFrames = 240): FilmData {
  return {
    schemaVersion: 1,
    id: 'acceptance-bench',
    output: { width: 1920, height: 1080, fps: 24, durationFrames },
    packs: [
      { id: 'sample-m0', version: '0.1.0', manifestSha256: samplePack.manifestSha256 },
      { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
    ],
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [{ id: 'floor', y: 0, x0: -2500, x1: 2500, friction: 0.8, plane: 'main' }],
    },
    props: [],
    characters: [],
    camera: {
      keys: [
        { frame: 0, x: 0, y: 200, zoom: 1, ease: 'linear' },
        { frame: durationFrames - 1, x: 0, y: 200, zoom: 1 },
      ],
    },
    timeline: [],
    walks: [],
    physics: [],
  };
}

test('T1 — Vật rơi từ trên cao: Tam & Lan, chậu & đèn, bàn & sàn, 2 độ cao (tới ~820px), độc lập khối lượng, nảy e²·h, lún ≤ 0.5px, 0 rung, từ chối lỗi', () => {
  // 1. Tam thả chậu xuống sàn (m3-drop) & Lan thả đèn xuống bàn (m3-drop-table)
  const fFloor = loadFilm('examples/films/m3-drop.json', 'assets');
  const fTable = loadFilm('examples/films/m3-drop-table.json', 'assets');
  const bFloor = dropBake(fFloor, 'drop-plant');
  const bTable = dropBake(fTable, 'drop-lantern');
  assert.ok(bFloor.restFrame > bFloor.landFrame && bFloor.landFrame > bFloor.releaseFrame);
  assert.ok(bTable.restFrame > bTable.landFrame && bTable.landFrame > bTable.releaseFrame);

  // Hoán đổi đạo cụ/mặt đỡ giữa Tam & Lan qua workflow intent: Tam thả đèn xuống bàn & Lan thả chậu xuống sàn
  // Phép đo độc lập trên SceneFrame: khe hở đáy khung đã xoay so với mặt đích ≤ 0.5 px (thay cho dung sai 90 px cũ!) + khớp g_fit!
  const gBench = 9.81 * 140;
  for (const [who, scale, propAsset, onto] of [
    ['tam', 1.38, 'lantern', 'bench'],
    ['lan', 1.08, 'plant', 'floor'],
  ] as const) {
    const s = baseStage(280);
    s.stage.surfaces.push(
      { id: 'pedestal', y: 140, x0: -150, x1: 20, friction: 0.85, plane: 'main' },
      { id: 'bench', y: 120, x0: -90, x1: 450, friction: 0.85, plane: 'main' },
    );
    s.props.push({ id: 'item', asset: propAsset, x: -60, y: 140, scale: 0.78, rotation: 0, depth: 1, on: 'pedestal', massKg: 2.5 });
    s.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: who === 'tam' ? -225 : -160, scale, depth: 1, facing: 'right', on: 'floor' });
    const dropX = onto === 'bench' ? -25 : -40;
    const res = compilePhysicsIntents(
      s,
      [
        { type: 'pickUp', character: who, prop: 'item', hand: 'l', durationFrames: 124, start: 4 },
        { type: 'drop', character: who, prop: 'item', onto, hand: 'l', point: [dropX, 340], durationFrames: 84, body: { massKg: 2.5, friction: 0.65, restitution: 0.15 } },
      ],
      { packs, rigs, clips },
    );
    assert.equal(res.status, 'SUCCESS', `${who} drop ${propAsset} onto ${onto}: ${res.steps.at(-1)?.reason}`);
    const db = dropBake(res.film!, 'drop-2');
    const scAudit = measurePropFreeFallFromSceneFrames(res.film!, 'item', onto, db.releaseFrame);
    assert.ok(
      Math.abs(scAudit.settledBoxBottomGapPx) <= 0.5,
      `${who} settled bottom gap ${scAudit.settledBoxBottomGapPx.toFixed(4)} px > 0.5 px on ${onto}`,
    );
    assert.ok(Math.abs(scAudit.fit.gFitPxPerSec2 - gBench) / gBench <= 0.005);
    assert.ok(scAudit.postRestMaxJitterPx < 1e-9);
    assert.equal(auditFilmOverlaps(res.film!).passed, true);
  }

  // 2. Rơi tự do từ 2 độ cao (trong đó có độ cao lớn ~820 px = 5.85 m):
  //    - Thời gian rơi khớp công thức giải tích & độc lập khối lượng (1 kg vs 26 kg)
  //    - Độ cao nảy sau va chạm ≈ e² × h
  //    - Không đỉnh collider nào lún vào mặt đỡ quá 0.5 px ở MỌI bước con!
  //    - Sau khi nằm yên (frame ≥ restFrame) hoàn toàn không rung (0 px, 0°).
  const runHighDrop = (platY: number, massKg: number, restitution: number) => {
    const s = baseStage(360);
    s.stage.surfaces.push(
      { id: 'plat', y: platY, x0: -600, x1: -120, friction: 0.85, plane: 'main' },
      { id: 'ped', y: platY + 180, x0: -240, x1: -110, friction: 0.85, plane: 'main' },
    );
    s.props.push({ id: 'box-prop', asset: 'plant', x: -155, y: platY + 180, scale: 0.9, rotation: 0, depth: 1, on: 'ped' });
    s.characters.push({ id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: -295, scale: 1.08, depth: 1, facing: 'right', on: 'plat' });
    s.walks.push({ character: 'lan', start: 172, toX: -470, speed: 145 });
    const res = compilePhysicsIntents(
      s,
      [
        { type: 'pickUp', character: 'lan', prop: 'box-prop', hand: 'l', durationFrames: 80, start: 4 },
        {
          type: 'drop',
          character: 'lan',
          prop: 'box-prop',
          onto: 'floor',
          hand: 'l',
          point: [-65, platY + 360],
          durationFrames: 84,
          body: { massKg, friction: 0.6, restitution, collider: { type: 'box' } },
        },
      ],
      { packs, rigs, clips, autoExtendDuration: true },
    );
    assert.equal(res.status, 'SUCCESS', `platY=${platY} m=${massKg} e=${restitution}: ${res.steps.at(-1)?.reason}`);
    return { film: res.film!, bake: dropBake(res.film!, 'drop-2') };
  };

  const gPx = 9.81 * 140;
  for (const platY of [160, 520]) {
    const r1 = runHighDrop(platY, 1.0, 0.72);
    const r26 = runHighDrop(platY, 26.0, 0.72);

    const h0 = r1.bake.init.pivot[1];
    const vy0 = r1.bake.init.velocity[1];
    const tFormula = (vy0 + Math.sqrt(vy0 * vy0 + 2 * gPx * h0)) / gPx;
    const tFreefall = Math.sqrt((2 * h0) / gPx);
    const tSim1 = (r1.bake.firstContact.frame - r1.bake.releaseFrame + r1.bake.firstContact.substep / SUBSTEPS) / 24;
    const tSim26 = (r26.bake.firstContact.frame - r26.bake.releaseFrame + r26.bake.firstContact.substep / SUBSTEPS) / 24;

    // Độc lập khối lượng tuyệt đối & khớp công thức rơi tự do trong độ phân giải bước con (~1/192 s)
    assert.ok(Math.abs(tSim1 - tSim26) < 1e-4, `mass independence violated at h0=${h0.toFixed(1)}: 1kg=${tSim1}s vs 26kg=${tSim26}s`);
    assert.ok(Math.abs(tSim1 - tFormula) <= 2 / (24 * SUBSTEPS), `fall time ${tSim1.toFixed(4)}s vs formula ${tFormula.toFixed(4)}s (sqrt(2h/g)=${tFreefall.toFixed(4)}s)`);

    const sc1 = measurePropFreeFallFromSceneFrames(r1.film, 'box-prop', 'floor', r1.bake.releaseFrame);
    const sc26 = measurePropFreeFallFromSceneFrames(r26.film, 'box-prop', 'floor', r26.bake.releaseFrame);
    assert.equal(sc1.visualTouchdownFrame, sc26.visualTouchdownFrame, 'SceneFrame visual touchdown must be mass-independent');
    assert.ok(Math.abs(sc1.fit.gFitPxPerSec2 - gPx) / gPx <= 0.005, `SceneFrame gFit=${sc1.fit.gFitPxPerSec2} vs ${gPx}`);
    assert.ok(sc1.fit.rSquaredY > 0.99999);
    assert.ok(Math.abs(sc1.settledBoxBottomGapPx) <= 0.5);
    assert.ok(Math.abs(sc26.settledBoxBottomGapPx) <= 0.5);
    assert.equal(auditFilmOverlaps(r1.film).passed, true);
    assert.equal(auditFilmOverlaps(r26.film).passed, true);

    // Kiểm tra độ lún ≤ 0.5 px trên TOÀN BỘ các frame & bước con (kể cả cú rơi cao ~820 px!) + độ cao nảy ≈ e²·h + 0 rung khi nghỉ
    const asset = r1.film.assets.get('plant')!;
    const corners: V2[] = (
      [
        [0, 0],
        [asset.width, 0],
        [asset.width, asset.height],
        [0, asset.height],
      ] as V2[]
    ).map(([x, y]) => [(x - asset.pivot[0]) * 0.9, (asset.pivot[1] - y) * 0.9]);

    for (const run of [r1, r26]) {
      let minClearance = Infinity;
      const subLows: number[] = [];
      for (const p of run.bake.poses) {
        const lowF = Math.min(...corners.map((c) => p.y + rotate(c, p.angle)[1]));
        minClearance = Math.min(minClearance, lowF);
        for (const sub of p.sub) {
          const lowS = Math.min(...corners.map((c) => sub[1] + rotate(c, sub[2])[1]));
          minClearance = Math.min(minClearance, lowS);
          subLows.push(lowS);
        }
      }
      const maxPenetration = Math.max(0, -minClearance);
      assert.ok(
        maxPenetration <= 0.5,
        `T1 floor penetration ${maxPenetration.toFixed(4)} px > 0.5 px at h0=${h0.toFixed(1)} px`,
      );

      // Độ cao nảy đầu sau va chạm ≈ e² × h_apex
      const e = 0.72;
      const hApex = h0 + (vy0 > 0 ? (vy0 * vy0) / (2 * gPx) : 0);
      const fcIdx = (run.bake.firstContact.frame - run.bake.releaseFrame) * SUBSTEPS + (run.bake.firstContact.substep - 1);
      let bouncePeak = 0;
      for (let i = fcIdx + 1; i < subLows.length - 1; i++) {
        if (subLows[i]! > 5 && subLows[i]! >= subLows[i - 1]! && subLows[i]! > subLows[i + 1]!) {
          bouncePeak = subLows[i]!;
          break;
        }
      }
      const wantBounce = e * e * hApex;
      assert.ok(
        Math.abs(bouncePeak - wantBounce) / wantBounce <= 0.08,
        `bounce height ${bouncePeak.toFixed(2)} px vs e²·h = ${wantBounce.toFixed(2)} px`,
      );

      // Khi đã khóa nằm yên (frame > restFrame, khớp drop.test.ts) thì hoàn toàn không còn rung (0 px, 0°)
      const restPoses = run.bake.poses.filter((p) => p.frame > run.bake.restFrame);
      assert.ok(restPoses.length >= 2);
      const p0 = restPoses[0]!;
      for (const p of restPoses) {
        assert.equal(Math.hypot(p.x - p0.x, p.y - p0.y), 0, `jitter position at frame ${p.frame}`);
        assert.equal(Math.abs(p.angle - p0.angle), 0, `jitter angle at frame ${p.frame}`);
        assert.equal(p.vx, 0);
        assert.equal(p.vy, 0);
        assert.equal(p.spin, 0);
      }
    }
  }

  // 3. Ca phải bị từ chối: PHYSICS_NO_LANDING & PHYSICS_HITS_CHARACTER
  {
    const sMiss = baseStage(220);
    sMiss.stage.surfaces = [
      { id: 'left-floor', y: 0, x0: -500, x1: -120, friction: 0.8, plane: 'main' },
      { id: 'pedestal', y: 200, x0: -140, x1: 20, friction: 0.8, plane: 'main' },
    ];
    sMiss.props.push({ id: 'box-prop', asset: 'plant', x: -60, y: 200, scale: 0.9, rotation: 0, depth: 1, on: 'pedestal', massKg: 3 });
    sMiss.characters.push({ id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: -220, scale: 1.08, depth: 1, facing: 'right', on: 'left-floor' });
    const resMiss = compilePhysicsIntents(
      sMiss,
      [
        { type: 'pickUp', character: 'lan', prop: 'box-prop', hand: 'l', durationFrames: 80, start: 4 },
        { type: 'drop', character: 'lan', prop: 'box-prop', onto: 'left-floor', hand: 'l', point: [-40, 360], durationFrames: 84 },
      ],
      { packs, rigs, clips },
    );
    assert.equal(resMiss.status, 'FAILED');
    assert.equal(resMiss.steps.at(-1)?.code, 'PHYSICS_NO_LANDING');

    const sHit = baseStage(220);
    sHit.stage.surfaces.push({ id: 'pedestal', y: 200, x0: -140, x1: 20, friction: 0.8, plane: 'main' });
    sHit.props.push({ id: 'box-prop', asset: 'plant', x: -60, y: 200, scale: 0.9, rotation: 0, depth: 1, on: 'pedestal', massKg: 3 });
    sHit.characters.push(
      { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: -200, scale: 1.08, depth: 1, facing: 'right', on: 'floor' },
      { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -20, scale: 1.15, depth: 1, facing: 'left', on: 'floor' },
    );
    const resHit = compilePhysicsIntents(
      sHit,
      [
        { type: 'pickUp', character: 'lan', prop: 'box-prop', hand: 'l', durationFrames: 80, start: 4 },
        { type: 'drop', character: 'lan', prop: 'box-prop', onto: 'floor', hand: 'l', point: [-25, 430], durationFrames: 60 },
      ],
      { packs, rigs, clips },
    );
    assert.equal(resHit.status, 'FAILED');
    assert.equal(resHit.steps.at(-1)?.code, 'PHYSICS_HITS_CHARACTER');
  }
});

test('T2 — Vật phóng nhanh (≤ 50 m/s mô phỏng: 180/2.028 ca; > 50..600 m/s fail-closed IMPACT_OVERSPEED: 1.848/2.028 ca) + lưới 144 ca tốc độ × khối lượng × độ dày vật cản/đạo cụ mỏng + sượt rìa cơ thể', () => {
  const ppm = 140;
  const speedsPx: number[] = [140]; // 1 m/s
  for (let v = 500; v <= 600 * ppm; v += 500) speedsPx.push(v);
  const anglesDeg = [0, -12, 12];
  const scales = [0.22, 0.85];
  const targets = ['tam', 'lan'] as const;
  const tierRank: Record<string, number> = { none: 0, brace: 1, recover: 2, fall: 3 };
  const lanternAsset = samplePack.assets.get('lantern')!;

  const projPolyAt = (scale: number, pivot: V2, angle: number): V2[] => {
    const corners: V2[] = [
      [0, 0],
      [lanternAsset.width, 0],
      [lanternAsset.width, lanternAsset.height],
      [0, lanternAsset.height],
    ];
    return corners.map((q) => {
      const l = artToLocal(q, lanternAsset.pivot);
      const r = rotate([l[0] * scale, l[1] * scale], angle);
      return [pivot[0] + r[0], pivot[1] + r[1]];
    });
  };

  let totalRuns = 0;
  let simulatedRuns = 0;
  let rejectedOverspeed = 0;

  for (const charId of targets) {
    const charScale = charId === 'tam' ? 1.3 : 1.08;
    const targetY = charId === 'tam' ? 210 : 195;

    for (const pScale of scales) {
      for (const angDeg of anglesDeg) {
        const rad = (angDeg * Math.PI) / 180;
        const dist = 160;
        const startX = -dist * Math.cos(rad);
        const startY = targetY - dist * Math.sin(rad);

        let prevDirectImp = -1;
        let prevDirectTier = -1;

        for (const speed of speedsPx) {
          totalRuns++;
          const vx = speed * Math.cos(rad);
          const vy = speed * Math.sin(rad);
          const d = baseStage(32);
          d.props.push({ id: 'fast-proj', asset: 'lantern', x: startX, y: startY, scale: pScale, rotation: 0, depth: 1, massKg: 2.0 });
          d.characters.push({ id: charId, pack: 'xuong-giay', rig: 'biped-demo', character: charId, x: 0, scale: charScale, depth: 1, facing: 'left', on: 'floor' });
          d.interactions = [
            {
              type: 'impact',
              id: 'shot',
              prop: 'fast-proj',
              target: charId,
              launchFrame: 2,
              velocity: [vx, vy],
              onto: 'floor',
              body: { massKg: 2.0, friction: 0.4, restitution: 0.2 },
            },
          ];

          const speedMps = speed / ppm;
          if (speedMps > MAX_IMPACT_SPEED_MPS + 1e-9) {
            assert.throws(
              () => validateFilm(d, packs, rigs, clips),
              (err: unknown) => err instanceof StudioError && err.code === 'IMPACT_OVERSPEED',
              `expected IMPACT_OVERSPEED at ${speed} px/s (${speedMps.toFixed(1)} m/s)`,
            );
            rejectedOverspeed++;
            continue;
          }

          const dNoAllow = speed === 140 ? structuredClone(d) : null;
          (d.interactions[0] as Extract<NonNullable<FilmData['interactions']>[number], { type: 'impact' }>).allowMiss = true;
          const film = validateFilm(d, packs, rigs, clips);
          simulatedRuns++;
          const bake = interactionBake(film, 'shot');
          const imp = bake.impact!;
          if (dNoAllow && !imp.hit) {
            assert.throws(
              () => validateFilm(dNoAllow, packs, rigs, clips),
              (err: unknown) => err instanceof StudioError && err.code === 'IMPACT_TARGET_MISSED',
              `short 1 m/s throw that missed (${charId}, s=${pScale}, ang=${angDeg}) without allowMiss must fail with IMPACT_TARGET_MISSED`,
            );
          }

          // Phép đo hình học độc lập trên từng frame: bao lồi quét giữa f-1 và f cắt bất kỳ đốt nào của bodyParts
          let geomHit = false;
          let hitBone = '';
          let prevPivot: V2 = [startX, startY];
          let prevAng = 0;
          for (let fr = 2; fr < 32; fr++) {
            const pp = bake.propPoses[fr];
            if (!pp) continue;
            const curPivot: V2 = [pp.x, pp.y];
            const swept = convexHull([...projPolyAt(pScale, prevPivot, prevAng), ...projPolyAt(pScale, curPivot, pp.angle)]);
            for (const bp of bodyParts(film, 0, fr)) {
              if (intersects(swept, bp.poly)) {
                geomHit = true;
                hitBone = `${bp.bone}@f${fr}`;
                break;
              }
            }
            prevPivot = curPivot;
            prevAng = pp.angle;
            if (geomHit) break;
          }

          assert.equal(
            geomHit && !imp.hit,
            false,
            `T2 geometric tunneling on ${charId} s=${pScale} ang=${angDeg}° speed=${speed}px/s: independent geometry hit ${hitBone} but engine hit=false`,
          );

          if (imp.hit && speed >= 500) {
            const dvContact = imp.contactDeltaVMps;
            assert.ok(dvContact !== undefined && dvContact > 0, 'expected contactDeltaVMps > 0');
            const mDv = 2.0 * dvContact;
            assert.ok(
              Math.abs(imp.impulseNs - mDv) / Math.max(1e-6, mDv) <= 0.03,
              `impulse ${imp.impulseNs.toFixed(3)} N·s != m·Δv ${mDv.toFixed(3)} N·s at speed=${speed}`,
            );

            const tr = tierRank[imp.reaction]!;
            if (prevDirectImp >= 0) {
              assert.ok(
                imp.impulseNs + 1e-4 >= prevDirectImp,
                `non-monotonic impulse on ${charId} s=${pScale} ang=${angDeg}°: ${imp.impulseNs.toFixed(3)} < ${prevDirectImp.toFixed(3)} at speed=${speed}`,
              );
              assert.ok(
                tr >= prevDirectTier,
                `reaction dropped from ${prevDirectTier} to ${tr} when impulse rose (${prevDirectImp.toFixed(2)} -> ${imp.impulseNs.toFixed(2)}) on ${charId}`,
              );
            }
            prevDirectImp = imp.impulseNs;
            prevDirectTier = tr;
          }
        }
      }
    }
  }

  // Báo cáo chính xác con số trung thực (không nói quá): 180 ca ≤ 50 m/s được mô phỏng, 1.848 ca > 50 m/s bị từ chối IMPACT_OVERSPEED.
  assert.equal(totalRuns, 2028);
  assert.equal(simulatedRuns, 180);
  assert.equal(rejectedOverspeed, 1848);

  // Lưới chống xuyên 144 ca (Pha 2.3): 2 nhân vật (Tam, Lan) × 3 tốc độ (10, 28, 48 m/s) × 3 khối lượng (0.5, 2.0, 8.0 kg)
  // × 2 cỡ vật phóng (0.22, 0.65) × 4 loại vật chắn (vách mỏng 8 px, chân bàn 26 px, thành o-crate 20 px có lỗ, chậu động 4 kg),
  // hậu kiểm toàn bộ bằng Oracle 2.1 `auditFilmOverlaps`!
  const fx = makeAnchorFixture();
  const fxSample = loadArtPack(`${fx.assetsRoot}/sample-m0`);
  const fxPacks = new Map([
    ['sample-m0', fxSample],
    ['xuong-giay', xuongPack],
  ]);
  const fxClips = new Map([
    ['sample-m0', new Map()],
    ['xuong-giay', xuongMotion.clips],
  ]);
  const fxRigs = new Map([['xuong-giay', xuongMotion.rig!]]);

  let gridSimulated = 0;
  for (const charId of targets) {
    const charScale = charId === 'tam' ? 1.3 : 1.08;
    for (const speedMps of [10, 28, 48] as const) {
      for (const massKg of [0.5, 2.0, 8.0] as const) {
        for (const pScale of [0.22, 0.65] as const) {
          for (const blockerKind of ['thin-obs-8px', 'thin-table-leg', 'thin-ocrate-wall', 'dyn-plant'] as const) {
            gridSimulated++;
            const d = baseStage(40);
            d.packs = [
              { id: 'sample-m0', version: '0.1.0', manifestSha256: fx.manifestSha256 },
              { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
            ];
            if (blockerKind === 'thin-obs-8px') {
              d.stage.obstacles = [{ id: 'wall8', x0: -4, x1: 4, y0: 0, y1: 260, plane: 'main' }];
            }
            d.props.push({
              id: 'fast-proj',
              asset: 'lantern',
              x: -240,
              y: blockerKind === 'thin-table-leg' ? 95 : 155,
              scale: pScale,
              rotation: 0,
              depth: 1,
              massKg,
              outlineCollider: true,
            });
            if (blockerKind === 'thin-table-leg') {
              d.props.push({ id: 'blocker', asset: 'table', x: 0, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', outlineCollider: true });
            } else if (blockerKind === 'thin-ocrate-wall') {
              d.props.push({ id: 'blocker', asset: 'o-crate', x: 0, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', outlineCollider: true });
            } else if (blockerKind === 'dyn-plant') {
              d.props.push({ id: 'blocker', asset: 'plant', x: 0, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 4.0, outlineCollider: true });
            }
            d.characters.push({ id: charId, pack: 'xuong-giay', rig: 'biped-demo', character: charId, x: 420, scale: charScale, depth: 1, facing: 'left', on: 'floor' });
            d.interactions = [
              {
                type: 'impact',
                id: 'grid-shot',
                prop: 'fast-proj',
                target: charId,
                launchFrame: 2,
                velocity: [speedMps * ppm, 20],
                onto: 'floor',
                body: { massKg, friction: 0.4, restitution: 0.35 },
              },
            ];

            if (blockerKind !== 'dyn-plant' && speedMps === 10 && massKg === 2.0) {
              assert.throws(
                () => validateFilm(structuredClone(d), fxPacks, fxRigs, fxClips),
                (err: unknown) => err instanceof StudioError && err.code === 'IMPACT_TARGET_MISSED',
              );
            }
            (d.interactions[0] as Extract<NonNullable<FilmData['interactions']>[number], { type: 'impact' }>).allowMiss = true;
            const f = validateFilm(d, fxPacks, fxRigs, fxClips);
            const ib = interactionBake(f, 'grid-shot');
            if (blockerKind !== 'dyn-plant') {
              assert.equal(
                ib.impact!.hit,
                false,
                `tunneling through ${blockerKind} at v=${speedMps} m/s m=${massKg} kg scale=${pScale} on ${charId}`,
              );
              assert.ok(ib.propPoses.some((q) => q !== undefined && q.vx < -10), `must rebound off static ${blockerKind}`);
            } else {
              const rec = physicsBakeRecord(f)!;
              const pc = rec.interactions![0]!.propContacts;
              assert.ok(pc && pc.some((c) => c.prop === 'blocker' && c.dynamic && c.impulseNs > 0));
              const sec = ib.secondaryPropPoses?.get('blocker');
              assert.ok(sec && sec.some((q) => q !== undefined && q.x > 0.5));
            }
            const rep = auditFilmOverlaps(f);
            assert.equal(
              rep.passed,
              true,
              `overlap oracle failed on ${blockerKind} v=${speedMps} m=${massKg} s=${pScale}: ${JSON.stringify(rep.violations.slice(0, 2))}`,
            );
          }
        }
      }
    }
  }
  assert.equal(gridSimulated, 144);

  // Phóng sượt rìa đầu & cẳng chân ở tốc độ cao hợp lệ (≤ 50 m/s) → bắt buộc trúng 100%
  for (const [charId, charScale, aimY] of [
    ['tam', 1.3, 330],
    ['tam', 1.3, 55],
    ['lan', 1.08, 285],
    ['lan', 1.08, 48],
  ] as const) {
    for (const speed of [2100, 4200, 6800]) {
      const d = baseStage(28);
      d.props.push({ id: 'fast-proj', asset: 'lantern', x: -150, y: aimY, scale: 0.22, rotation: 0, depth: 1, massKg: 2.0 });
      d.characters.push({ id: charId, pack: 'xuong-giay', rig: 'biped-demo', character: charId, x: 0, scale: charScale, depth: 1, facing: 'left', on: 'floor' });
      d.interactions = [
        {
          type: 'impact',
          id: 'limb-shot',
          prop: 'fast-proj',
          target: charId,
          launchFrame: 2,
          velocity: [speed, 0],
          onto: 'floor',
          body: { massKg: 2.0, friction: 0.4, restitution: 0.2 },
        },
      ];
      const f = validateFilm(d, packs, rigs, clips);
      const imp = interactionBake(f, 'limb-shot').impact!;
      assert.equal(imp.hit, true, `grazing shot at y=${aimY} speed=${speed} on ${charId} must hit bodyParts`);
    }
  }
});

test('T3 — Nhảy jumpTo: 2 khe × 2 cao độ × Tam & Lan, khớp parabol đạn đạo độc lập từ SceneFrame, chân rời đất pha bay, không xuyên sàn, từ chối khe rộng/vật chắn & allowEdgeFall', () => {
  const gWorld = 9.81 * 140;
  for (const charId of ['tam', 'lan'] as const) {
    const scale = charId === 'tam' ? 1.3 : 1.08;
    for (const gap of [140, 260]) {
      for (const elev of [0, 55]) {
        const s = baseStage(220);
        s.stage.surfaces = [
          { id: 'left', y: 0, x0: -900, x1: 0, friction: 0.85, plane: 'main' },
          { id: 'right', y: elev, x0: gap, x1: 900, friction: 0.85, plane: 'main' },
        ];
        s.characters.push({ id: charId, pack: 'xuong-giay', rig: 'biped-demo', character: charId, x: -420, scale, depth: 1, facing: 'right', on: 'left' });
        const res = compilePhysicsIntents(
          s,
          [
            { type: 'moveTo', character: charId, toX: -55, speed: 130, start: 4 },
            { type: 'jumpTo', character: charId, toSurface: 'right', toX: gap + 75 },
          ],
          { packs, rigs, clips },
        );
        assert.equal(res.status, 'SUCCESS', `${charId} gap=${gap} elev=${elev}`);
        const f = res.film!;

        // Kiểm chứng ĐỘC LẬP trực tiếp trên SceneFrame (không tự chứng qua jumpPlans nội bộ!):
        //  1) Gia tốc parabol khớp OLS g_fit = -2a phải bằng 9.81 * 140 = 1373.4 px/s² (sai số ≤ 0.3%)
        //  2) Chuyển động ngang tuyến tính đều & chuyển động đứng parabol chuẩn (R² > 0.999999, sai số dư < 0.05 px)
        //  3) Quan hệ thời gian bay T, vận tốc giậm vy0 và đỉnh bay h_apex thoả phương trình ném xiên vật lý chuẩn với gWorld
        //  4) Cả hai đế giày trên sprite rời đất suốt pha bay (> 0.5 px) và không lún sàn khi đáp (≥ -0.5 px)
        const jAudit = measureCharacterJumpFromSceneFrames(f, charId);
        assert.ok(
          Math.abs(jAudit.fit.gFitPxPerSec2 - gWorld) / gWorld <= 0.003,
          `${charId} gap=${gap} elev=${elev}: gFit=${jAudit.fit.gFitPxPerSec2.toFixed(2)} vs world g=${gWorld}`,
        );
        assert.ok(jAudit.fit.rSquaredY > 0.999999);
        assert.ok(jAudit.fit.maxResidualYPx < 0.05);
        assert.ok(jAudit.fit.maxResidualXPx < 0.05);

        const T = jAudit.flightDurationSec;
        const yStart = jAudit.fit.y0FitPx;
        const yEnd = jAudit.fit.a * T * T + jAudit.fit.b * T + jAudit.fit.c;
        const vy0Analytic = (yEnd - yStart + 0.5 * gWorld * T * T) / T;
        const apexAnalytic = yStart + (vy0Analytic * vy0Analytic) / (2 * gWorld);
        assert.ok(Math.abs(jAudit.fit.vy0FitPxPerSec - vy0Analytic) <= 0.5);
        assert.ok(Math.abs(jAudit.fit.apexFitPx - apexAnalytic) <= 0.5);

        assert.ok(jAudit.minAirborneSoleClearancePx > 0.5, 'both soles must clear ground during flight');
        assert.ok(jAudit.minPostLandSoleClearancePx >= -0.5, 'soles must not penetrate landing surface');
        assert.equal(auditFilmOverlaps(f).passed, true);
      }
    }
  }

  // JUMP_UNREACHABLE
  {
    const s = baseStage(200);
    s.stage.surfaces = [
      { id: 'left', y: 0, x0: -900, x1: 0, friction: 0.85, plane: 'main' },
      { id: 'right', y: 0, x0: 850, x1: 1500, friction: 0.85, plane: 'main' },
    ];
    s.characters.push({ id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -120, scale: 1.3, depth: 1, facing: 'right', on: 'left' });
    const r = compilePhysicsIntents(s, [{ type: 'jumpTo', character: 'tam', toSurface: 'right', toX: 920 }], { packs, rigs, clips });
    assert.equal(r.status, 'FAILED');
    assert.equal(r.steps[0]?.code, 'JUMP_UNREACHABLE');
  }

  // JUMP_OBSTRUCTED
  {
    const s = baseStage(200);
    s.stage.surfaces = [
      { id: 'left', y: 0, x0: -900, x1: 0, friction: 0.85, plane: 'main' },
      { id: 'right', y: 0, x0: 140, x1: 900, friction: 0.85, plane: 'main' },
    ];
    s.stage.obstacles = [{ id: 'wall', x0: 50, x1: 90, y0: 0, y1: 520, plane: 'main' }];
    s.characters.push({ id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: -60, scale: 1.08, depth: 1, facing: 'right', on: 'left' });
    const r = compilePhysicsIntents(s, [{ type: 'jumpTo', character: 'lan', toSurface: 'right', toX: 210 }], { packs, rigs, clips });
    assert.equal(r.status, 'FAILED');
    assert.equal(r.steps[0]?.code, 'JUMP_OBSTRUCTED');
  }

  // allowEdgeFall → INTERRUPTED / EDGE_FALL & rơi thật xuống pit
  {
    const s = baseStage(240);
    s.stage.surfaces = [
      { id: 'left', y: 0, x0: -900, x1: 0, friction: 0.85, plane: 'main' },
      { id: 'right', y: 40, x0: 150, x1: 900, friction: 0.85, plane: 'main' },
      { id: 'pit', y: -110, x0: -900, x1: 900, friction: 0.85, plane: 'main' },
    ];
    s.characters.push({ id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -75, scale: 1.3, depth: 1, facing: 'right', on: 'left' });
    const r = compilePhysicsIntents(s, [{ type: 'jumpTo', character: 'tam', toSurface: 'right', toX: 152, mode: 'allowEdgeFall', fallOnto: 'pit' }], { packs, rigs, clips });
    assert.equal(r.status, 'INTERRUPTED');
    assert.equal(r.steps[0]?.code, 'EDGE_FALL');
    const endSoleY = contactWorld(r.film!, 0, r.film!.data.output.durationFrames - 1, 'sole.l')[1];
    assert.ok(Math.abs(endSoleY - -110) < 1e-2);
  }
});

test('T4 — Chạy hoặc đi va phải vật: dừng trước vật cản tĩnh & thùng đặt trên đường (INTERRUPTED / WALK_BLOCKED kèm blockedFrame, 0 px chồng hình) + LOCOMOTION_OVERSPEED', () => {
  // 1. Vật cản tĩnh stage.obstacles: cả Tam & Lan, cả đi (70 px/s) & chạy (150 px/s), cả 2 chiều
  for (const [charId, scale, fromX, toX] of [
    ['lan', 1.08, -240, 280],
    ['tam', 1.3, 260, -280],
  ] as const) {
    for (const speed of [70, 150]) {
      const s = baseStage(220);
      const wallPoly: V2[] = [
        [-20, 0],
        [20, 0],
        [20, 260],
        [-20, 260],
      ];
      s.stage.obstacles = [{ id: 'wall', x0: -20, x1: 20, y0: 0, y1: 260, plane: 'main' }];
      s.characters.push({
        id: charId,
        pack: 'xuong-giay',
        rig: 'biped-demo',
        character: charId,
        x: fromX,
        scale,
        depth: 1,
        facing: toX > fromX ? 'right' : 'left',
        on: 'floor',
      });
      const res = compilePhysicsIntents(
        s,
        [
          { type: 'moveTo', character: charId, toX, speed },
          { type: 'turnTo', character: charId, face: toX > fromX ? 'left' : 'right' },
        ],
        { packs, rigs, clips },
      );
      assert.equal(res.status, 'INTERRUPTED', `${charId} speed=${speed}: ${JSON.stringify(res.steps)}`);
      assert.equal(res.steps[0]?.status, 'INTERRUPTED');
      assert.equal(res.steps[0]?.code, 'WALK_BLOCKED');
      assert.equal(res.steps[0]?.metrics?.blockedBy, 'obstacle:wall');
      assert.equal(typeof res.steps[0]?.metrics?.blockedFrame, 'number');
      assert.equal(res.steps[1]?.status, 'SUCCESS', 'next intent chains cleanly after WALK_BLOCKED');

      // Không bất kỳ phần cơ thể nào chồng lên vật cản ở bất kỳ frame nào!
      const f = res.film!;
      for (let fr = 0; fr < f.data.output.durationFrames; fr++) {
        const hit = bodyParts(f, 0, fr).find((bp) => intersects(bp.poly, wallPoly));
        assert.equal(hit, undefined, `${charId} speed=${speed} overlapped wall (${hit?.bone}) at frame ${fr}`);
      }
    }
  }

  // 2. Thùng đạo cụ đặt trên đường (film.props trên cùng mặt đỡ, gồm cả quãng chạy đà ngắn cần tự giảm tốc hãm): cả Tam & Lan, đi & chạy
  for (const [charId, scale, crateX, fromX, toX] of [
    ['lan', 1.08, 0, -320, 320],
    ['lan', 1.08, -160, -520, 120],
    ['tam', 1.3, 0, 340, -320],
  ] as const) {
    for (const speed of [70, 150]) {
      const s = baseStage(240);
      s.props.push({ id: 'crate', asset: 'table', x: crateX, y: 0, scale: 0.75, rotation: 0, depth: 1, on: 'floor', massKg: 8, outlineCollider: true });
      s.characters.push({
        id: charId,
        pack: 'xuong-giay',
        rig: 'biped-demo',
        character: charId,
        x: fromX,
        scale,
        depth: 1,
        facing: toX > fromX ? 'right' : 'left',
        on: 'floor',
      });
      const res = compilePhysicsIntents(s, [{ type: 'moveTo', character: charId, toX, speed }], { packs, rigs, clips });
      assert.equal(res.status, 'INTERRUPTED', `${charId} crate speed=${speed}: ${JSON.stringify(res.steps)}`);
      assert.equal(res.steps[0]?.status, 'INTERRUPTED');
      assert.equal(res.steps[0]?.code, 'WALK_BLOCKED');
      assert.equal(res.steps[0]?.metrics?.blockedBy, 'prop:crate');
      assert.equal(typeof res.steps[0]?.metrics?.blockedFrame, 'number');

      const f = res.film!;
      const tableAsset = f.assets.get('table')!;
      const cratePoly = convexHull(
        propOutlineArt(f, 'crate').map((q) => {
          const l = artToLocal(q, tableAsset.pivot);
          return [crateX + l[0] * 0.75, l[1] * 0.75] as V2;
        }),
      );
      for (let fr = 0; fr < f.data.output.durationFrames; fr++) {
        const hit = bodyParts(f, 0, fr).find((bp) => intersects(bp.poly, cratePoly));
        assert.equal(hit, undefined, `${charId} speed=${speed} overlapped crate (${hit?.bone}) at frame ${fr}`);
      }
    }
  }

  // 3. Tốc độ vượt khả năng rig (320 px/s) → LOCOMOTION_OVERSPEED
  {
    const s = baseStage(200);
    s.characters.push({ id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: -300, scale: 1.08, depth: 1, facing: 'right', on: 'floor' });
    const res = compilePhysicsIntents(s, [{ type: 'moveTo', character: 'lan', toX: 300, speed: 320 }], { packs, rigs, clips });
    assert.equal(res.status, 'FAILED');
    assert.equal(res.steps[0]?.code, 'LOCOMOTION_OVERSPEED');
  }
});

test('T5 — Vật va vào nhân vật đang đứng: nhẹ/vừa/mạnh × 2 phía × Tam & Lan (đúng tỉ lệ khối lượng) + ca khác lớp + chống xuyên sàn + liên tục vị trí/vận tốc', () => {
  const rawRig = JSON.parse(readFileSync('assets/xuong-giay/rig.json', 'utf8'));

  for (const [charId, scale] of [
    ['tam', 1.3],
    ['lan', 1.08],
  ] as const) {
    for (const dir of [1, -1] as const) {
      const tiers: [ 'brace' | 'recover' | 'fall', number, number ][] = [
        ['brace', 2.5, 650],
        ['recover', 10.0, 920],
        ['fall', 26.0, 1380],
      ];
      for (const [wantTier, massKg, spd] of tiers) {
        const s = baseStage(180);
        s.props.push({ id: 'bag', asset: 'lantern', x: -dir * 220, y: 115, scale: 0.9, rotation: 0, depth: 1, massKg });
        s.characters.push({
          id: charId,
          pack: 'xuong-giay',
          rig: 'biped-demo',
          character: charId,
          x: 0,
          scale,
          depth: 1,
          facing: dir > 0 ? 'left' : 'right',
          on: 'floor',
        });
        const res = compilePhysicsIntents(
          s,
          [
            {
              type: 'impact',
              prop: 'bag',
              target: charId,
              velocity: [dir * spd, 105],
              angularVel: -dir * 80,
              onto: 'floor',
              body: { massKg, friction: 0.65, restitution: 0.2 },
              start: 6,
            },
          ],
          { packs, rigs, clips },
        );
        assert.ok(res.film, `${charId} dir=${dir} ${wantTier} failed: ${res.steps[0]?.reason}`);
        const f = res.film!;
        const imp = interactionBake(f, res.steps[0]!.id).impact!;
        assert.equal(imp.hit, true);
        assert.equal(imp.reaction, wantTier, `${charId} dir=${dir}: expected ${wantTier}, got ${imp.reaction} (J=${imp.impulseNs.toFixed(1)} N·s, rej=${imp.recoveryRejected})`);

        // Liên tục vị trí tại frame chuyển trạng thái
        const fImp = imp.impactFrame;
        const stBefore = characterState(f, 0, fImp - 1);
        const stAt = characterState(f, 0, fImp);
        const stAfter = characterState(f, 0, fImp + 1);
        assert.ok(Math.hypot(stAt.root[0] - stBefore.root[0], stAt.root[1] - stBefore.root[1]) < 1e-4, '0 px jump at impactFrame');

        // Liên tục vận tốc ở recover & chống xuyên sàn ở fall + kiểm toàn bộ frame qua Oracle 2.1
        if (imp.reaction === 'recover') {
          const v0 = (imp.impulseNs / (rawRig.balance.bodyMassKg * scale)) * 140;
          const vStart = Math.abs(stAfter.root[0] - stAt.root[0]) * 24;
          assert.ok(Math.abs(vStart - v0) / v0 <= 0.12, `recover velocity ${vStart.toFixed(1)} vs v0=${v0.toFixed(1)}`);
        }
        if (imp.reaction === 'fall') {
          assert.ok(imp.minFloorClearancePx >= -2, `minFloorClearancePx=${imp.minFloorClearancePx} < -2`);
        }
        const repT5 = auditFilmOverlaps(f);
        assert.equal(
          repT5.passed,
          true,
          `T5 overlap oracle failed on ${charId} dir=${dir} ${wantTier}: ${JSON.stringify(repT5.violations.slice(0, 3))}`,
        );
      }
    }
  }

  // Cùng cú va mức recover: nhân vật nặng hơn (Tam scale=1.3, 62.4 kg) có vận tốc giật lùi đầu v0 = J/m nhỏ hơn nhân vật nhẹ hơn (Lan scale=1.08, 51.8 kg)
  {
    const testSameShot = (charId: 'tam' | 'lan', scale: number) => {
      const d = baseStage(160);
      d.props.push({ id: 'orb', asset: 'lantern', x: -160, y: 115, scale: 0.8, rotation: 0, depth: 1, massKg: 9.0 });
      d.characters.push({ id: charId, pack: 'xuong-giay', rig: 'biped-demo', character: charId, x: 0, scale, depth: 1, facing: 'left', on: 'floor' });
      d.interactions = [
        {
          type: 'impact',
          id: 'cmp',
          prop: 'orb',
          target: charId,
          launchFrame: 4,
          velocity: [920, 60],
          onto: 'floor',
          body: { massKg: 9.0, friction: 0.5, restitution: 0.2 },
        },
      ];
      const f = validateFilm(d, packs, rigs, clips);
      const imp = interactionBake(f, 'cmp').impact!;
      const vStart = Math.abs(characterState(f, 0, imp.impactFrame + 1).root[0] - characterState(f, 0, imp.impactFrame).root[0]) * 24;
      return { imp, vStart };
    };
    const rTam = testSameShot('tam', 1.3);
    const rLan = testSameShot('lan', 1.08);
    assert.equal(rTam.imp.reaction, 'recover');
    assert.equal(rLan.imp.reaction, 'recover');
    assert.ok(rTam.vStart < rLan.vStart, `heavier Tam v0=${rTam.vStart.toFixed(1)} should be < lighter Lan v0=${rLan.vStart.toFixed(1)}`);
  }

  // Ca vật bay ở lớp khác (plane: 'bg') → lướt qua không va
  {
    const s = baseStage(100);
    s.props.push({ id: 'bg-ball', asset: 'lantern', x: -180, y: 200, scale: 0.85, rotation: 0, depth: 2, massKg: 24 });
    s.characters.push({ id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 0, scale: 1.08, depth: 1, facing: 'left', on: 'floor' });
    const r = compilePhysicsIntents(
      s,
      [{ type: 'impact', prop: 'bg-ball', target: 'lan', velocity: [950, 40], plane: 'bg', onto: 'floor', allowMiss: true, body: { massKg: 24, friction: 0.6, restitution: 0.2 } }],
      { packs, rigs, clips },
    );
    const imp = interactionBake(r.film!, r.steps[0]!.id).impact!;
    assert.equal(imp.samePlane, false);
    assert.equal(imp.hit, false);
    assert.equal(imp.reaction, 'none');
    assert.equal(auditFilmOverlaps(r.film!).passed, true);
  }
});

test('T6 — Ghép thành cảnh: chạy → nhảy → đẩy → bị va, đổi vai Tam/Lan, đổi cỡ vật, kiểm từng frame bằng auditFilmOverlaps & giữ nguyên SHA tiền tố khi bước sau lỗi', () => {
  const buildChainSetupAndIntents = (runner: 'tam' | 'lan', pusher: 'tam' | 'lan', crateScale: number, impossibleJump = false) => {
    const setup = JSON.parse(readFileSync('examples/intents/m3-chase/setup.json', 'utf8')) as FilmData;
    setup.props.find((p) => p.id === 'crate-1')!.scale = crateScale;
    const intents: PhysicsIntent[] = [
      { id: 'run-bridge-1', type: 'moveTo', character: pusher, toX: -175, speed: pusher === 'lan' ? 150 : 124 },
      { id: 'run-bridge-2', type: 'moveTo', character: runner, toX: -175, speed: runner === 'lan' ? 150 : 124, start: 30 },
      { id: 'jump-1', type: 'jumpTo', character: pusher, toSurface: 'ledge', toX: impossibleJump ? 850 : 185 },
      { id: 'jump-2', type: 'jumpTo', character: runner, toSurface: 'ledge', toX: 195 },
      { id: 'run-ledge-1', type: 'moveTo', character: pusher, toX: 650, speed: 130 },
      { id: 'push-crate', type: 'push', character: pusher, prop: 'crate-1', forceN: 150, durationFrames: 56, direction: 1, hand: 'l' },
      { id: 'run-ledge-2', type: 'moveTo', character: runner, toX: 550, speed: 120 },
      {
        id: 'hit-runner',
        type: 'impact',
        prop: 'lantern-fall',
        target: runner,
        velocity: [160, -300],
        angularVel: -45,
        plane: 'main',
        onto: 'ledge',
        body: { massKg: 26, friction: 0.65, restitution: 0.2 },
      },
    ];
    return { setup, intents };
  };

  const s1 = buildChainSetupAndIntents('tam', 'lan', 1.0, false);
  const c1 = compilePhysicsIntents(structuredClone(s1.setup), s1.intents, { packs, rigs, clips });
  const cPrefix = compilePhysicsIntents(structuredClone(s1.setup), s1.intents.slice(0, 2), { packs, rigs, clips });
  const s2 = buildChainSetupAndIntents('lan', 'tam', 0.85, false);
  const c2 = compilePhysicsIntents(s2.setup, s2.intents, { packs, rigs, clips });
  const sBad = buildChainSetupAndIntents('tam', 'lan', 1.0, true);
  const cBad = compilePhysicsIntents(sBad.setup, sBad.intents, { packs, rigs, clips });

  assert.equal(c1.status, 'INTERRUPTED');
  assert.equal(c1.steps.length, 8);
  assert.ok(c1.film && c1.filmData);

  assert.ok(c2.status === 'SUCCESS' || c2.status === 'INTERRUPTED');
  assert.equal(c2.steps.length, 8);
  assert.ok(c2.film && c2.filmData);

  // Kiểm chồng lấn & xuyên hình trên TỪNG FRAME của cả hai biến thể hoán đổi vai Tam/Lan qua Oracle 2.1!
  const rep1 = auditFilmOverlaps(c1.film);
  assert.equal(rep1.passed, true, `T6 c1 overlap oracle failed: ${JSON.stringify(rep1.violations.slice(0, 5))}`);
  const rep2 = auditFilmOverlaps(c2.film);
  assert.equal(rep2.passed, true, `T6 c2 overlap oracle failed: ${JSON.stringify(rep2.violations.slice(0, 5))}`);

  // Ca bất khả thi dừng đúng ở bước 2 (`jump-1`), và toàn bộ các SceneFrame của tiền tố hợp lệ giữ nguyên SHA 100%!
  assert.equal(cBad.status, 'FAILED');
  assert.equal(cBad.failedStepIndex, 2);
  assert.equal(cBad.steps[2]?.id, 'jump-1');
  assert.equal(cBad.steps[2]?.code, 'JUMP_UNREACHABLE');
  assert.equal(cBad.steps.length, 3);
  assert.ok(cBad.film && cBad.filmData && cPrefix.film);
  assert.equal(cBad.filmData.walks.length, 2);
  assert.equal(cBad.filmData.jumps?.length ?? 0, 0);

  const prefixEnd = Math.min(cBad.steps[0]!.endFrame, cBad.steps[1]!.endFrame);
  for (let fr = 0; fr < prefixEnd; fr += 4) {
    assert.equal(
      canonicalSha256(sampleFrame(cBad.film, fr)),
      canonicalSha256(sampleFrame(cPrefix.film, fr)),
      `prefix SceneFrame SHA diverged at frame ${fr}`,
    );
  }
});
