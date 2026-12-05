/**
 * Pha 2.4 & Pha 2.5 — Kiểm chứng chuỗi nhiều hiện tượng nối tiếp / đồng thời & tính tất định toàn diện:
 *  - Pha 2.4: Cảnh chuỗi phức hợp biên dịch thuần dữ liệu (`compilePhysicsIntents`):
 *      `jumpTo → moveTo (chạy) → impact (brace/recover bàn giao handover) → moveTo → pickUp → drop (va vào đạo cụ khác) + impact (va vào đạo cụ khác)`,
 *      hoán đổi vai trên ≥2 nhân vật (`lan` ↔ `tam`) × ≥2 biến thể khối lượng/tỉ lệ đạo cụ;
 *      chạy qua Oracle 2.1 `auditFilmOverlaps` trên TỪNG FRAME (`passed: true`) + bất biến SHA `SceneFrame` tiền tố!
 *  - Pha 2.5: Tính tất định 3 chiều:
 *      (1) Tua ngẫu nhiên (random seek) vs duyệt xuôi vs duyệt ngược `sampleFrame` trên thực thể `Film` mới;
 *      (2) Hoán vị thứ tự khai báo mảng `surfaces`, `obstacles`, `props`, `physics`, `interactions` không đổi bất kỳ quỹ đạo vật lý nào;
 *      (3) Mô phỏng lại qua `verifyPhysicsBake` khớp SHA bake tuyệt đối và bắt đúng sửa đổi 0.2 px (`AUDIT_BAKE_MISMATCH`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioError } from '../core/errors.ts';
import { canonicalJson, canonicalSha256 } from '../core/hash.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, loadPackMotion, validateFilm, type Film, type FilmData } from '../schema/film.ts';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';
import { dropBake } from './drop.ts';
import { interactionBake } from './interact.ts';
import { bakeSha256, physicsBakeRecord } from './bake.ts';
import { sampleFrame } from '../scene/sample.ts';
import { auditFilmOverlaps } from '../audit/overlap-oracle.ts';
import { verifyPhysicsBake } from '../audit/audit.ts';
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

function buildMultiPhenomenonChain(
  actor: 'lan' | 'tam',
  helper: 'lan' | 'tam',
  orbScale: number,
  orbMassKg: number,
  appendImpossibleTail = false,
) {
  const actorScale = actor === 'tam' ? 1.38 : 1.08;
  const helperScale = helper === 'tam' ? 1.38 : 1.08;
  const aPick = actor === 'tam' ? 165 : 100;
  const hPick = helper === 'tam' ? 165 : 100;
  const aDrop = actor === 'tam' ? 185 : 120;
  const hDrop = helper === 'tam' ? 185 : 120;

  const setup: FilmData = {
    schemaVersion: 1,
    id: `chain-${actor}-${Math.round(orbScale * 100)}`,
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 580 },
    packs: [
      { id: 'sample-m0', version: '0.1.0', manifestSha256: fx.manifestSha256 },
      { id: 'xuong-giay', version: '0.1.0', manifestSha256: xuongPack.manifestSha256 },
    ],
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        { id: 'west-bank', y: 0, x0: -700, x1: -220, friction: 0.85, plane: 'main' },
        { id: 'actor-plat', y: 50, x0: -110, x1: 605, friction: 0.85, plane: 'main' },
        { id: 'pick-shelf', y: 190, x0: 340, x1: 430, friction: 0.85, plane: 'main' },
        { id: 'pit-floor', y: -280, x0: 450, x1: 1100, friction: 0.9, plane: 'main' },
        { id: 'seed-plat', y: 50, x0: 755, x1: 1350, friction: 0.85, plane: 'main' },
        { id: 'seed-shelf', y: 190, x0: 800, x1: 890, friction: 0.85, plane: 'main' },
      ],
      obstacles: [{ id: 'pit-right-wall', x0: 1060, x1: 1100, y0: -280, y1: -80, plane: 'main' }],
    },
    props: [
      { id: 'hit-bag', asset: 'lantern', x: -460, y: 250, scale: 0.65, rotation: 0, depth: 1, massKg: 5.5, outlineCollider: true },
      { id: 'drop-orb', asset: 'plant', x: 380, y: 190, scale: orbScale, rotation: 0, depth: 1, on: 'pick-shelf', massKg: orbMassKg, outlineCollider: true },
      { id: 'floor-pot', asset: 'plant', x: 830, y: 190, scale: 0.85, rotation: 0, depth: 1, on: 'seed-shelf', massKg: 3.0, outlineCollider: true },
      { id: 'sweep-orb', asset: 'lantern', x: 520, y: -220, scale: 0.55, rotation: 0, depth: 1, massKg: 8.0, outlineCollider: true },
    ],
    characters: [
      { id: actor, pack: 'xuong-giay', rig: 'biped-demo', character: actor, x: -300, scale: actorScale, depth: 1, facing: 'right', on: 'west-bank' },
      { id: helper, pack: 'xuong-giay', rig: 'biped-demo', character: helper, x: 830 + hPick, scale: helperScale, depth: 1, facing: 'left', on: 'seed-plat' },
    ],
    camera: {
      keys: [
        { frame: 0, x: 260, y: 80, zoom: 0.78, ease: 'linear' },
        { frame: 579, x: 380, y: 80, zoom: 0.78 },
      ],
    },
    timeline: [],
    walks: [],
    physics: [],
  };

  const intents: PhysicsIntent[] = [
    // 1. Helper trên `seed-plat` nhặt `floor-pot`, mang ra mép trái, thả rơi xuống hố sâu `pit-floor` (x ≈ 695) rồi lùi ra xa
    { id: 'helper-pick-pot', type: 'pickUp', character: helper, prop: 'floor-pot', hand: 'l', durationFrames: 124, start: 4 },
    { id: 'helper-carry-edge', type: 'moveTo', character: helper, toX: 695 + hDrop, speed: 120 },
    {
      id: 'helper-drop-pot',
      type: 'drop',
      character: helper,
      prop: 'floor-pot',
      onto: 'pit-floor',
      hand: 'l',
      point: [695, 390],
      durationFrames: 84,
      body: { massKg: 3.0, friction: 0.8, restitution: 0.1 },
    },
    { id: 'helper-step-away', type: 'moveTo', character: helper, toX: 1140, speed: 120 },

    // 2. Actor nhảy qua khe lên `actor-plat` → chạy → hứng cú va từ sau (brace/recover + handover) → chạy tới kệ → nhặt `drop-orb` → mang ra mép → thả rơi trúng `floor-pot`!
    { id: 'actor-jump', type: 'jumpTo', character: actor, toSurface: 'actor-plat', toX: 0, start: 6 },
    { id: 'actor-run-1', type: 'moveTo', character: actor, toX: 105, speed: 112 },
    {
      id: 'bag-hits-actor',
      type: 'impact',
      prop: 'hit-bag',
      target: actor,
      velocity: [1080, 145],
      onto: 'actor-plat',
      body: { massKg: 5.5, friction: 0.55, restitution: 0.2 },
    },
    { id: 'actor-run-to-shelf', type: 'moveTo', character: actor, toX: 380 - aPick, speed: 120 },
    { id: 'actor-pick-orb', type: 'pickUp', character: actor, prop: 'drop-orb', hand: 'l', durationFrames: 124 },
    { id: 'actor-carry-orb', type: 'moveTo', character: actor, toX: 665 - aDrop, speed: 115 },
    {
      id: 'actor-drop-onto-pot',
      type: 'drop',
      character: actor,
      prop: 'drop-orb',
      onto: 'pit-floor',
      hand: 'l',
      point: [665, 390],
      durationFrames: 84,
      body: { massKg: orbMassKg, friction: 0.7, restitution: 0.15 },
    },
    // 3. `sweep-orb` phóng ngang qua đáy hố `pit-floor`, va chạm vật lý thật với `drop-orb` & `floor-pot` (chủ đích quét đạo cụ ở đáy hố, helper đứng trên kệ cao y=140 ⇒ allowMiss: true)
    {
      id: 'sweep-orb-hits-props',
      type: 'impact',
      prop: 'sweep-orb',
      target: helper,
      velocity: [680, 95],
      onto: 'pit-floor',
      allowMiss: true,
      body: { massKg: 8.0, friction: 0.6, restitution: 0.3 },
    },
  ];

  if (appendImpossibleTail) {
    intents.push({ id: 'impossible-leap', type: 'jumpTo', character: actor, toSurface: 'west-bank', toX: -650 });
  }

  return { setup, intents };
}

let cachedBaseCompile: ReturnType<typeof compilePhysicsIntents> | undefined;

test('Pha 2.4 — Cảnh chuỗi đa hiện tượng (jumpTo → chạy → impact handover → pickUp → drop trúng vật khác + impact trúng vật khác): ≥2 nhân vật × ≥2 biến thể, sạch 100% qua Oracle 2.1 & giữ nguyên SHA tiền tố', () => {
  const variants: ['lan' | 'tam', 'lan' | 'tam', number, number][] = [
    ['lan', 'tam', 0.8, 2.8],
    ['tam', 'lan', 0.9, 3.8],
  ];

  for (const [actor, helper, orbScale, orbMassKg] of variants) {
    const { setup, intents } = buildMultiPhenomenonChain(actor, helper, orbScale, orbMassKg, false);
    const resFull = compilePhysicsIntents(structuredClone(setup), intents, {
      packs,
      rigs,
      clips,
      autoExtendDuration: true,
    });
    assert.equal(
      resFull.status,
      'SUCCESS',
      `chain (${actor}/${helper}, scale=${orbScale}) failed at step ${resFull.failedStepIndex}: ${resFull.steps.at(-1)?.reason}`,
    );
    if (actor === 'lan') cachedBaseCompile = resFull;
    const film = resFull.film!;

    // 1. Xác nhận cú va đầu tiên là brace/recover và nhân vật nối tiếp mượt sang moveTo + pickUp + drop!
    const bagInter = film.data.interactions!.find((x) => x.type === 'impact' && x.prop === 'hit-bag')!;
    const imp1 = interactionBake(film, bagInter.id).impact!;
    assert.equal(imp1.hit, true);
    assert.ok(imp1.reaction === 'brace' || imp1.reaction === 'recover', `expected brace/recover, got ${imp1.reaction}`);

    // 2. Xác nhận vật thả rơi thứ hai (`drop-orb`) thực sự va chạm với `floor-pot` trong thế giới chung `drop.ts`!
    const dropPotSpec = film.data.physics.find((p) => p.prop === 'floor-pot')!;
    const dropOrbSpec = film.data.physics.find((p) => p.prop === 'drop-orb')!;
    const dropPotBake = dropBake(film, dropPotSpec.id);
    const dropOrbBake = dropBake(film, dropOrbSpec.id);
    const collidedInDropWorld =
      dropOrbBake.contacts.some((c) => c.other === 'prop:floor-pot') ||
      dropPotBake.wakes.some((w) => w.by === 'prop:drop-orb');
    assert.equal(collidedInDropWorld, true, 'expected dropped orb to collide with / wake floor-pot in shared drop world');

    // 3. Xác nhận vật phóng cuối (`sweep-orb`) thực sự va chạm vật lý với đạo cụ trên `pit-floor` trong `interact.ts`!
    const sweepInter = film.data.interactions!.find((x) => x.type === 'impact' && x.prop === 'sweep-orb')!;
    const rec = physicsBakeRecord(film)!;
    const sweepRec = rec.interactions!.find((x) => x.id === sweepInter.id)!;
    assert.ok(
      sweepRec.propContacts && sweepRec.propContacts.length >= 1,
      'expected sweep-orb impact to collide with same-plane props and record propContacts',
    );

    // 4. Hậu kiểm độc lập bằng Oracle 2.1 `auditFilmOverlaps` trên TOÀN BỘ TỪNG FRAME!
    const rep = auditFilmOverlaps(film);
    assert.equal(
      rep.passed,
      true,
      `chain (${actor}/${helper}) failed overlap oracle: ${JSON.stringify(rep.violations.slice(0, 5))}`,
    );
  }

  // 5. Bất biến SHA tiền tố: thêm bước nhảy bất khả thi ở cuối dừng đúng bước lỗi, giữ nguyên SHA các frame tiền tố!
  const rOk = cachedBaseCompile!;
  const badSpec = buildMultiPhenomenonChain('lan', 'tam', 0.8, 2.8, true);
  const rBad = compilePhysicsIntents(badSpec.setup, badSpec.intents, { packs, rigs, clips, autoExtendDuration: true });
  assert.equal(rBad.status, 'FAILED');
  assert.equal(rBad.steps.at(-1)?.id, 'impossible-leap');
  assert.equal(rBad.steps.at(-1)?.code, 'JUMP_UNREACHABLE');
  assert.equal(rBad.film!.data.output.durationFrames, rOk.film!.data.output.durationFrames);
  for (let fr = 0; fr < rOk.film!.data.output.durationFrames; fr += 12) {
    assert.equal(
      canonicalSha256(sampleFrame(rBad.film!, fr)),
      canonicalSha256(sampleFrame(rOk.film!, fr)),
      `prefix SceneFrame SHA mismatch at frame ${fr}`,
    );
  }
});

test('Pha 2.5 — Tính tất định: tua ngẫu nhiên vs tuần tự, hoán vị thứ tự khai báo mảng dữ liệu & kiểm mô phỏng lại verifyPhysicsBake', () => {
  // 1. Tua ngẫu nhiên (random seek) vs duyệt xuôi vs duyệt ngược trên các thực thể Film độc lập mới hoàn toàn!
  for (const filmPath of [
    'examples/films/m3-chase.json',
    'examples/films/m3-push-impact.json',
    'examples/films/m3-collide.json',
  ]) {
    const fForward = loadFilm(filmPath, 'assets');
    const fReverse = loadFilm(filmPath, 'assets');
    const fRandom = loadFilm(filmPath, 'assets');
    const N = fForward.data.output.durationFrames;

    // Chọn 28 frame trải đều + các mốc biên, rồi hoán vị giả ngẫu nhiên tất định (LCG)
    const sampleIndices: number[] = [0, 1, N - 2, N - 1];
    for (let k = 2; k < N - 2; k += Math.max(1, Math.floor(N / 24))) sampleIndices.push(k);
    const uniqueIdx = [...new Set(sampleIndices)].sort((a, b) => a - b);

    const forwardHashes = new Map<number, string>();
    for (const fr of uniqueIdx) forwardHashes.set(fr, canonicalSha256(sampleFrame(fForward, fr)));

    for (const fr of [...uniqueIdx].reverse()) {
      assert.equal(
        canonicalSha256(sampleFrame(fReverse, fr)),
        forwardHashes.get(fr),
        `${filmPath} reverse seek diverged at frame ${fr}`,
      );
    }

    const shuffled = [...uniqueIdx];
    let seed = 0x9e3779b9;
    for (let i = shuffled.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      const tmp = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = tmp;
    }
    for (const fr of shuffled) {
      assert.equal(
        canonicalSha256(sampleFrame(fRandom, fr)),
        forwardHashes.get(fr),
        `${filmPath} random seek diverged at frame ${fr}`,
      );
    }
  }

  // 2. Bất biến dưới hoán vị thứ tự khai báo mảng (`surfaces`, `obstacles`, `props`, `physics`, `interactions`)
  //    và kiểm mô phỏng lại `verifyPhysicsBake` trên cảnh chuỗi đa hiện tượng!
  const compiled =
    cachedBaseCompile ??
    (() => {
      const { setup, intents } = buildMultiPhenomenonChain('lan', 'tam', 0.8, 2.8, false);
      return compilePhysicsIntents(setup, intents, { packs, rigs, clips, autoExtendDuration: true });
    })();
  assert.equal(compiled.status, 'SUCCESS');
  const origData = structuredClone(compiled.filmData!);
  const fOrig: Film = validateFilm(origData, packs, rigs, clips);
  const recOrig = physicsBakeRecord(fOrig)!;

  const permutedData: FilmData = structuredClone(origData);
  permutedData.stage.surfaces.reverse();
  if (permutedData.stage.obstacles) permutedData.stage.obstacles.reverse();
  permutedData.props.reverse();
  // Cập nhật lại chỉ số `release` của `physics` nếu không đổi `timeline` (ở đây `timeline` giữ nguyên nên `release` giữ nguyên!)
  permutedData.physics.reverse();
  if (permutedData.interactions) permutedData.interactions.reverse();

  const fPerm = validateFilm(permutedData, packs, rigs, clips);
  const recPerm = physicsBakeRecord(fPerm)!;

  assert.equal(
    canonicalSha256(recPerm.drops),
    canonicalSha256(recOrig.drops),
    'permuting surfaces/obstacles/props/physics/interactions must keep drops trajectories bit-identical',
  );
  assert.equal(
    canonicalSha256(recPerm.interactions),
    canonicalSha256(recOrig.interactions),
    'permuting surfaces/obstacles/props/physics/interactions must keep interactions trajectories bit-identical',
  );

  // 3. Kiểm toàn vẹn `verifyPhysicsBake` (mô phỏng lại từ đầu khớp SHA 64 ký tự + bắt sửa đổi 0.2 px)!
  const tmp = mkdtempSync(join(tmpdir(), 'ps-chain-bake-'));
  try {
    const filmFile = join(tmp, 'chain.json');
    const bakeFile = join(tmp, 'physics-bake.json');
    const manifestFile = join(tmp, 'render-manifest.json');
    writeFileSync(filmFile, JSON.stringify(origData, null, 2));
    writeFileSync(bakeFile, canonicalJson(recOrig));
    const expectedSha = bakeSha256(recOrig);

    const makeManifest = (sha: string) =>
      ({
        schemaVersion: 2 as const,
        renderer: 'test',
        film: { id: origData.id, path: filmFile, sha256: expectedSha },
        packs: origData.packs,
        output: { width: 1920, height: 1080, fps: 24, frames: origData.output.durationFrames },
        tools: { chromium: 'test', ffmpeg: 'test', three: '0.187.0' },
        sceneFrameSha256: [],
        drawnStateSha256: [],
        frameRgbaSha256: [],
        mp4: { file: 'film.mp4', sha256: expectedSha },
        rechecks: { sameSession: [], newSession: [] },
        review: { halfSpeed: 'half.mp4', contactSheet: 'sheet.png', audited: false as const },
        physics: { bake: { file: 'physics-bake.json', formatVersion: 2, sha256: sha } },
      });

    const diskFilm = loadFilm(filmFile, fx.assetsRoot);
    assert.equal(verifyPhysicsBake(manifestFile, makeManifest(expectedSha), diskFilm), expectedSha);

    // Sửa nhẹ 0.2 px trên một pose rồi cập nhật SHA mới ⇒ `verifyPhysicsBake` bắt buộc ném `AUDIT_BAKE_MISMATCH`!
    const tampered = JSON.parse(readFileSync(bakeFile, 'utf8'));
    tampered.interactions[0].poses[2].x += 0.2;
    writeFileSync(bakeFile, canonicalJson(tampered));
    const tamperedSha = bakeSha256(tampered);
    assert.throws(
      () => verifyPhysicsBake(manifestFile, makeManifest(tamperedSha), loadFilm(filmFile, fx.assetsRoot)),
      (err: unknown) => err instanceof StudioError && err.code === 'AUDIT_BAKE_MISMATCH',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
