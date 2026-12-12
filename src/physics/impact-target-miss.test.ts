/**
 * F1 — Ném trượt mục tiêu (`hit === false`) phải fail-closed với `IMPACT_TARGET_MISSED` trừ khi khai báo `allowMiss: true`:
 *  1. Khi `impact` khai báo `target` mà mô phỏng kết thúc với `hit === false` và không có `allowMiss: true`:
 *     trả `FAILED` (`IMPACT_TARGET_MISSED`) kèm: `id` intent, `target`, vật chặn đầu tiên (`id` đạo cụ / mặt đỡ / vật cản / `"none"`),
 *     `frame` + điểm chặn `[x, y]`, và khoảng cách gần nhất tới `target` (`px`); giữ nguyên SHA tiền tố của các bước trước.
 *  2. Khi khai báo `allowMiss: true`: trả `SUCCESS`, `physicsBakeRecord` ghi rõ thông tin trượt (`miss`), và `auditFilmOverlaps` sạch.
 *     Giá trị `allowMiss` sai kiểu bị schema/validator từ chối (`FILM_SCHEMA`).
 *  3. Kiểm trên ≥2 nhân vật (`tam`, `lan`) × 2 hướng ném (`+1`, `-1`) × 2 loại vật chắn (đạo cụ tĩnh, đạo cụ động) + đối chứng không chắn.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioError } from '../core/errors.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadPackMotion, validateFilm, type FilmData } from '../schema/film.ts';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';
import { interactionBake } from './interact.ts';
import { BAKE_FILE, BAKE_FORMAT_VERSION, bakeSha256, physicsBakeRecord } from './bake.ts';
import { sampleAll, sceneFramesSha256 } from '../render/render.ts';
import { verifyPhysicsBake } from '../audit/audit.ts';
import { auditFilmOverlaps } from '../audit/overlap-oracle.ts';

function makeFixturePack() {
  const sPack = loadArtPack('assets/sample-m0');
  const xPack = loadArtPack('assets/xuong-giay');
  const xMot = loadPackMotion(xPack);
  return {
    packs: new Map([
      ['sample-m0', sPack],
      ['xuong-giay', xPack],
    ]),
    rigs: new Map([['xuong-giay', xMot.rig!]]),
    clips: new Map([
      ['sample-m0', new Map()],
      ['xuong-giay', xMot.clips],
    ]),
    sampleSha: sPack.manifestSha256,
    xuongSha: xPack.manifestSha256,
  };
}

function makeStage(sampleSha: string, xuongSha: string, durationFrames = 96): FilmData {
  return {
    schemaVersion: 1,
    id: 'f1-miss-stage',
    output: { width: 1920, height: 1080, fps: 24, durationFrames },
    packs: [
      { id: 'sample-m0', version: '0.1.0', manifestSha256: sampleSha },
      { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongSha },
    ],
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [{ id: 'floor', y: 0, x0: -1400, x1: 1400, friction: 0.85, plane: 'main' }],
      obstacles: [],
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

test('F1 — Tam & Lan × 2 hướng ném × 2 loại vật chắn (tĩnh & động): trượt mục tiêu báo IMPACT_TARGET_MISSED + giữ SHA tiền tố; có allowMiss → SUCCESS & ghi bake; không chắn → trúng', () => {
  const fx = makeFixturePack();
  for (const [who, scale] of [
      ['tam', 1.3],
      ['lan', 1.08],
    ] as const) {
      for (const dir of [1, -1] as const) {
        for (const blockerKind of ['static', 'dynamic'] as const) {
          const buildScene = (withBlocker: boolean) => {
            const s = makeStage(fx.sampleSha, fx.xuongSha, 160);
            s.characters.push({
              id: who,
              pack: 'xuong-giay',
              rig: 'biped-demo',
              character: who,
              x: dir * 560,
              scale,
              depth: 1,
              facing: dir > 0 ? 'left' : 'right',
              on: 'floor',
            });
            s.props.push({
              id: 'proj-lantern',
              asset: 'lantern',
              x: -dir * 260,
              y: blockerKind === 'static' ? 92 : 70,
              scale: 0.5,
              rotation: 0,
              depth: 1,
              massKg: 4.5,
              outlineCollider: true,
            });
            if (withBlocker) {
              s.props.push({
                id: 'mid-blocker',
                asset: blockerKind === 'static' ? 'table' : 'plant',
                x: 0,
                y: 0,
                scale: blockerKind === 'static' ? 1.0 : 0.95,
                rotation: 0,
                depth: 1,
                on: 'floor',
                outlineCollider: true,
                ...(blockerKind === 'dynamic' ? { massKg: 18.0 } : {}),
              });
            }
            return s;
          };

          const stepPrefix: PhysicsIntent = {
            id: 'prep-step',
            type: 'turnTo',
            character: who,
            face: dir > 0 ? 'left' : 'right',
            start: 2,
          };
          const impactId = `shot-${who}-${dir > 0 ? 'r' : 'l'}-${blockerKind}`;
          const makeImpact = (allowMiss?: boolean): PhysicsIntent => ({
            id: impactId,
            type: 'impact',
            prop: 'proj-lantern',
            target: who,
            velocity: [dir * 720, 45],
            onto: 'floor',
            body: { massKg: 4.5, friction: 0.5, restitution: 0.5 },
            ...(allowMiss !== undefined ? { allowMiss } : {}),
          });

          // 1. Tiền tố chuẩn khi chỉ chạy bước 0 (`prep-step`)
          const resPrefix = compilePhysicsIntents(buildScene(true), [stepPrefix], {
            packs: fx.packs,
            rigs: fx.rigs,
            clips: fx.clips,
          });
          assert.equal(resPrefix.status, 'SUCCESS');
          const prefixSha = sceneFramesSha256(sampleAll(resPrefix.film!));

          // 2. Không khai báo allowMiss → FAILED IMPACT_TARGET_MISSED kèm đủ thông tin & giữ nguyên SHA tiền tố
          const resMiss = compilePhysicsIntents(buildScene(true), [stepPrefix, makeImpact()], {
            packs: fx.packs,
            rigs: fx.rigs,
            clips: fx.clips,
          });
          assert.equal(
            resMiss.status,
            'FAILED',
            `expected FAILED IMPACT_TARGET_MISSED for ${who} dir=${dir} blocker=${blockerKind}`,
          );
          assert.equal(resMiss.failedStepIndex, 1);
          const errStep = resMiss.steps[1]!;
          assert.equal(errStep.code, 'IMPACT_TARGET_MISSED');
          const reason = errStep.reason ?? '';
          assert.ok(reason.includes(impactId), `reason must name intent id "${impactId}": ${reason}`);
          assert.ok(reason.includes(who), `reason must name target "${who}": ${reason}`);
          assert.ok(reason.includes('mid-blocker'), `reason must name first blocker "mid-blocker": ${reason}`);
          assert.match(reason, /frame \d+/, `reason must include blocked frame: ${reason}`);
          assert.match(reason, /\[-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?\]/, `reason must include blocked point [x, y]: ${reason}`);
          assert.match(reason, /closestDistance=\d+(\.\d+)? px/, `reason must include closestDistance px: ${reason}`);
          assert.ok(resMiss.film, 'prefix film must be preserved when step 1 fails');
          assert.equal(
            sceneFramesSha256(sampleAll(resMiss.film!)),
            prefixSha,
            'prefix SceneFrame SHA must remain identical when impact misses',
          );

          // 3. Cùng cảnh đó với allowMiss: true → SUCCESS, bake ghi lý do trượt & verifyPhysicsBake kiểm toàn vẹn
          const resAllow = compilePhysicsIntents(buildScene(true), [stepPrefix, makeImpact(true)], {
            packs: fx.packs,
            rigs: fx.rigs,
            clips: fx.clips,
          });
          assert.equal(resAllow.status, 'SUCCESS', `allowMiss=true should succeed: ${resAllow.steps[1]?.reason}`);
          const allowFilm = resAllow.film!;
          const ib = interactionBake(allowFilm, impactId);
          assert.equal(ib.impact!.hit, false);
          assert.ok(ib.impact!.miss, 'interactionBake must expose miss metadata when hit=false and allowMiss=true');
          assert.equal(ib.impact!.miss!.blockedBy, 'mid-blocker');
          assert.ok(ib.impact!.miss!.closestDistancePx > 50);
          assert.equal(auditFilmOverlaps(allowFilm).passed, true);

          const bakeRec = physicsBakeRecord(allowFilm)!;
          const interRec = bakeRec.interactions!.find((x) => x.id === impactId)!;
          assert.ok(interRec.miss, 'physicsBakeRecord must persist miss reason when allowMiss=true');
          assert.equal(interRec.miss!.blockedBy, 'mid-blocker');
          assert.ok(interRec.miss!.reason.length > 0);

          // Sửa lý do trượt trong bake rồi băm lại phải bị verifyPhysicsBake bắt AUDIT_BAKE_MISMATCH!
          const bakeDir = mkdtempSync(join(tmpdir(), 'ps-f1-bake-'));
          try {
            const tampered = structuredClone(bakeRec);
            tampered.interactions!.find((x) => x.id === impactId)!.miss!.closestDistancePx += 5;
            const tamperedSha = bakeSha256(tampered);
            writeFileSync(join(bakeDir, BAKE_FILE), JSON.stringify(tampered));
            const fakeManifest = {
              schemaVersion: 2 as const,
              renderer: 'test',
              film: { id: allowFilm.data.id, path: 'f.json', sha256: '0'.repeat(64) },
              packs: allowFilm.data.packs,
              output: { width: 1920, height: 1080, fps: 24, frames: allowFilm.data.output.durationFrames },
              tools: { chromium: 'x', ffmpeg: 'x', three: 'x' },
              sceneFrameSha256: [],
              drawnStateSha256: [],
              frameRgbaSha256: [],
              mp4: { file: 'film.mp4', sha256: '0'.repeat(64) },
              rechecks: { sameSession: [], newSession: [] },
              review: { halfSpeed: 'h.mp4', contactSheet: 'c.png', audited: false as const },
              physics: { bake: { file: BAKE_FILE, formatVersion: BAKE_FORMAT_VERSION, sha256: tamperedSha } },
            };
            assert.throws(
              () => verifyPhysicsBake(join(bakeDir, 'render-manifest.json'), fakeManifest, allowFilm),
              (err: unknown) => err instanceof StudioError && err.code === 'AUDIT_BAKE_MISMATCH',
            );
          } finally {
            rmSync(bakeDir, { recursive: true, force: true });
          }

          // 4. Đối chứng: bỏ vật chắn ở giữa (nâng vận tốc ngang để vọt tới mục tiêu) → trúng thật như cũ mà không cần allowMiss!
          const sHit = buildScene(false);
          sHit.props[0]!.y = 180;
          const resHit = compilePhysicsIntents(
            sHit,
            [
              stepPrefix,
              {
                id: impactId,
                type: 'impact',
                prop: 'proj-lantern',
                target: who,
                velocity: [dir * 1150, 90],
                onto: 'floor',
                body: { massKg: 4.5, friction: 0.5, restitution: 0.3 },
              },
            ],
            { packs: fx.packs, rigs: fx.rigs, clips: fx.clips },
          );
          assert.notEqual(resHit.status, 'FAILED', `unobstructed control should hit ${who}: ${resHit.steps[1]?.reason}`);
          assert.equal(interactionBake(resHit.film!, impactId).impact!.hit, true);
      }
    }
  }
});

test('F1 — Schema âm tính cho allowMiss sai kiểu + báo đúng mặt đỡ ("floor") hoặc "none" khi ném hụt không qua đạo cụ', () => {
  const fx = makeFixturePack();
  // 1. Ném hụt rơi xuống mặt đỡ `floor` trước khi tới target → blockedBy="floor"
  const sFloor = makeStage(fx.sampleSha, fx.xuongSha, 60);
  sFloor.characters.push({ id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 500, scale: 1.3, depth: 1, facing: 'left', on: 'floor' });
  sFloor.props.push({ id: 'short-ball', asset: 'lantern', x: -300, y: 120, scale: 0.5, rotation: 0, depth: 1, massKg: 3.0 });
  sFloor.interactions = [
    {
      type: 'impact',
      id: 'short-throw',
      prop: 'short-ball',
      target: 'tam',
      launchFrame: 2,
      velocity: [120, 0],
      onto: 'floor',
      body: { massKg: 3.0, friction: 0.6, restitution: 0.1 },
    },
  ];
  assert.throws(
    () => validateFilm(sFloor, fx.packs, fx.rigs, fx.clips),
    (err: unknown) =>
      err instanceof StudioError &&
      err.code === 'IMPACT_TARGET_MISSED' &&
      err.message.includes('blockedBy="floor"') &&
      err.message.includes('closestDistance='),
  );

  // 2. Ném bổng cao trên không chưa chạm bất kỳ vật/sàn nào trong cửa sổ phim → blockedBy="none"
  const sAir = makeStage(fx.sampleSha, fx.xuongSha, 16);
  sAir.characters.push({ id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 500, scale: 1.08, depth: 1, facing: 'left', on: 'floor' });
  sAir.props.push({ id: 'sky-ball', asset: 'lantern', x: -300, y: 780, scale: 0.5, rotation: 0, depth: 1, massKg: 3.0 });
  sAir.interactions = [
    {
      type: 'impact',
      id: 'high-miss',
      prop: 'sky-ball',
      target: 'lan',
      launchFrame: 2,
      velocity: [400, 180],
      onto: 'floor',
      body: { massKg: 3.0, friction: 0.6, restitution: 0.1 },
    },
  ];
  assert.throws(
    () => validateFilm(sAir, fx.packs, fx.rigs, fx.clips),
    (err: unknown) =>
      err instanceof StudioError &&
      err.code === 'IMPACT_TARGET_MISSED' &&
      err.message.includes('blockedBy="none"') &&
      err.message.includes('closestDistance='),
  );

  // 3. Test âm tính schema: allowMiss không phải boolean ("true", 1, null) bị từ chối với FILM_SCHEMA
  for (const badVal of ['true', 1, null, { ok: true }]) {
    const sBad = structuredClone(sFloor);
    (sBad.interactions![0] as Record<string, unknown>).allowMiss = badVal;
    assert.throws(
      () => validateFilm(sBad, fx.packs, fx.rigs, fx.clips),
      (err: unknown) => err instanceof StudioError && err.code === 'FILM_SCHEMA',
      `invalid allowMiss=${JSON.stringify(badVal)} must fail with FILM_SCHEMA`,
    );

    const sIntent = makeStage(fx.sampleSha, fx.xuongSha, 60);
    sIntent.characters.push({ id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: 500, scale: 1.3, depth: 1, facing: 'left', on: 'floor' });
    sIntent.props.push({ id: 'short-ball', asset: 'lantern', x: -300, y: 120, scale: 0.5, rotation: 0, depth: 1, massKg: 3.0 });
    const resBad = compilePhysicsIntents(
      sIntent,
      [
        {
          id: 'bad-allow-miss',
          type: 'impact',
          prop: 'short-ball',
          target: 'tam',
          velocity: [120, 0],
          onto: 'floor',
          body: { massKg: 3.0, friction: 0.6, restitution: 0.1 },
          allowMiss: badVal as unknown as boolean,
        },
      ],
      { packs: fx.packs, rigs: fx.rigs, clips: fx.clips },
    );
    assert.equal(resBad.status, 'FAILED');
    assert.equal(resBad.steps[0]!.code, 'FILM_SCHEMA');
  }
});
