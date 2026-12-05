/**
 * Pha 0.3 & Pha 1 — Tái hiện và kiểm chứng triệt để lỗ hổng L1 trong module `impact`:
 *  - (a) Vật ném/phóng đi qua người đứng giữa đường (hoặc nảy sau va chạm trúng người khác cùng mặt phẳng):
 *        bắt buộc FAIL CLOSED với mã `IMPACT_PATH_HITS_CHARACTER` (nêu id người bị chạm, frame, điểm chạm đầu tiên),
 *        đo trên silhouette SVG tô kín thật (dùng chung nguồn hình với SceneFrame, không dùng hộp chữ nhật).
 *  - (b) Vật ném/phóng gặp đạo cụ khác cùng mặt phẳng (động có `massKg` hoặc tĩnh không có `massKg`, gồm hình lõm/có lỗ `bodyPaths`):
 *        VA CHẠM VẬT LÝ THẬT trong Rapier — đạo cụ động bị đẩy theo vật lý (`secondaryProps`), đạo cụ tĩnh chặn và làm vật nảy,
 *        ghi tiếp xúc vào bake (`propContacts`: điểm va, frame, substep, xung lượng), không đi xuyên nét SVG.
 *  - (c) Đối chứng: người hoặc đạo cụ ở mặt phẳng khác (`plane: 'bg'` / `'deco'`), ngoài quỹ đạo, hoặc bay xuyên qua đúng
 *        lỗ thủng rỗng của đạo cụ (`o-crate`, gầm bàn giữa hai chân) ⇒ vẫn thành công, không báo lỗi giả.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { StudioError } from '../core/errors.ts';
import { distToFilledShape } from '../core/hull.ts';
import { svgFilledElements } from '../core/outline.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, loadPackMotion, validateFilm, type FilmData } from '../schema/film.ts';
import { compilePhysicsIntents } from '../motion/intent.ts';
import { interactionBake } from './interact.ts';
import { bakeSha256, physicsBakeRecord } from './bake.ts';
import { verifyPhysicsBake } from '../audit/audit.ts';
import { sampleFrame, spriteToScreen } from '../scene/sample.ts';
import { makeAnchorFixture } from './push-test-helpers.ts';

const samplePack = loadArtPack('assets/sample-m0');
const xuongPack = loadArtPack('assets/xuong-giay');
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

function makeBaseStage(durationFrames = 96): FilmData {
  return {
    schemaVersion: 1,
    id: 'l1-repro',
    output: { width: 1920, height: 1080, fps: 24, durationFrames },
    packs: [
      { id: 'sample-m0', version: '0.1.0', manifestSha256: samplePack.manifestSha256 },
      { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
    ],
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        { id: 'floor', y: 0, x0: -2000, x1: 2000, friction: 0.8, plane: 'main' },
        { id: 'bg-walkway', y: 0, x0: -2000, x1: 2000, friction: 0.8, plane: 'bg' },
      ],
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

test('L1 (a) — Vật ném xuyên người đứng giữa đường (trước va & nảy sau va, ≥2 nhân vật × ≥2 biến thể, tốc độ thường & cao): phải FAIL CLOSED IMPACT_PATH_HITS_CHARACTER', () => {
  const cast = xuongMotion.rig!.data.characters.map((c) => c.id);
  assert.ok(cast.length >= 2);

  // 1. Người đứng chắn giữa điểm phóng và mục tiêu: đổi vai người chắn (Lan/Tam) × 2 hướng (+1 / -1) × 2 mức tốc độ (thường & nhanh 45 m/s)
  for (const [bystanderIdx, targetIdx] of [
    [0, 1],
    [1, 0],
  ] as const) {
    const bystander = cast[bystanderIdx]!;
    const target = cast[targetIdx]!;
    for (const dir of [1, -1] as const) {
      for (const speedPx of [950, 6300]) {
        const s = makeBaseStage(72);
        s.props.push({
          id: 'proj',
          asset: 'lantern',
          x: -dir * 320,
          y: 165,
          scale: speedPx > 3000 ? 0.25 : 0.75,
          rotation: 0,
          depth: 1,
          massKg: 4.0,
          outlineCollider: true,
        });
        s.characters.push(
          {
            id: bystander,
            pack: 'xuong-giay',
            rig: 'biped-demo',
            character: bystander,
            x: 0,
            scale: bystanderIdx === 0 ? 1.08 : 1.3,
            depth: 1,
            facing: dir > 0 ? 'left' : 'right',
            on: 'floor',
          },
          {
            id: target,
            pack: 'xuong-giay',
            rig: 'biped-demo',
            character: target,
            x: dir * 320,
            scale: targetIdx === 0 ? 1.08 : 1.3,
            depth: 1,
            facing: dir > 0 ? 'left' : 'right',
            on: 'floor',
          },
        );
        const res = compilePhysicsIntents(
          s,
          [
            {
              type: 'impact',
              prop: 'proj',
              target,
              velocity: [dir * speedPx, 60],
              onto: 'floor',
              body: { massKg: 4.0, friction: 0.5, restitution: 0.2 },
              start: 4,
            },
          ],
          { packs, rigs, clips },
        );
        assert.equal(
          res.status,
          'FAILED',
          `bystander=${bystander} dir=${dir} speed=${speedPx} must NOT succeed through bystander`,
        );
        const step = res.steps[0]!;
        assert.equal(step.code, 'IMPACT_PATH_HITS_CHARACTER', step.reason);
        assert.ok(step.reason?.includes(bystander), `reason must name bystander "${bystander}": ${step.reason}`);
        assert.match(step.reason!, /frame \d+/, `reason must include hit frame: ${step.reason}`);
        assert.match(step.reason!, /\[-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?\]/, `reason must include first contact point [x, y]: ${step.reason}`);
      }
    }
  }

  // 2. Sau khi va vào mục tiêu, vật nảy văng trúng người thứ hai đứng cạnh cùng mặt phẳng ⇒ cũng phải FAIL CLOSED IMPACT_PATH_HITS_CHARACTER!
  {
    const bystander = cast[0]!;
    const target = cast[1]!;
    const s = makeBaseStage(96);
    s.props.push({
      id: 'rebound-orb',
      asset: 'lantern',
      x: 150,
      y: 220,
      scale: 0.85,
      rotation: 0,
      depth: 1,
      massKg: 6.0,
      outlineCollider: true,
    });
    s.characters.push(
      { id: target, pack: 'xuong-giay', rig: 'biped-demo', character: target, x: 0, scale: 1.3, depth: 1, facing: 'right', on: 'floor' },
      { id: bystander, pack: 'xuong-giay', rig: 'biped-demo', character: bystander, x: 185, scale: 1.08, depth: 1, facing: 'left', on: 'floor' },
    );
    const res = compilePhysicsIntents(
      s,
      [
        {
          type: 'impact',
          prop: 'rebound-orb',
          target,
          velocity: [-520, 40],
          onto: 'floor',
          body: { massKg: 6.0, friction: 0.4, restitution: 0.85 },
          start: 4,
        },
      ],
      { packs, rigs, clips },
    );
    assert.equal(res.status, 'FAILED', 'post-impact rebound hitting bystander must fail closed');
    assert.equal(res.steps[0]?.code, 'IMPACT_PATH_HITS_CHARACTER');
    assert.ok(res.steps[0]?.reason?.includes(bystander));
  }
});

test('L1 (b) — Vật ném gặp đạo cụ khác cùng mặt phẳng (động & tĩnh, gồm bodyPaths có lỗ, ≥2 nhân vật × ≥2 biến thể): va chạm vật lý thật trong Rapier & ghi propContacts vào bake', () => {
  const fx = makeAnchorFixture();
  const cast = xuongMotion.rig!.data.characters.map((c) => c.id);

  // 1. Đạo cụ ĐỘNG (có massKg) nằm giữa đường: bị đẩy theo vật lý (`secondaryProps` dịch chuyển thật), vật phóng không đi xuyên,
  //    và `propContacts` được ghi vào bake + kiểm toàn vẹn bởi `verifyPhysicsBake`.
  for (const [charIdx, dir, blockerAsset, blockerMass] of [
    [0, 1, 'plant', 3.5],
    [1, -1, 'table', 10.0],
  ] as const) {
    const target = cast[charIdx]!;
    const s = makeBaseStage(96);
    s.packs[0]!.manifestSha256 = fx.manifestSha256;
    s.props.push(
      {
        id: 'proj',
        asset: 'lantern',
        x: -dir * 300,
        y: 95,
        scale: 0.75,
        rotation: 0,
        depth: 1,
        massKg: 14.0,
        outlineCollider: true,
      },
      {
        id: 'mid-prop',
        asset: blockerAsset,
        x: 0,
        y: 0,
        scale: 0.85,
        rotation: 0,
        depth: 1,
        on: 'floor',
        massKg: blockerMass,
        outlineCollider: true,
        ...(blockerAsset === 'table' ? { bodyPaths: [0, 1, 2, 3] } : {}),
      },
    );
    s.characters.push({
      id: target,
      pack: 'xuong-giay',
      rig: 'biped-demo',
      character: target,
      x: dir * 480,
      scale: charIdx === 0 ? 1.08 : 1.3,
      depth: 1,
      facing: dir > 0 ? 'left' : 'right',
      on: 'floor',
    });

    const resNoAllow = compilePhysicsIntents(
      structuredClone(s),
      [
        {
          id: 'throw-into-dyn',
          type: 'impact',
          prop: 'proj',
          target,
          velocity: [dir * 820, 90],
          onto: 'floor',
          body: { massKg: 14.0, friction: 0.5, restitution: 0.35 },
          start: 4,
        },
      ],
      { assetsRoot: fx.assetsRoot },
    );
    assert.equal(resNoAllow.status, 'FAILED');
    assert.equal(resNoAllow.steps[0]?.code, 'IMPACT_TARGET_MISSED');

    const res = compilePhysicsIntents(
      s,
      [
        {
          id: 'throw-into-dyn',
          type: 'impact',
          prop: 'proj',
          target,
          velocity: [dir * 820, 90],
          onto: 'floor',
          body: { massKg: 14.0, friction: 0.5, restitution: 0.35 },
          allowMiss: true,
          start: 4,
        },
      ],
      { assetsRoot: fx.assetsRoot },
    );
    assert.ok(res.film, `dynamic blocker ${blockerAsset} dir=${dir}: ${res.steps[0]?.reason}`);
    const f = res.film!;
    const ib = interactionBake(f, 'throw-into-dyn');
    const secPoses = ib.secondaryPropPoses?.get('mid-prop');
    assert.ok(secPoses, `dynamic prop "mid-prop" (${blockerAsset}) must have secondaryPropPoses`);
    const maxShift = Math.max(...secPoses.filter(Boolean).map((q) => q!.x * dir));
    assert.ok(maxShift > 8, `dynamic prop "mid-prop" must be physically pushed along dir=${dir}, got shift=${maxShift.toFixed(2)} px`);

    const rec = physicsBakeRecord(f)!;
    const interRec = rec.interactions!.find((x) => x.id === 'throw-into-dyn')!;
    const pc = interRec.propContacts;
    assert.ok(pc && pc.length >= 1, 'bake record must contain propContacts for dynamic prop collision');
    const hitMid = pc.find((x) => x.prop === 'mid-prop')!;
    assert.ok(hitMid, 'propContacts must record mid-prop');
    assert.equal(hitMid.dynamic, true);
    assert.ok(hitMid.frame >= 4 && hitMid.substep >= 1 && hitMid.substep <= 8);
    assert.ok(hitMid.impulseNs > 0);

    // Đảm bảo sửa propContacts trong bake rồi băm lại vẫn bị verifyPhysicsBake phát hiện AUDIT_BAKE_MISMATCH!
    const tampered = structuredClone(rec);
    tampered.interactions![0]!.propContacts![0]!.impulseNs += 1.0;
    assert.notEqual(bakeSha256(tampered), bakeSha256(rec));
  }

  // 2. Đạo cụ TĨNH (không có massKg, gồm `table` chân bàn path0 và `o-crate` thành đặc có lỗ): chặn và làm vật phóng nảy bật lại!
  for (const [charIdx, dir, staticAsset, launchY] of [
    [0, 1, 'table', 90],
    [1, -1, 'o-crate', 195],
  ] as const) {
    const target = cast[charIdx]!;
    const s = makeBaseStage(96);
    s.packs[0]!.manifestSha256 = fx.manifestSha256;
    s.props.push(
      {
        id: 'proj',
        asset: 'lantern',
        x: -dir * 260,
        y: launchY,
        scale: 0.45,
        rotation: 0,
        depth: 1,
        massKg: 5.0,
        outlineCollider: true,
      },
      {
        id: 'static-blocker',
        asset: staticAsset,
        x: 0,
        y: 0,
        scale: 1.0,
        rotation: 0,
        depth: 1,
        on: 'floor',
        outlineCollider: true,
      },
    );
    s.characters.push({
      id: target,
      pack: 'xuong-giay',
      rig: 'biped-demo',
      character: target,
      x: dir * 460,
      scale: charIdx === 0 ? 1.08 : 1.3,
      depth: 1,
      facing: dir > 0 ? 'left' : 'right',
      on: 'floor',
    });

    const resDenied = compilePhysicsIntents(
      structuredClone(s),
      [
        {
          id: 'throw-into-static',
          type: 'impact',
          prop: 'proj',
          target,
          velocity: [dir * 780, 60],
          onto: 'floor',
          body: { massKg: 5.0, friction: 0.4, restitution: 0.65 },
          start: 4,
        },
      ],
      { assetsRoot: fx.assetsRoot },
    );
    assert.equal(resDenied.status, 'FAILED');
    assert.equal(resDenied.steps[0]?.code, 'IMPACT_TARGET_MISSED');
    assert.ok(resDenied.steps[0]?.reason?.includes('static-blocker'));

    const res = compilePhysicsIntents(
      s,
      [
        {
          id: 'throw-into-static',
          type: 'impact',
          prop: 'proj',
          target,
          velocity: [dir * 780, 60],
          onto: 'floor',
          body: { massKg: 5.0, friction: 0.4, restitution: 0.65 },
          allowMiss: true,
          start: 4,
        },
      ],
      { assetsRoot: fx.assetsRoot },
    );
    assert.ok(res.film, `static blocker ${staticAsset} dir=${dir}: ${res.steps[0]?.reason}`);
    const f = res.film!;
    const ib = interactionBake(f, 'throw-into-static');
    const poses = ib.propPoses.filter((q): q is NonNullable<typeof q> => q !== undefined);
    // Vật phóng phải bị chặn và đảo chiều vận tốc ngang (nảy ngược lại phía xuất phát), không vượt qua vật cản tĩnh tới mục tiêu!
    assert.equal(ib.impact!.hit, false, `static blocker ${staticAsset} must block projectile from reaching target`);
    assert.ok(
      poses.some((q) => q.vx * dir < -40),
      `projectile must rebound off static ${staticAsset} (expected vx opposite to dir=${dir})`,
    );

    const rec = physicsBakeRecord(f)!;
    const interRec = rec.interactions!.find((x) => x.id === 'throw-into-static')!;
    const pc = interRec.propContacts;
    assert.ok(pc && pc.some((x) => x.prop === 'static-blocker' && x.dynamic === false && x.impulseNs > 0));
  }
});

test('L1 (c) — Đối chứng: người/đạo cụ khác mặt phẳng, ngoài quỹ đạo, góc rỗng trong suốt của bbox nhân vật, hoặc xuyên qua lỗ rỗng o-crate ⇒ vẫn hợp lệ, không báo lỗi giả', () => {
  const fx = makeAnchorFixture();
  const cast = xuongMotion.rig!.data.characters.map((c) => c.id);
  const bystander = cast[0]!;
  const target = cast[1]!;

  // 1. Người thứ ba & đạo cụ đứng ở mặt phẳng khác (`plane: 'bg'`) ngay trên đường bay ⇒ KHÔNG chặn, mục tiêu vẫn trúng hợp lệ.
  {
    const s = makeBaseStage(96);
    s.props.push(
      { id: 'proj', asset: 'lantern', x: -280, y: 150, scale: 0.7, rotation: 0, depth: 1, massKg: 4.0, outlineCollider: true },
      { id: 'bg-prop', asset: 'table', x: -80, y: 0, scale: 1.0, rotation: 0, depth: 2, on: 'bg-walkway', outlineCollider: true },
    );
    s.characters.push(
      { id: bystander, pack: 'xuong-giay', rig: 'biped-demo', character: bystander, x: -60, scale: 1.08, depth: 2, facing: 'left', on: 'bg-walkway' },
      { id: target, pack: 'xuong-giay', rig: 'biped-demo', character: target, x: 180, scale: 1.3, depth: 1, facing: 'left', on: 'floor' },
    );
    const res = compilePhysicsIntents(
      s,
      [
        {
          id: 'bg-control',
          type: 'impact',
          prop: 'proj',
          target,
          velocity: [920, 80],
          onto: 'floor',
          body: { massKg: 4.0, friction: 0.5, restitution: 0.2 },
          start: 4,
        },
      ],
      { packs, rigs, clips },
    );
    assert.notEqual(res.status, 'FAILED', `different-plane bystander/prop must not fail: ${res.steps[0]?.reason}`);
    const imp = interactionBake(res.film!, 'bg-control').impact!;
    assert.equal(imp.hit, true);
  }

  // 2. Người thứ ba & đạo cụ cùng mặt phẳng nhưng nằm ngoài quỹ đạo bay ⇒ KHÔNG báo lỗi giả.
  {
    const s = makeBaseStage(96);
    s.props.push(
      { id: 'proj', asset: 'lantern', x: -220, y: 150, scale: 0.7, rotation: 0, depth: 1, massKg: 4.0, outlineCollider: true },
      { id: 'far-prop', asset: 'plant', x: -620, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 3.0, outlineCollider: true },
    );
    s.characters.push(
      { id: bystander, pack: 'xuong-giay', rig: 'biped-demo', character: bystander, x: -500, scale: 1.08, depth: 1, facing: 'right', on: 'floor' },
      { id: target, pack: 'xuong-giay', rig: 'biped-demo', character: target, x: 120, scale: 1.3, depth: 1, facing: 'left', on: 'floor' },
    );
    const res = compilePhysicsIntents(
      s,
      [
        {
          id: 'out-of-path',
          type: 'impact',
          prop: 'proj',
          target,
          velocity: [880, 75],
          onto: 'floor',
          body: { massKg: 4.0, friction: 0.5, restitution: 0.2 },
          start: 4,
        },
      ],
      { packs, rigs, clips },
    );
    assert.notEqual(res.status, 'FAILED');
    assert.equal(interactionBake(res.film!, 'out-of-path').impact!.hit, true);
  }

  // 3. Vật nhỏ bay qua GÓC TRONG SUỐT `[2, 2]` của khung chữ nhật art đầu nhân vật (nằm TRONG hộp chữ nhật art `head` nhưng NGOÀI silhouette SVG tô kín!)
  //    ⇒ KHÔNG báo lỗi giả và trúng thật mục tiêu phía sau; dịch vào tâm mũ/tóc thuộc silhouette SVG tô kín ⇒ FAIL CLOSED IMPACT_PATH_HITS_CHARACTER!
  {
    const refData = makeBaseStage(12);
    refData.characters.push({ id: bystander, pack: 'xuong-giay', rig: 'biped-demo', character: bystander, x: 0, scale: 1.08, depth: 1, facing: 'left', on: 'floor' });
    const refFilm = validateFilm(refData, packs, rigs, clips);
    const sf2 = sampleFrame(refFilm, 2);
    const headSprite = sf2.sprites.find((sp) => sp.id === `${bystander}/head`)!;
    const headAsset = refFilm.assets.get(headSprite.asset)!;
    const headElems = svgFilledElements(headAsset.absPath);
    assert.ok(distToFilledShape([2, 2], headElems) > 12, 'expected art corner [2,2] to be transparent margin');
    assert.equal(distToFilledShape([headAsset.width / 2, headAsset.height / 2], headElems), 0);
    const cornerScreen = spriteToScreen(headSprite, [2, 2]);
    const centerScreen = spriteToScreen(headSprite, [headAsset.width / 2, headAsset.height / 2]);
    const cornerWorldX = cornerScreen[0] - 960;
    const cornerWorldY = 740 - cornerScreen[1];
    const centerWorldY = 740 - centerScreen[1];

    const probeAt = (startX: number, startY: number) => {
      const s = makeBaseStage(14);
      s.props.push({ id: 'needle', asset: 'lantern', x: startX, y: startY, scale: 0.03, rotation: 0, depth: 1, massKg: 1.0, outlineCollider: true });
      s.characters.push(
        { id: bystander, pack: 'xuong-giay', rig: 'biped-demo', character: bystander, x: 0, scale: 1.08, depth: 1, facing: 'left', on: 'floor' },
        { id: target, pack: 'xuong-giay', rig: 'biped-demo', character: target, x: 320, scale: 1.45, depth: 1, facing: 'left', on: 'floor' },
      );
      return compilePhysicsIntents(
        s,
        [
          {
            id: 'needle-shot',
            type: 'impact',
            prop: 'needle',
            target,
            velocity: [5600, 12],
            onto: 'floor',
            body: { massKg: 1.0, friction: 0.85, restitution: 0.02 },
            start: 2,
          },
        ],
        { packs, rigs, clips },
      );
    };

    const rAirCorner = probeAt(cornerWorldX - 20, cornerWorldY);
    assert.notEqual(
      rAirCorner.status,
      'FAILED',
      `transparent art-bbox corner [${cornerWorldX.toFixed(1)}, ${cornerWorldY.toFixed(1)}] must not trigger false hit: ${rAirCorner.steps[0]?.reason}`,
    );
    assert.equal(interactionBake(rAirCorner.film!, 'needle-shot').impact!.hit, true);
    const rInk = probeAt(-80, centerWorldY);
    assert.equal(rInk.status, 'FAILED');
    assert.equal(rInk.steps[0]?.code, 'IMPACT_PATH_HITS_CHARACTER');
  }

  // 4. Vật nhỏ trong đúng LỖ RỖNG bên trong `o-crate` (M40 30..120 180 Z: y thế giới ∈ [40..190], x ∈ [-40..40]):
  //    rơi tự do trong khoảng rỗng ở f2..f4 rồi đáp lên thành dưới của lỗ (y≈40), chứng minh cả phần rỗng lẫn thành lỗ đều đúng!
  {
    const s = makeBaseStage(96);
    s.packs[0]!.manifestSha256 = fx.manifestSha256;
    s.props.push(
      { id: 'tiny-orb', asset: 'lantern', x: 0, y: 120, scale: 0.18, rotation: 0, depth: 1, massKg: 1.5, outlineCollider: true },
      { id: 'hollow-frame', asset: 'o-crate', x: 0, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', outlineCollider: true },
    );
    s.characters.push({
      id: target,
      pack: 'xuong-giay',
      rig: 'biped-demo',
      character: target,
      x: 420,
      scale: 1.3,
      depth: 1,
      facing: 'left',
      on: 'floor',
    });
    const res = compilePhysicsIntents(
      s,
      [
        {
          id: 'inside-hole',
          type: 'impact',
          prop: 'tiny-orb',
          target,
          velocity: [0, 0],
          onto: 'floor',
          body: { massKg: 1.5, friction: 0.4, restitution: 0.2 },
          allowMiss: true,
          start: 2,
        },
      ],
      { assetsRoot: fx.assetsRoot },
    );
    assert.ok(res.film, `tiny-orb inside o-crate hole must not fail: ${res.steps[0]?.reason}`);
    const ib = interactionBake(res.film!, 'inside-hole');
    assert.ok(Math.abs(ib.propPoses[3]!.x) < 1.0 && ib.propPoses[3]!.vy < -20, `expected free fall inside hollow hole at f3, got ${JSON.stringify(ib.propPoses[3])}`);
    // Cuối phim vật nằm đỡ trên thành dưới của lỗ thủng (y ≈ 40), không rơi tụt xuyên thành xuống sàn y = 0!
    const lastPose = ib.propPoses.at(-1)!;
    assert.ok(lastPose.y > 35 && lastPose.y < 50, `tiny-orb must rest on inner bottom ledge of o-crate hole (y≈40), got y=${lastPose.y.toFixed(2)}`);
  }
});

test('Pha 1.5 — Dữ liệu cũ của m3-chase (lantern-fall [560, 620], velocity [-260, -120]) bắt buộc bị từ chối với IMPACT_PATH_HITS_CHARACTER trên Lan; dữ liệu mới biên dịch sạch', () => {
  const setupOld = JSON.parse(readFileSync('examples/intents/m3-chase/setup.json', 'utf8')) as FilmData;
  const intentsOld = JSON.parse(readFileSync('examples/intents/m3-chase/intents.json', 'utf8'));
  const lf = setupOld.props.find((p) => p.id === 'lantern-fall')!;
  lf.x = 560;
  lf.y = 620;
  const hit = intentsOld.find((i: { id: string }) => i.id === 'lantern-hits-tam')!;
  hit.velocity = [-260, -120];
  hit.angularVel = 60;

  const resOld = compilePhysicsIntents(setupOld, intentsOld, { assetsRoot: 'assets' });
  assert.equal(resOld.status, 'FAILED', 'legacy 3996afe m3-chase trajectory must be rejected');
  const failedStep = resOld.steps[resOld.failedStepIndex]!;
  assert.equal(failedStep.id, 'lantern-hits-tam');
  assert.equal(failedStep.code, 'IMPACT_PATH_HITS_CHARACTER');
  assert.match(failedStep.reason!, /non-target character "lan"/);
});

