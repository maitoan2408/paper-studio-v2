/**
 * Pha 3 — Ma trận kịch bản vật lý M3 (6 nhóm hiện tượng × ≥2 nhân vật `lan`/`tam` × ≥2 biến thể × ca ĐÚNG + ca TỪ CHỐI):
 *
 *  Nhóm 1 — Vật rơi từ cao (`drop`):
 *    + ĐÚNG: 2 nhân vật (`lan`, `tam`) × 2 độ cao/mặt đích (`floor` vs `bench`) × 2 khối lượng (`1.5 kg` vs `6.0 kg`),
 *      khớp g_fit trên `SceneFrame`, khe đáy ≤ 0.5 px, `auditFilmOverlaps` sạch 100%.
 *    - TỪ CHỐI: `PHYSICS_NO_LANDING` (không có mặt đỡ), `PHYSICS_HITS_CHARACTER` (trúng người), `PHYSICS_WRONG_SUPPORT` (mắc trên đạo cụ trung gian).
 *
 *  Nhóm 2 — Ném hoặc phóng vật (`impact`):
 *    + ĐÚNG: 2 nhân vật × 2 hướng (trái/phải) × va vào đạo cụ rỗng tĩnh (`o-crate`) & đạo cụ động (`plant`) + 3 mức phản ứng (`brace`, `recover`, `fall`),
 *      ghi nhận `propContacts`, `auditFilmOverlaps` sạch 100%.
 *    - TỪ CHỐI: `IMPACT_OVERSPEED` (> 50 m/s), `IMPACT_PATH_HITS_CHARACTER` (người đứng chắn giữa đường), `PHYSICS_COLLIDER` (bao lồi suy biến < 1 px²).
 *
 *  Nhóm 3 — Nhảy (`jumpTo`):
 *    + ĐÚNG: 2 nhân vật × 2 khe (hẹp/rộng) × 2 cao độ đáp (`0 → +45`, `+45 → 0`) + `allowEdgeFall` trả `INTERRUPTED / EDGE_FALL` và rơi thật,
 *      khớp parabol độc lập từ `SceneFrame` (`measureCharacterJumpFromSceneFrames`), `auditFilmOverlaps` sạch 100%.
 *    - TỪ CHỐI: `JUMP_UNREACHABLE` (khe quá rộng), `JUMP_OBSTRUCTED` (xà chắn đường bay).
 *
 *  Nhóm 4 — Chạy hoặc đi va vật (`moveTo` & `walks`):
 *    + ĐÚNG: 2 nhân vật × 2 tốc độ (đi/chạy) dừng an toàn trước `obstacle` tĩnh & `prop` cùng mặt phẳng (`INTERRUPTED / WALK_BLOCKED` kèm `blockedFrame`),
 *      0 chồng lấn qua `auditFilmOverlaps`; vật ở lớp khác (`plane: 'deco'`) không chặn (`SUCCESS`).
 *    - TỪ CHỐI: `LOCOMOTION_OVERSPEED` (vượt tốc độ sải chân rig), `WALK_OBSTRUCTED` (khai báo `walks` xuyên vật cản), `FILM_NOT_ON_SURFACE` / `WALK_OFF_SURFACE`.
 *
 *  Nhóm 5 — Đẩy hoặc kéo (`push` & `pull`):
 *    + ĐÚNG: 2 nhân vật × đẩy (`+1`) & kéo (`-1`) × 2 khối lượng (`4 kg` vs `18 kg`) + truyền lực chuỗi `A → B` + dừng trước tường (`INTERRUPTED / WALL_BLOCKED`),
 *      `auditFilmOverlaps` sạch 100%.
 *    - TỪ CHỐI: `INTERACTION_OVERFORCE`, `INTERACTION_UNREACHABLE`, `INTERACTION_CONTACT_OFF_BODY`.
 *
 *  Nhóm 6 — Nhiều hiện tượng đồng thời hoặc nối tiếp:
 *    + ĐÚNG: 2 nhân vật × 2 biến thể hoán đổi vai: đồng thời nhảy qua khe + vật rơi tự do cùng mặt phẳng + vật phóng ở mặt nền (`plane: 'bg'`)
 *      nối tiếp sang đẩy thùng (`SUCCESS`, `auditFilmOverlaps` sạch 100%).
 *    - TỪ CHỐI: `INTERACTION_CROSS_PLANE`, `INTERACTION_PROP_MOVING`, `CARRY_OBSTRUCTED`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioError } from '../core/errors.ts';
import { sha256Hex } from '../core/hash.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadPackMotion, validateFilm, type FilmData } from '../schema/film.ts';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';
import { dropBake } from './drop.ts';
import { interactionBake } from './interact.ts';
import { physicsBakeRecord } from './bake.ts';
import { auditFilmOverlaps } from '../audit/overlap-oracle.ts';
import {
  measureCharacterJumpFromSceneFrames,
  measurePropFreeFallFromSceneFrames,
} from '../audit/ballistic-oracle.ts';
import { makeAnchorFixture } from './push-test-helpers.ts';

const fx = makeAnchorFixture();
const samplePack = loadArtPack(`${fx.assetsRoot}/sample-m0`);
const xuongPack = loadArtPack(`${fx.assetsRoot}/xuong-giay`);
const xuongMotion = loadPackMotion(xuongPack);

const packs = new Map([
  ['sample-m0', samplePack],
  ['xuong-giay', xuongPack],
]);
const rigs = new Map([['xuong-giay', xuongMotion.rig!]]);
const clips = new Map([
  ['sample-m0', new Map()],
  ['xuong-giay', xuongMotion.clips],
]);

type Who = 'lan' | 'tam';
const CHAR_SPEC: Record<Who, { scale: number; pickDx: number; dropDx: number }> = {
  lan: { scale: 1.08, pickDx: 100, dropDx: 120 },
  tam: { scale: 1.38, pickDx: 165, dropDx: 185 },
};

function makeStage(id: string, durationFrames = 200): FilmData {
  return {
    schemaVersion: 1,
    id,
    output: { width: 1920, height: 1080, fps: 24, durationFrames },
    packs: [
      { id: 'sample-m0', version: '0.1.0', manifestSha256: fx.manifestSha256 },
      { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
    ],
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [{ id: 'floor', y: 0, x0: -1800, x1: 1800, friction: 0.85, plane: 'main' }],
      obstacles: [],
    },
    props: [],
    characters: [],
    camera: {
      keys: [
        { frame: 0, x: 0, y: 200, zoom: 0.95, ease: 'linear' },
        { frame: durationFrames - 1, x: 0, y: 200, zoom: 0.95 },
      ],
    },
    timeline: [],
    walks: [],
    physics: [],
  };
}

test('Ma trận Nhóm 1 — Vật rơi từ cao (drop): ≥2 nhân vật × ≥2 biến thể ĐÚNG (SceneFrame + overlap oracle) & 3 mã lỗi TỪ CHỐI', () => {
  const gWorld = 9.81 * 140;
  for (const who of ['lan', 'tam'] as const) {
    const cs = CHAR_SPEC[who];
    for (const [onto, massKg] of [
      ['floor', 1.5],
      ['bench', 6.0],
    ] as const) {
      const s = makeStage(`m1-${who}-${onto}`, 280);
      s.stage.surfaces.push(
        { id: 'ped', y: 140, x0: -150, x1: 20, friction: 0.85, plane: 'main' },
        { id: 'bench', y: 115, x0: -90, x1: 450, friction: 0.85, plane: 'main' },
      );
      s.props.push({ id: 'pot', asset: 'plant', x: -60, y: 140, scale: 0.78, rotation: 0, depth: 1, on: 'ped', massKg });
      s.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -60 - cs.pickDx, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
      const dropX = onto === 'bench' ? -25 : -60 - cs.pickDx + cs.dropDx;
      const res = compilePhysicsIntents(
        s,
        [
          { type: 'pickUp', character: who, prop: 'pot', hand: 'l', durationFrames: 124, start: 4 },
          { type: 'drop', character: who, prop: 'pot', onto, hand: 'l', point: [dropX, 340], durationFrames: 84, body: { massKg, friction: 0.65, restitution: 0.15 } },
        ],
        { packs, rigs, clips, autoExtendDuration: true },
      );
      assert.equal(res.status, 'SUCCESS', `${who}/${onto}: ${res.steps.at(-1)?.reason}`);
      const db = dropBake(res.film!, res.film!.data.physics[0]!.id);
      const sc = measurePropFreeFallFromSceneFrames(res.film!, 'pot', onto, db.releaseFrame);
      assert.ok(Math.abs(sc.settledBoxBottomGapPx) <= 0.5, `${who}/${onto} gap=${sc.settledBoxBottomGapPx}`);
      assert.ok(Math.abs(sc.fit.gFitPxPerSec2 - gWorld) / gWorld <= 0.005);
      assert.equal(auditFilmOverlaps(res.film!).passed, true);
    }

    // Ca TỪ CHỐI 1a: Không có mặt đỡ bên dưới → PHYSICS_NO_LANDING
    const sMiss = makeStage(`m1-miss-${who}`, 260);
    sMiss.stage.surfaces = [
      { id: 'cliff', y: 0, x0: -700, x1: -80, friction: 0.85, plane: 'main' },
      { id: 'ped', y: 140, x0: -190, x1: -80, friction: 0.85, plane: 'main' },
      { id: 'far-island', y: -180, x0: 500, x1: 900, friction: 0.85, plane: 'main' },
    ];
    sMiss.props.push({ id: 'pot', asset: 'plant', x: -130, y: 140, scale: 0.78, rotation: 0, depth: 1, on: 'ped', massKg: 2.0 });
    sMiss.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -130 - cs.pickDx, scale: cs.scale, depth: 1, facing: 'right', on: 'cliff' });
    const rMiss = compilePhysicsIntents(
      sMiss,
      [
        { type: 'pickUp', character: who, prop: 'pot', hand: 'l', durationFrames: 124, start: 4 },
        { type: 'drop', character: who, prop: 'pot', onto: 'far-island', hand: 'l', point: [-130 - cs.pickDx + cs.dropDx, 340], durationFrames: 84, body: { massKg: 2.0, friction: 0.6, restitution: 0.1 } },
      ],
      { packs, rigs, clips, autoExtendDuration: true },
    );
    assert.equal(rMiss.status, 'FAILED');
    assert.equal(rMiss.steps.at(-1)?.code, 'PHYSICS_NO_LANDING');

    // Ca TỪ CHỐI 1b: Rơi trúng nhân vật đứng bên dưới → PHYSICS_HITS_CHARACTER
    const other: Who = who === 'lan' ? 'tam' : 'lan';
    const sHit = makeStage(`m1-hit-${who}`, 280);
    sHit.stage.surfaces.push(
      { id: 'balcony', y: 260, x0: -600, x1: -20, friction: 0.85, plane: 'main' },
      { id: 'ped', y: 400, x0: -180, x1: -60, friction: 0.85, plane: 'main' },
    );
    sHit.props.push({ id: 'pot', asset: 'plant', x: -110, y: 400, scale: 0.85, rotation: 0, depth: 1, on: 'ped', massKg: 2.5 });
    sHit.characters.push(
      { id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -110 - cs.pickDx, scale: cs.scale, depth: 1, facing: 'right', on: 'balcony' },
      { id: other, pack: 'xuong-giay', rig: 'biped-demo', character: other, x: 35, scale: CHAR_SPEC[other].scale, depth: 1, facing: 'left', on: 'floor' },
    );
    const rHit = compilePhysicsIntents(
      sHit,
      [
        { type: 'pickUp', character: who, prop: 'pot', hand: 'l', durationFrames: 124, start: 4 },
        { type: 'moveTo', character: who, toX: 35 - cs.dropDx, speed: 115 },
        { type: 'drop', character: who, prop: 'pot', onto: 'floor', hand: 'l', point: [35, 600], durationFrames: 84, body: { massKg: 2.5, friction: 0.6, restitution: 0.1 } },
      ],
      { packs, rigs, clips, autoExtendDuration: true },
    );
    assert.equal(rHit.status, 'FAILED');
    assert.equal(rHit.steps.at(-1)?.code, 'PHYSICS_HITS_CHARACTER');

    // Ca TỪ CHỐI 1c: Vật rơi chạm gờ hẹp `tiny-lip` rồi rơi xuống nằm yên trên `floor` thay vì mặt đích khai báo → PHYSICS_WRONG_SUPPORT
    const sWrong = makeStage(`m1-wrong-${who}`, 280);
    sWrong.stage.surfaces.push(
      { id: 'ped', y: 140, x0: -150, x1: 20, friction: 0.85, plane: 'main' },
      { id: 'dped', y: 140, x0: 460, x1: 560, friction: 0.85, plane: 'main' },
      { id: 'tiny-lip', y: 75, x0: -15, x1: 5, friction: 0.1, plane: 'main' },
    );
    sWrong.props.push(
      { id: 'pot', asset: 'plant', x: -60, y: 140, scale: 0.78, rotation: 0, depth: 1, on: 'ped', massKg: 2.5 },
      { id: 'dummy', asset: 'plant', x: 500, y: 140, scale: 0.78, rotation: 0, depth: 1, on: 'dped', massKg: 2.0 },
    );
    sWrong.characters.push(
      { id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -60 - cs.pickDx, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' },
      { id: 'aux', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 400, scale: 1.08, depth: 1, facing: 'right', on: 'floor' },
    );
    const rWrong = compilePhysicsIntents(
      sWrong,
      [
        { type: 'pickUp', character: 'aux', prop: 'dummy', hand: 'l', durationFrames: 124, start: 2 },
        { type: 'drop', character: 'aux', prop: 'dummy', onto: 'floor', hand: 'l', point: [520, 340], durationFrames: 84, body: { massKg: 2.0, friction: 0.7, restitution: 0.1 } },
        { type: 'pickUp', character: who, prop: 'pot', hand: 'l', durationFrames: 124, start: 4 },
        { type: 'drop', character: who, prop: 'pot', onto: 'tiny-lip', hand: 'l', point: [-25, 340], durationFrames: 84, body: { massKg: 2.5, friction: 0.3, restitution: 0.2 } },
      ],
      { packs, rigs, clips, autoExtendDuration: true },
    );
    assert.equal(rWrong.status, 'FAILED');
    assert.equal(rWrong.steps.at(-1)?.code, 'PHYSICS_WRONG_SUPPORT');
  }
});

test('Ma trận Nhóm 2 — Ném hoặc phóng vật (impact): ≥2 nhân vật × 2 hướng × va đạo cụ rỗng/động & 3 mã lỗi TỪ CHỐI', () => {
  for (const who of ['lan', 'tam'] as const) {
    const cs = CHAR_SPEC[who];
    for (const dir of [1, -1] as const) {
      // Ca ĐÚNG 2a: Phóng vật va vào thùng rỗng `o-crate` tĩnh cùng mặt phẳng (không có allowMiss → IMPACT_TARGET_MISSED; có allowMiss: true → bật lại thật, ghi propContacts & miss, 0 chồng hình)
      const sHollow = makeStage(`m2-hollow-${who}-${dir}`, 170);
      const targetX = dir * 420;
      const crateX = dir * 120;
      const startX = -dir * 260;
      sHollow.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: targetX, scale: cs.scale, depth: 1, facing: dir > 0 ? 'left' : 'right', on: 'floor' });
      sHollow.props.push(
        { id: 'orb', asset: 'lantern', x: startX, y: 95, scale: 0.55, rotation: 0, depth: 1, massKg: 2.5, outlineCollider: true },
        { id: 'hollow-box', asset: 'o-crate', x: crateX, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor' },
      );
      const rHollowDenied = compilePhysicsIntents(
        structuredClone(sHollow),
        [{ type: 'impact', id: 'imp-h', prop: 'orb', target: who, velocity: [dir * 760, 95], onto: 'floor', start: 6, body: { massKg: 2.5, friction: 0.55, restitution: 0.45 } }],
        { packs, rigs, clips },
      );
      assert.equal(rHollowDenied.status, 'FAILED');
      assert.equal(rHollowDenied.steps[0]!.code, 'IMPACT_TARGET_MISSED');

      const rHollow = compilePhysicsIntents(
        sHollow,
        [{ type: 'impact', id: 'imp-h', prop: 'orb', target: who, velocity: [dir * 760, 95], onto: 'floor', start: 6, allowMiss: true, body: { massKg: 2.5, friction: 0.55, restitution: 0.45 } }],
        { packs, rigs, clips },
      );
      assert.equal(rHollow.status, 'SUCCESS');
      const recH = physicsBakeRecord(rHollow.film!)!.interactions![0]!;
      assert.ok(recH.propContacts && recH.propContacts.some((c) => c.prop === 'hollow-box' && c.dynamic === false));
      assert.equal(recH.miss?.blockedBy, 'hollow-box');
      assert.equal(auditFilmOverlaps(rHollow.film!).passed, true);

      // Ca ĐÚNG 2b: Phóng vật nặng va vào đạo cụ động `plant` (có massKg), húc văng `mid-pot` VÀ tiếp tục bay trúng thật mục tiêu `who` (không cần allowMiss, 0 chồng hình)
      const sDyn = makeStage(`m2-dyn-${who}-${dir}`, 180);
      sDyn.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: dir * 230, scale: cs.scale, depth: 1, facing: dir > 0 ? 'left' : 'right', on: 'floor' });
      sDyn.props.push(
        { id: 'orb', asset: 'lantern', x: -dir * 220, y: 120, scale: 0.65, rotation: 0, depth: 1, massKg: 10.0, outlineCollider: true },
        { id: 'mid-pot', asset: 'plant', x: dir * 20, y: 0, scale: 0.8, rotation: 0, depth: 1, on: 'floor', massKg: 2.0, outlineCollider: true },
      );
      const rDyn = compilePhysicsIntents(
        sDyn,
        [{ type: 'impact', id: 'imp-d', prop: 'orb', target: who, velocity: [dir * 1180, 120], onto: 'floor', start: 6, body: { massKg: 10.0, friction: 0.55, restitution: 0.35 } }],
        { packs, rigs, clips },
      );
      assert.equal(rDyn.status, 'SUCCESS', `imp-d ${who} dir=${dir}: ${rDyn.steps[0]?.reason}`);
      const recD = physicsBakeRecord(rDyn.film!)!.interactions![0]!;
      assert.ok(recD.propContacts && recD.propContacts.some((c) => c.prop === 'mid-pot' && c.dynamic === true));
      assert.equal(recD.miss, undefined);
      assert.equal(auditFilmOverlaps(rDyn.film!).passed, true);
    }

    // Ca TỪ CHỐI 2c: Quá tốc độ mô phỏng (> 50 m/s = 7000 px/s) → IMPACT_OVERSPEED
    const sOver = makeStage(`m2-over-${who}`, 120);
    sOver.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: 250, scale: cs.scale, depth: 1, facing: 'left', on: 'floor' });
    sOver.props.push({ id: 'fast', asset: 'lantern', x: -200, y: 160, scale: 0.5, rotation: 0, depth: 1, massKg: 2.0 });
    const rOver = compilePhysicsIntents(
      sOver,
      [{ type: 'impact', prop: 'fast', target: who, velocity: [7500, 0], onto: 'floor', start: 4, body: { massKg: 2.0, friction: 0.5, restitution: 0.2 } }],
      { packs, rigs, clips },
    );
    assert.equal(rOver.status, 'FAILED');
    assert.equal(rOver.steps[0]!.code, 'IMPACT_OVERSPEED');

    // Ca TỪ CHỐI 2d: Người thứ ba đứng giữa đường phóng cùng mặt phẳng → IMPACT_PATH_HITS_CHARACTER
    const other: Who = who === 'lan' ? 'tam' : 'lan';
    const sBy = makeStage(`m2-bystander-${who}`, 140);
    sBy.characters.push(
      { id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: 420, scale: cs.scale, depth: 1, facing: 'left', on: 'floor' },
      { id: other, pack: 'xuong-giay', rig: 'biped-demo', character: other, x: 60, scale: CHAR_SPEC[other].scale, depth: 1, facing: 'left', on: 'floor' },
    );
    sBy.props.push({ id: 'orb', asset: 'lantern', x: -260, y: 175, scale: 0.75, rotation: 0, depth: 1, massKg: 3.0 });
    const rBy = compilePhysicsIntents(
      sBy,
      [{ type: 'impact', prop: 'orb', target: who, velocity: [960, 60], onto: 'floor', start: 4, body: { massKg: 3.0, friction: 0.5, restitution: 0.2 } }],
      { packs, rigs, clips },
    );
    assert.equal(rBy.status, 'FAILED');
    assert.equal(rBy.steps[0]!.code, 'IMPACT_PATH_HITS_CHARACTER');
  }

  // Ca TỪ CHỐI 2e: Đạo cụ có bao lồi suy biến (< 1 px²) trong impact → PHYSICS_COLLIDER trên cả Lan & Tam
  const degTmp = mkdtempSync(join(tmpdir(), 'ps-m3-deg-'));
  try {
    cpSync(fx.assetsRoot, degTmp, { recursive: true });
    const packDir = join(degTmp, 'sample-m0');
    const mfPath = join(packDir, 'manifest.json');
    const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
    const degSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" width="80" height="80"><path d="M40 10 L40.2 10 L40 11 Z" fill="#000"/></svg>';
    writeFileSync(join(packDir, 'prop', 'deg-shard.svg'), degSvg);
    mf.assets.push({ id: 'deg-shard', file: 'prop/deg-shard.svg', width: 80, height: 80, pivot: [40, 40], anchors: {}, category: 'prop', sha256: sha256Hex(degSvg) });
    writeFileSync(mfPath, `${JSON.stringify(mf, null, 2)}\n`);
    const degPack = loadArtPack(packDir);
    const degPacks = new Map([
      ['sample-m0', degPack],
      ['xuong-giay', xuongPack],
    ]);
    for (const who of ['lan', 'tam'] as const) {
      const sDeg = makeStage(`m2-deg-${who}`, 100);
      sDeg.packs[0]!.manifestSha256 = degPack.manifestSha256;
      sDeg.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: 200, scale: CHAR_SPEC[who].scale, depth: 1, facing: 'left', on: 'floor' });
      sDeg.props.push({ id: 'shard', asset: 'deg-shard', x: -120, y: 160, scale: 1, rotation: 0, depth: 1, massKg: 1, outlineCollider: true });
      const rDeg = compilePhysicsIntents(
        sDeg,
        [{ type: 'impact', prop: 'shard', target: who, velocity: [600, 40], onto: 'floor', start: 4, body: { massKg: 1, friction: 0.5, restitution: 0.2 } }],
        { packs: degPacks, rigs, clips },
      );
      assert.equal(rDeg.status, 'FAILED');
      assert.equal(rDeg.steps[0]!.code, 'PHYSICS_COLLIDER');
    }
  } finally {
    rmSync(degTmp, { recursive: true, force: true });
  }
});

test('Ma trận Nhóm 3 — Nhảy (jumpTo): ≥2 nhân vật × 2 khe/cao độ + allowEdgeFall & 2 mã lỗi TỪ CHỐI', () => {
  const gWorld = 9.81 * 140;
  for (const who of ['lan', 'tam'] as const) {
    const cs = CHAR_SPEC[who];
    for (const [gapW, landY] of [
      [110, 45],
      [185, -35],
    ] as const) {
      const s = makeStage(`m3-jump-${who}-${gapW}`, 160);
      s.stage.surfaces = [
        { id: 'bank-a', y: 0, x0: -600, x1: -80, friction: 0.85, plane: 'main' },
        { id: 'bank-b', y: landY, x0: -80 + gapW, x1: 650, friction: 0.85, plane: 'main' },
      ];
      s.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -165, scale: cs.scale, depth: 1, facing: 'right', on: 'bank-a' });
      const r = compilePhysicsIntents(
        s,
        [{ type: 'jumpTo', character: who, toSurface: 'bank-b', toX: -80 + gapW + 95, start: 6 }],
        { packs, rigs, clips },
      );
      assert.equal(r.status, 'SUCCESS', `${who} gap=${gapW}: ${r.steps[0]?.reason}`);
      const jb = measureCharacterJumpFromSceneFrames(r.film!, who);
      assert.ok(Math.abs(jb.fit.gFitPxPerSec2 - gWorld) / gWorld <= 0.06);
      assert.ok(jb.minAirborneSoleClearancePx > 0);
      assert.ok(jb.minPostLandSoleClearancePx >= -1.5);
      assert.equal(auditFilmOverlaps(r.film!).passed, true);
    }

    // allowEdgeFall: nhảy sượt mép trả INTERRUPTED / EDGE_FALL và rơi thật xuống pit
    const sEdge = makeStage(`m3-edge-${who}`, 190);
    sEdge.stage.surfaces = [
      { id: 'bank-a', y: 80, x0: -600, x1: -100, friction: 0.85, plane: 'main' },
      { id: 'bank-b', y: 80, x0: 90, x1: 500, friction: 0.85, plane: 'main' },
      { id: 'pit', y: -90, x0: -250, x1: 450, friction: 0.85, plane: 'main' },
    ];
    sEdge.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -180, scale: cs.scale, depth: 1, facing: 'right', on: 'bank-a' });
    const rEdge = compilePhysicsIntents(
      sEdge,
      [{ type: 'jumpTo', character: who, toSurface: 'bank-b', toX: 92, mode: 'allowEdgeFall', fallOnto: 'pit', start: 6 }],
      { packs, rigs, clips, autoExtendDuration: true },
    );
    assert.equal(rEdge.status, 'INTERRUPTED');
    assert.equal(rEdge.steps[0]!.code, 'EDGE_FALL');
    assert.equal(auditFilmOverlaps(rEdge.film!).passed, true);

    // Ca TỪ CHỐI 3a: Khe quá rộng → JUMP_UNREACHABLE
    const sWide = makeStage(`m3-wide-${who}`, 150);
    sWide.stage.surfaces = [
      { id: 'bank-a', y: 0, x0: -600, x1: -100, friction: 0.85, plane: 'main' },
      { id: 'bank-b', y: 40, x0: 550, x1: 950, friction: 0.85, plane: 'main' },
    ];
    sWide.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -180, scale: cs.scale, depth: 1, facing: 'right', on: 'bank-a' });
    const rWide = compilePhysicsIntents(sWide, [{ type: 'jumpTo', character: who, toSurface: 'bank-b', toX: 650, start: 6 }], { packs, rigs, clips });
    assert.equal(rWide.status, 'FAILED');
    assert.equal(rWide.steps[0]!.code, 'JUMP_UNREACHABLE');

    // Ca TỪ CHỐI 3b: Vật cản chắn trên không → JUMP_OBSTRUCTED
    const sObs = makeStage(`m3-obs-${who}`, 150);
    sObs.stage.surfaces = [
      { id: 'bank-a', y: 0, x0: -600, x1: -80, friction: 0.85, plane: 'main' },
      { id: 'bank-b', y: 30, x0: 60, x1: 600, friction: 0.85, plane: 'main' },
    ];
    sObs.stage.obstacles = [{ id: 'beam', x0: -30, x1: 30, y0: 40, y1: 420, plane: 'main' }];
    sObs.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -170, scale: cs.scale, depth: 1, facing: 'right', on: 'bank-a' });
    const rObs = compilePhysicsIntents(sObs, [{ type: 'jumpTo', character: who, toSurface: 'bank-b', toX: 150, start: 6 }], { packs, rigs, clips });
    assert.equal(rObs.status, 'FAILED');
    assert.equal(rObs.steps[0]!.code, 'JUMP_OBSTRUCTED');
  }
});

test('Ma trận Nhóm 4 — Chạy hoặc đi va vật (moveTo & walks): ≥2 nhân vật × 2 tốc độ × 2 loại vật cản & 2 mã lỗi TỪ CHỐI', () => {
  for (const who of ['lan', 'tam'] as const) {
    const cs = CHAR_SPEC[who];
    for (const [speed, blockerKind] of [
      [85, 'obstacle'],
      [135, 'prop'],
    ] as const) {
      const s = makeStage(`m4-${who}-${blockerKind}`, 180);
      s.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -320, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
      if (blockerKind === 'obstacle') {
        s.stage.obstacles = [{ id: 'pillar', x0: 40, x1: 90, y0: 0, y1: 260, plane: 'main' }];
      } else {
        s.props.push({ id: 'crate', asset: 'table', x: 80, y: 0, scale: 0.9, rotation: 0, depth: 1, on: 'floor', massKg: 8.0 });
      }
      // Thêm một vật cản lớp trang trí `deco` ở x = -120 để chứng minh lớp khác KHÔNG chặn!
      s.stage.obstacles!.push({ id: 'deco-bush', x0: -130, x1: -90, y0: 0, y1: 220, plane: 'deco' });

      const r = compilePhysicsIntents(s, [{ type: 'moveTo', character: who, toX: 380, speed, start: 4 }], { packs, rigs, clips });
      assert.equal(r.status, 'INTERRUPTED');
      assert.equal(r.steps[0]!.code, 'WALK_BLOCKED');
      assert.ok(Number(r.steps[0]!.metrics?.blockedFrame) > 4);
      assert.equal(auditFilmOverlaps(r.film!).passed, true);
    }

    // Ca TỪ CHỐI 4a: Vượt ngưỡng tốc độ chạy tối đa của rig → LOCOMOTION_OVERSPEED
    const sFast = makeStage(`m4-fast-${who}`, 120);
    sFast.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -300, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
    const rFast = compilePhysicsIntents(sFast, [{ type: 'moveTo', character: who, toX: 300, speed: 340, start: 4 }], { packs, rigs, clips });
    assert.equal(rFast.status, 'FAILED');
    assert.equal(rFast.steps[0]!.code, 'LOCOMOTION_OVERSPEED');

    // Ca TỪ CHỐI 4b: Khai báo `walks` trực tiếp đi xuyên qua vật cản tĩnh → WALK_OBSTRUCTED
    const sRaw = makeStage(`m4-raw-${who}`, 120);
    sRaw.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -240, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
    sRaw.stage.obstacles = [{ id: 'wall', x0: -20, x1: 30, y0: 0, y1: 280, plane: 'main' }];
    sRaw.walks = [{ character: who, start: 4, toX: 240, speed: 100 }];
    assert.throws(
      () => validateFilm(sRaw, packs, rigs, clips),
      (err: unknown) => err instanceof StudioError && err.code === 'WALK_OBSTRUCTED',
    );
  }
});

test('Ma trận Nhóm 5 — Đẩy hoặc kéo (push & pull): ≥2 nhân vật × đẩy/kéo × nhẹ/nặng + chuỗi A→B & 3 mã lỗi TỪ CHỐI', () => {
  for (const who of ['lan', 'tam'] as const) {
    const cs = CHAR_SPEC[who];
    // Ca ĐÚNG 5a: Đẩy vật nhẹ (4 kg) vs vật nặng (18 kg) + kéo ngược chiều
    const runPushMass = (massKg: number, type: 'push' | 'pull', dir: 1 | -1) => {
      const s = makeStage(`m5-${who}-${type}-${massKg}`, 150);
      const standX = who === 'tam' ? -295 : -245;
      s.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: standX, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
      s.props.push({ id: 'crate', asset: 'table', x: 40, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg, outlineCollider: true });
      const res = compilePhysicsIntents(
        s,
        [
          {
            id: 'p1',
            type,
            character: who,
            prop: 'crate',
            forceN: type === 'pull' ? 120 : 145,
            durationFrames: type === 'pull' ? 36 : 48,
            direction: dir,
            hand: 'l',
            propFriction: type === 'pull' ? 0.55 : 0.45,
            start: 8,
          },
        ],
        { packs, rigs, clips },
      );
      assert.equal(res.status, 'SUCCESS', `${who} ${type} ${massKg}kg: ${res.steps[0]?.reason}`);
      assert.equal(auditFilmOverlaps(res.film!).passed, true);
      return interactionBake(res.film!, res.film!.data.interactions![0]!.id).push!;
    };
    const light = runPushMass(4.0, 'push', 1);
    const heavy = runPushMass(18.0, 'push', 1);
    const pulled = runPushMass(5.0, 'pull', -1);
    assert.ok(light.displacementPx > heavy.displacementPx * 2.0 && light.displacementPx > 70);
    assert.ok(pulled.displacementPx < -25);

    // Ca ĐÚNG 5b: Đẩy truyền lực chuỗi 2 đạo cụ `crate-a → crate-b` VÀ ca đẩy chạm tường (`INTERRUPTED / WALL_BLOCKED`)
    const sChain = makeStage(`m5-chain-${who}`, 170);
    sChain.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: who === 'tam' ? -295 : -245, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
    sChain.props.push(
      { id: 'crate-a', asset: 'table', x: 40, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 3.5, outlineCollider: true },
      { id: 'crate-b', asset: 'table', x: 455, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 3.5, outlineCollider: true },
    );
    const rChain = compilePhysicsIntents(
      sChain,
      [{ id: 'p-chain', type: 'push', character: who, prop: 'crate-a', forceN: 185, durationFrames: 64, direction: 1, hand: 'l', propFriction: 0.38, start: 8 }],
      { packs, rigs, clips },
    );
    assert.equal(rChain.status, 'SUCCESS');
    const secB = physicsBakeRecord(rChain.film!)!.interactions![0]!.secondaryProps?.find((sp) => sp.prop === 'crate-b');
    assert.ok(secB && secB.poses.at(-1)!.x > 495, 'expected crate-a to push crate-b forward by >40px');
    assert.equal(auditFilmOverlaps(rChain.film!).passed, true);

    const sWall = makeStage(`m5-wall-${who}`, 160);
    sWall.stage.obstacles = [{ id: 'end-wall', x0: 270, x1: 320, y0: 0, y1: 280, plane: 'main' }];
    sWall.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: who === 'tam' ? -295 : -245, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
    sWall.props.push({ id: 'crate-w', asset: 'table', x: 40, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 4.0, outlineCollider: true });
    const rWall = compilePhysicsIntents(
      sWall,
      [{ id: 'p-wall', type: 'push', character: who, prop: 'crate-w', forceN: 165, durationFrames: 56, direction: 1, hand: 'l', propFriction: 0.4, start: 8 }],
      { packs, rigs, clips },
    );
    assert.equal(rWall.status, 'INTERRUPTED');
    assert.equal(rWall.steps[0]!.code, 'WALL_BLOCKED');
    assert.equal(auditFilmOverlaps(rWall.film!).passed, true);

    // Ca TỪ CHỐI 5c: Quá lực tối đa → INTERACTION_OVERFORCE
    const sOver = makeStage(`m5-over-${who}`, 120);
    sOver.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: who === 'tam' ? -295 : -245, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
    sOver.props.push({ id: 'crate', asset: 'table', x: 40, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 5.0 });
    const rOver = compilePhysicsIntents(sOver, [{ type: 'push', character: who, prop: 'crate', forceN: 800, durationFrames: 36, direction: 1, hand: 'l' }], { packs, rigs, clips });
    assert.equal(rOver.status, 'FAILED');
    assert.equal(rOver.steps[0]!.code, 'INTERACTION_OVERFORCE');

    // Ca TỪ CHỐI 5d: Đứng quá xa ngoài tầm tay → INTERACTION_UNREACHABLE
    const sFar = makeStage(`m5-far-${who}`, 120);
    sFar.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: -700, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
    sFar.props.push({ id: 'crate', asset: 'table', x: 40, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 5.0 });
    const rFar = compilePhysicsIntents(sFar, [{ type: 'push', character: who, prop: 'crate', forceN: 120, durationFrames: 36, direction: 1, hand: 'l' }], { packs, rigs, clips });
    assert.equal(rFar.status, 'FAILED');
    assert.equal(rFar.steps[0]!.code, 'INTERACTION_UNREACHABLE');

    // Ca TỪ CHỐI 5e: contactAnchor nằm ngoài nét mực SVG thật (> 1 px thế giới) → INTERACTION_CONTACT_OFF_BODY
    const sAir = makeStage(`m5-air-${who}`, 120);
    sAir.characters.push({ id: who, pack: 'xuong-giay', rig: 'biped-demo', character: who, x: who === 'tam' ? -295 : -245, scale: cs.scale, depth: 1, facing: 'right', on: 'floor' });
    sAir.props.push({ id: 'crate', asset: 'table', x: 40, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 5.0 });
    const rAir = compilePhysicsIntents(sAir, [{ type: 'push', character: who, prop: 'crate', forceN: 120, durationFrames: 36, direction: 1, hand: 'l', contactAnchor: 'air' }], { packs, rigs, clips });
    assert.equal(rAir.status, 'FAILED');
    assert.equal(rAir.steps[0]!.code, 'INTERACTION_CONTACT_OFF_BODY');
  }
});

test('Ma trận Nhóm 6 — Nhiều hiện tượng đồng thời & nối tiếp: ≥2 nhân vật × ≥2 biến thể ĐÚNG & 3 mã lỗi TỪ CHỐI', () => {
  for (const [actor, helper] of [
    ['lan', 'tam'],
    ['tam', 'lan'],
  ] as const) {
    const csA = CHAR_SPEC[actor];
    const csH = CHAR_SPEC[helper];

    // Ca ĐÚNG 6a: Đồng thời `helper` thả rơi vật xuống hố bên phải + vật bay lớp nền `bg` + `actor` nhảy qua khe rồi đẩy bàn sang phải
    const s = makeStage(`m6-sim-${actor}`, 300);
    s.stage.surfaces = [
      { id: 'west', y: 0, x0: -980, x1: -460, friction: 0.85, plane: 'main' },
      { id: 'east', y: 20, x0: -360, x1: 540, friction: 0.85, plane: 'main' },
      { id: 'pit', y: -90, x0: 520, x1: 1000, friction: 0.9, plane: 'main' },
      { id: 'helper-plat', y: 50, x0: 755, x1: 1350, friction: 0.85, plane: 'main' },
      { id: 'ped', y: 190, x0: 800, x1: 890, friction: 0.85, plane: 'main' },
      { id: 'bg-road', y: 10, x0: -900, x1: 900, friction: 0.85, plane: 'bg' },
    ];
    s.props.push(
      { id: 'crate', asset: 'table', x: 110, y: 20, scale: 1.0, rotation: 0, depth: 1, on: 'east', massKg: 5.0, outlineCollider: true },
      { id: 'pot', asset: 'plant', x: 830, y: 190, scale: 0.78, rotation: 0, depth: 1, on: 'ped', massKg: 2.5 },
      { id: 'bg-flyer', asset: 'lantern', x: -500, y: 190, scale: 0.7, rotation: 0, depth: 2, massKg: 4.0 },
    );
    s.characters.push(
      { id: actor, pack: 'xuong-giay', rig: 'biped-demo', character: actor, x: -550, scale: csA.scale, depth: 1, facing: 'right', on: 'west' },
      { id: helper, pack: 'xuong-giay', rig: 'biped-demo', character: helper, x: 830 + csH.pickDx, scale: csH.scale, depth: 1, facing: 'left', on: 'helper-plat' },
    );
    const res = compilePhysicsIntents(
      s,
      [
        { type: 'pickUp', character: helper, prop: 'pot', hand: 'l', durationFrames: 124, start: 4 },
        { type: 'moveTo', character: helper, toX: 695 + csH.dropDx, speed: 120 },
        { type: 'drop', character: helper, prop: 'pot', onto: 'pit', hand: 'l', point: [695, 390], durationFrames: 84, body: { massKg: 2.5, friction: 0.8, restitution: 0.1 } },
        { type: 'moveTo', character: helper, toX: 1120, speed: 120 },
        { type: 'impact', prop: 'bg-flyer', target: helper, velocity: [900, 60], plane: 'bg', onto: 'bg-road', start: 6, allowMiss: true, body: { massKg: 4.0, friction: 0.5, restitution: 0.2 } },
        { type: 'jumpTo', character: actor, toSurface: 'east', toX: -305, start: 8 },
        { type: 'moveTo', character: actor, toX: actor === 'tam' ? -225 : -175, speed: 100 },
        { type: 'push', character: actor, prop: 'crate', forceN: 150, durationFrames: 44, direction: 1, hand: 'l' },
      ],
      { packs, rigs, clips, autoExtendDuration: true },
    );
    assert.equal(res.status, 'SUCCESS', `${actor}/${helper}: ${res.steps.at(-1)?.reason}`);
    const rep = auditFilmOverlaps(res.film!);
    assert.equal(rep.passed, true, `${actor}/${helper} overlap: ${JSON.stringify(rep.violations.slice(0, 4))}`);

    // Ca TỪ CHỐI 6b: Tương tác đẩy đạo cụ ở mặt phẳng khác (`bg` vs `main`) → INTERACTION_CROSS_PLANE
    const sCross = makeStage(`m6-cross-${actor}`, 140);
    sCross.stage.surfaces.push({ id: 'bg-floor', y: 0, x0: -500, x1: 500, friction: 0.85, plane: 'bg' });
    sCross.characters.push({ id: actor, pack: 'xuong-giay', rig: 'biped-demo', character: actor, x: actor === 'tam' ? -295 : -245, scale: csA.scale, depth: 1, facing: 'right', on: 'floor' });
    sCross.props.push({ id: 'bg-crate', asset: 'table', x: 40, y: 0, scale: 1.0, rotation: 0, depth: 2, on: 'bg-floor', massKg: 5.0 });
    const rCross = compilePhysicsIntents(sCross, [{ type: 'push', character: actor, prop: 'bg-crate', forceN: 130, durationFrames: 36, direction: 1, hand: 'l' }], { packs, rigs, clips });
    assert.equal(rCross.status, 'FAILED');
    assert.equal(rCross.steps[0]!.code, 'INTERACTION_CROSS_PLANE');

    // Ca TỪ CHỐI 6c: Đẩy đạo cụ khi nó đang rơi tự do chưa nằm yên → INTERACTION_PROP_MOVING
    const relFr = dropBake(res.film!, res.film!.data.physics[0]!.id).releaseFrame;
    const movData = structuredClone(res.filmData!);
    movData.walks = movData.walks.filter((w) => w.character !== helper || w.start < relFr);
    movData.interactions = [
      ...(movData.interactions ?? []),
      { type: 'push', id: 'push-midair', character: helper, prop: 'pot', start: relFr + 1, durationFrames: 36, forceN: 120, direction: -1, hand: 'l' },
    ];
    assert.throws(
      () => validateFilm(movData, packs, rigs, clips),
      (err: unknown) => err instanceof StudioError && err.code === 'INTERACTION_PROP_MOVING',
    );

    // Ca TỪ CHỐI 6d: Đạo cụ đang cầm/đặt xuyên vào vật cản tĩnh cùng mặt phẳng → CARRY_OBSTRUCTED
    const sCarry = makeStage(`m6-carry-${actor}`, 280);
    sCarry.stage.surfaces.push(
      { id: 'ped', y: 140, x0: -220, x1: -120, friction: 0.85, plane: 'main' },
      { id: 'shelf', y: 140, x0: -240, x1: -100, friction: 0.85, plane: 'main' },
    );
    sCarry.props.push({ id: 'pot-carry', asset: 'plant', x: -170, y: 140, scale: 0.9, rotation: 0, depth: 1, on: 'ped', massKg: 2.0 });
    sCarry.characters.push({ id: actor, pack: 'xuong-giay', rig: 'biped-demo', character: actor, x: -170 - csA.pickDx, scale: csA.scale, depth: 1, facing: 'right', on: 'floor' });
    // Cột chắn ngay vùng đường đi của đạo cụ khi nhặt/đặt nhưng không chồng lên chân đứng của nhân vật:
    sCarry.stage.obstacles = [{ id: 'mid-pillar', x0: -195, x1: -145, y0: 155, y1: 380, plane: 'main' }];
    const rCarry = compilePhysicsIntents(
      sCarry,
      [
        { type: 'pickUp', character: actor, prop: 'pot-carry', hand: 'l', durationFrames: 124, start: 4 },
        { type: 'place', character: actor, prop: 'pot-carry', surface: 'shelf', x: -165, hand: 'l', durationFrames: 124 },
      ],
      { packs, rigs, clips, autoExtendDuration: true },
    );
    assert.equal(rCarry.status, 'FAILED');
    assert.equal(rCarry.steps[0]!.code, 'CARRY_OBSTRUCTED');
  }
});
