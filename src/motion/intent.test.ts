/**
 * M3 mở rộng — Đợt 6: Ghép ý định vật lý tổng quát thành cảnh (Intent Compiler).
 *
 * Kiểm chứng toàn diện tiêu chí tổng quát hóa (PLAN.md §6 Đợt 6):
 *  1. Cảnh A — Chạy qua cầu cong → nhảy qua khe lên bậc → chạy tiếp ổn định:
 *     Hoán đổi Tam ↔ Lan, đổi tỷ lệ, đổi độ cong cầu (rise 30 vs 52) và vị trí đích trên CÙNG danh sách ý định → SUCCESS!
 *  2. Cảnh B — Nhặt đạo cụ (nhẹ/nặng) → bê → đặt lên kệ + đẩy thùng chạm tường (trả INTERRUPTED/WALL_BLOCKED nhưng vẫn dựng phim hợp lệ!).
 *  3. Nhân vật bổ sung ("guest", scale 1.22, strength 1.35) tạo THUẦN từ dữ liệu JSON (0 sửa src/) chạy xuyên suốt bộ ý định!
 *  4. Biến thể bất khả thi (khe quá rộng JUMP_UNREACHABLE, quá tải LOAD_OVERWEIGHT, trần chắn JUMP_OBSTRUCTED, quá lực INTERACTION_OVERFORCE)
 *     dừng đúng tại hành động lỗi với status='FAILED', failedStepIndex, code và reason rõ ràng.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadArtPack } from '../schema/art-pack.ts';
import { validateRig } from '../schema/rig.ts';
import { loadFilm, loadPackMotion, type FilmData } from '../schema/film.ts';
import { projectAt, sampleFrame, spriteToScreen } from '../scene/sample.ts';
import { svgFilledElements } from '../core/outline.ts';
import { interactionBake } from '../physics/interact.ts';
import { compilePhysicsIntents, type PhysicsIntent } from './intent.ts';

const basePacks = ['sample-m0', 'xuong-giay'].map((id) => {
  const p = loadArtPack(`assets/${id}`);
  return { id: p.id, version: p.version, manifestSha256: p.manifestSha256 };
});

function bridgeGapSetup(opts: { charId: string; rigChar: string; scale: number; rise: number; obstacles?: any[] }): FilmData {
  return {
    schemaVersion: 1,
    id: `intent-bridge-${opts.charId}`,
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 240 },
    packs: basePacks,
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        {
          id: 'bridge',
          y: 0,
          x0: -880,
          x1: -110,
          friction: 0.85,
          plane: 'main',
          arch: { from: -620, to: -200, rise: opts.rise },
        },
        {
          id: 'ledge',
          y: 45,
          x0: 95,
          x1: 720,
          friction: 0.85,
          plane: 'main',
        },
      ],
      obstacles: opts.obstacles ?? [],
    },
    props: [],
    characters: [
      { id: opts.charId, pack: 'xuong-giay', rig: 'biped-demo', character: opts.rigChar, x: -720, scale: opts.scale, depth: 1, facing: 'right', on: 'bridge' },
    ],
    camera: {
      keys: [
        { frame: 0, x: -120, y: 210, zoom: 0.94, ease: 'inOutSine' },
        { frame: 239, x: 120, y: 210, zoom: 0.98 },
      ],
    },
    timeline: [],
    walks: [],
    physics: [],
  };
}

test('Scene A (curved bridge run → gap jump → settle): swaps Tam/Lan, bridge curvature, scale, and target with identical intents', () => {
  const variants = [
    { charId: 'tam', rigChar: 'tam', scale: 1.3, rise: 30, landX: 190, finalX: 340 },
    { charId: 'lan', rigChar: 'lan', scale: 1.08, rise: 48, landX: 175, finalX: 310 },
    { charId: 'tam', rigChar: 'tam', scale: 1.15, rise: 42, landX: 165, finalX: 370 },
  ] as const;

  for (const v of variants) {
    const setup = bridgeGapSetup({ charId: v.charId, rigChar: v.rigChar, scale: v.scale, rise: v.rise });
    const intents: PhysicsIntent[] = [
      { type: 'moveTo', character: v.charId, toX: -175, speed: 124 },
      { type: 'jumpTo', character: v.charId, toSurface: 'ledge', toX: v.landX },
      { type: 'moveTo', character: v.charId, toX: v.finalX, speed: 105 },
    ];
    const res = compilePhysicsIntents(setup, intents, { assetsRoot: 'assets' });
    assert.equal(res.status, 'SUCCESS', `${v.charId} rise=${v.rise}: ${JSON.stringify(res.steps)}`);
    assert.equal(res.failedStepIndex, -1);
    assert.equal(res.steps.length, 3);
    assert.ok(res.steps.every((s) => s.status === 'SUCCESS'));
    assert.equal(res.steps[1]!.metrics?.toSurface, 'ledge');
    assert.ok(res.film && res.filmData);
    // Lấy mẫu thực đầu/giữa/cuối phim thành công.
    const N = res.film.data.output.durationFrames;
    assert.ok(sampleFrame(res.film, 0).sprites.length > 0);
    assert.ok(sampleFrame(res.film, Math.floor(N / 2)).sprites.length > 0);
    assert.ok(sampleFrame(res.film, N - 1).sprites.length > 0);
  }
});

test('Scene B (pick up → carry → place with mass adaptation + push crate to wall returning INTERRUPTED/WALL_BLOCKED)', () => {
  for (const [label, massKg] of [['light', 0.8], ['heavy', 4.2]] as const) {
    const setup: FilmData = {
      schemaVersion: 1,
      id: `intent-carry-push-${label}`,
      output: { width: 1920, height: 1080, fps: 24, durationFrames: 300 },
      packs: basePacks,
      world: { gravity: 9.81, pxPerMeter: 140 },
      stage: {
        layers: [],
        surfaces: [
          { id: 'floor', y: 0, x0: -900, x1: 900, friction: 0.85, plane: 'main' },
          { id: 'table-top', y: 246, x0: 220, x1: 560, plane: 'main' },
          { id: 'bench', y: 140, x0: -40, x1: 120, plane: 'main' },
        ],
        obstacles: [
          { id: 'wall', x0: -860, x1: -820, y0: 0, y1: 300, plane: 'main' },
        ],
      },
      props: [
        { id: 'lantern-1', asset: 'lantern', x: 330, y: 246, scale: 0.86, rotation: 0, depth: 1, on: 'table-top', massKg },
        { id: 'crate-1', asset: 'table', x: -460, y: 0, scale: 1.0, rotation: 0, depth: 1, on: 'floor', massKg: 4.0 },
      ],
      characters: [
        { id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 150, scale: 1.1, depth: 1.2, facing: 'right', on: 'floor' },
        { id: 'tam', pack: 'xuong-giay', rig: 'biped-demo', character: 'tam', x: -110, scale: 1.3, depth: 1, facing: 'left', on: 'floor' },
      ],
      camera: { keys: [{ frame: 0, x: 0, y: 230, zoom: 0.95 }] },
      timeline: [],
      walks: [],
      physics: [],
    };
    const intents: PhysicsIntent[] = [
      { type: 'pickUp', character: 'lan', prop: 'lantern-1', hand: 'l', durationFrames: 120 },
      { type: 'turnTo', character: 'lan', face: 'left' },
      { type: 'carry', character: 'lan', hand: 'l', durationFrames: 24 },
      { type: 'place', character: 'lan', prop: 'lantern-1', surface: 'bench', x: 15, hand: 'l', durationFrames: 136 },
      { type: 'push', character: 'tam', prop: 'crate-1', forceN: 150, durationFrames: 64, direction: -1, hand: 'l', start: 12 },
    ];
    const res = compilePhysicsIntents(setup, intents, { assetsRoot: 'assets' });
    assert.equal(res.status, 'INTERRUPTED', `expected INTERRUPTED (wall block), got ${res.status}: ${JSON.stringify(res.steps)}`);
    assert.equal(res.failedStepIndex, -1);
    assert.equal(res.steps[0]!.status, 'SUCCESS');
    assert.equal(res.steps[3]!.status, 'SUCCESS');
    assert.equal(res.steps[4]!.status, 'INTERRUPTED');
    assert.equal(res.steps[4]!.code, 'WALL_BLOCKED');
    assert.ok(res.film && res.filmData);
  }
});

test('Generalization proof: brand-new additional character ("guest") defined purely in JSON data runs bridge → jump → push with zero src/ edits', () => {
  const samplePack = loadArtPack('assets/sample-m0');
  const xgPack = loadArtPack('assets/xuong-giay');
  const rawRig = JSON.parse(readFileSync('assets/xuong-giay/rig.json', 'utf8'));
  // Thêm nhân vật bổ sung "guest" thuần dữ liệu JSON (dùng lại bộ skin hiện có + strength riêng 1.35).
  const guestDef = structuredClone(rawRig.characters[0]);
  guestDef.id = 'guest';
  guestDef.strength = 1.35;
  rawRig.characters.push(guestDef);

  const customRig = validateRig(rawRig, xgPack);
  const { clips: xgClips } = loadPackMotion(xgPack);
  const packs = new Map([['sample-m0', samplePack], ['xuong-giay', xgPack]]);
  const rigs = new Map([['xuong-giay', customRig]]);
  const clips = new Map([['xuong-giay', xgClips]]);

  const setup = bridgeGapSetup({ charId: 'guest', rigChar: 'guest', scale: 1.22, rise: 36 });
  // Vật đẩy là bàn (thân chịu lực trong tầm tay khi đứng); chậu cây thấp hơn tầm tay thấp nhất của rig (A0 phiếu 02-12).
  setup.stage.surfaces[1]!.x1 = 1200;
  setup.props = [
    { id: 'crate-1', asset: 'table', x: 645, y: 45, scale: 1.0, rotation: 0, depth: 1, on: 'ledge', massKg: 8.0 },
  ];
  const intents: PhysicsIntent[] = [
    { type: 'moveTo', character: 'guest', toX: -175, speed: 120 },
    { type: 'jumpTo', character: 'guest', toSurface: 'ledge', toX: 195 },
    { type: 'moveTo', character: 'guest', toX: 295, speed: 105 },
    { type: 'push', character: 'guest', prop: 'crate-1', forceN: 310, durationFrames: 40, direction: 1, hand: 'l' }, // 310 N > 260 N base, hợp lệ nhờ strength=1.35!
  ];
  const res = compilePhysicsIntents(setup, intents, { packs, rigs, clips });
  assert.equal(res.status, 'SUCCESS', JSON.stringify(res.steps));
  assert.equal(res.steps.length, 4);
  assert.ok(Number(res.steps[3]!.metrics?.displacementPx) > 40);
});

test('Impossible variants stop at the exact failing intent with structured FAILED status, code, and reason', () => {
  // 1. Khe quá rộng → bước 0 (moveTo) SUCCESS, bước 1 (jumpTo) FAILED với JUMP_UNREACHABLE!
  const wideGap = bridgeGapSetup({ charId: 'tam', rigChar: 'tam', scale: 1.3, rise: 30 });
  wideGap.stage.surfaces[1] = { id: 'ledge', y: 45, x0: 420, x1: 880, friction: 0.85, plane: 'main' };
  const rGap = compilePhysicsIntents(
    wideGap,
    [
      { type: 'moveTo', character: 'tam', toX: -175, speed: 120 },
      { type: 'jumpTo', character: 'tam', toSurface: 'ledge', toX: 520 },
      { type: 'moveTo', character: 'tam', toX: 650, speed: 100 },
    ],
    { assetsRoot: 'assets' },
  );
  assert.equal(rGap.status, 'FAILED');
  assert.equal(rGap.failedStepIndex, 1);
  assert.equal(rGap.steps[0]!.status, 'SUCCESS');
  assert.equal(rGap.steps[1]!.status, 'FAILED');
  assert.equal(rGap.steps[1]!.code, 'JUMP_UNREACHABLE');

  // 2. Trần chắn đường nhảy → dừng tại bước jumpTo với JUMP_OBSTRUCTED!
  const lowRoof = bridgeGapSetup({
    charId: 'tam',
    rigChar: 'tam',
    scale: 1.3,
    rise: 30,
    obstacles: [{ id: 'low-beam', x0: -60, x1: 60, y0: 420, y1: 460, plane: 'main' }],
  });
  const rRoof = compilePhysicsIntents(
    lowRoof,
    [
      { type: 'moveTo', character: 'tam', toX: -175, speed: 120 },
      { type: 'jumpTo', character: 'tam', toSurface: 'ledge', toX: 190 },
    ],
    { assetsRoot: 'assets' },
  );
  assert.equal(rRoof.status, 'FAILED');
  assert.equal(rRoof.failedStepIndex, 1);
  assert.equal(rRoof.steps[1]!.code, 'JUMP_OBSTRUCTED');

  // 3. Quá tải 1 tay → dừng ngay tại pickUp với LOAD_OVERWEIGHT!
  const heavySetup: FilmData = {
    schemaVersion: 1,
    id: 'intent-overweight',
    output: { width: 1920, height: 1080, fps: 24, durationFrames: 240 },
    packs: basePacks,
    world: { gravity: 9.81, pxPerMeter: 140 },
    stage: {
      layers: [],
      surfaces: [
        { id: 'floor', y: 0, x0: -900, x1: 900, friction: 0.85, plane: 'main' },
        { id: 'table-top', y: 246, x0: 220, x1: 560, plane: 'main' },
      ],
    },
    props: [{ id: 'anvil', asset: 'lantern', x: 330, y: 246, scale: 0.86, rotation: 0, depth: 1, on: 'table-top', massKg: 9.5 }],
    characters: [{ id: 'lan', pack: 'xuong-giay', rig: 'biped-demo', character: 'lan', x: 150, scale: 1.1, depth: 1, facing: 'right', on: 'floor' }],
    camera: { keys: [{ frame: 0, x: 0, y: 240, zoom: 1 }] },
    timeline: [],
    walks: [],
    physics: [],
  };
  const rWeight = compilePhysicsIntents(
    heavySetup,
    [{ type: 'pickUp', character: 'lan', prop: 'anvil', hand: 'l' }],
    { assetsRoot: 'assets' },
  );
  assert.equal(rWeight.status, 'FAILED');
  assert.equal(rWeight.failedStepIndex, 0);
  assert.equal(rWeight.steps[0]!.code, 'LOAD_OVERWEIGHT');

  // 4. Lực đẩy vượt ngưỡng → dừng tại push với INTERACTION_OVERFORCE!
  const rForce = compilePhysicsIntents(
    heavySetup,
    [{ type: 'push', character: 'lan', prop: 'anvil', forceN: 800, durationFrames: 30 }],
    { assetsRoot: 'assets' },
  );
  assert.equal(rForce.status, 'FAILED');
  assert.equal(rForce.failedStepIndex, 0);
  assert.equal(rForce.steps[0]!.code, 'INTERACTION_OVERFORCE');
});

// ─── Kịch bản đuổi bắt m3-chase (chỉ dữ liệu: examples/intents/m3-chase/{setup,intents}.json → CLI compile-intents) ───
test('m3-chase: committed film is exactly the compiler output of its setup + intents; each beat has the scripted outcome', () => {
  const setup = JSON.parse(readFileSync('examples/intents/m3-chase/setup.json', 'utf8')) as FilmData;
  const intents = JSON.parse(readFileSync('examples/intents/m3-chase/intents.json', 'utf8')) as PhysicsIntent[];
  const res = compilePhysicsIntents(setup, intents, { assetsRoot: 'assets' });
  // Phim đã commit = đúng byte đầu ra của CLI (tất định, không chỉnh tay sau biên dịch).
  assert.equal(`${JSON.stringify(res.filmData, null, 2)}\n`, readFileSync('examples/films/m3-chase.json', 'utf8'));
  assert.equal(res.status, 'INTERRUPTED');
  assert.equal(res.failedStepIndex, -1);
  const by = new Map(res.steps.map((s) => [s.id, s]));
  for (const id of ['lan-run-bridge', 'tam-run-bridge', 'lan-jump-gap', 'tam-jump-gap', 'lan-run-ledge', 'tam-run-ledge', 'lan-look-back']) {
    assert.equal(by.get(id)!.status, 'SUCCESS', id);
  }
  assert.equal(by.get('lan-push-crate')!.code, 'WALL_BLOCKED'); // chậu kẹt vào gốc cây ⇒ Lan cũng dừng
  const hit = by.get('lantern-hits-tam')!;
  assert.equal(hit.code, 'IMPACT_FALL'); // đèn rơi trúng Tam ⇒ ngã đa đoạn
  // Lan (nhẹ, nhanh) qua khe trước Tam.
  assert.ok(by.get('lan-jump-gap')!.endFrame < by.get('tam-jump-gap')!.startFrame);
});

test('m3-chase: after the lantern knocks Tam down, his head ink rests on the ledge (no overhang past ledge.x0) from fall rest to the last frame', () => {
  const film = loadFilm('examples/films/m3-chase.json', 'assets');
  const ledge = film.data.stage.surfaces.find((s) => s.id === 'ledge')!;
  const tam = film.data.characters.find((c) => c.id === 'tam')!;
  const { fallRestFrame } = interactionBake(film, 'lantern-hits-tam').impact!;
  const last = film.data.output.durationFrames - 1;
  assert.ok(fallRestFrame > 0 && fallRestFrame < last, `fallRestFrame=${fallRestFrame}`);
  for (let fr = fallRestFrame; fr <= last; fr++) {
    const sf = sampleFrame(film, fr);
    const head = sf.sprites.find((s) => s.id === 'tam/head')!;
    let minSx = Infinity;
    for (const rings of svgFilledElements(film.assets.get(head.asset)!.absPath)) for (const ring of rings) for (const pt of ring) minSx = Math.min(minSx, spriteToScreen(head, pt)[0]);
    const edgeSx = projectAt(film, sf.camera, ledge.x0, ledge.y, tam.depth).sx;
    // Tam ngã ngửa về phía mép trái của bậc: nét đầu phải nằm trong mép (không thòng qua khe).
    assert.ok(minSx >= edgeSx, `f${fr}: tam/head ink overhangs ledge edge by ${(edgeSx - minSx).toFixed(2)} screen px`);
  }
});

test('m3-chase variant: a gap wider than the run-up allows stops at the exact jump intent with JUMP_UNREACHABLE; later intents are not attempted', () => {
  const setup = JSON.parse(readFileSync('examples/intents/m3-chase/setup.json', 'utf8')) as FilmData;
  const intents = JSON.parse(readFileSync('examples/intents/m3-chase/intents.json', 'utf8')) as PhysicsIntent[];
  const ledge = setup.stage.surfaces.find((s) => s.id === 'ledge')!;
  ledge.x0 = 560; // khe 110 → 670 px (chậu x=700 vẫn trên bậc)
  const shifted = intents.map((i) => (i.type === 'jumpTo' ? { ...i, toX: 620 } : i));
  const res = compilePhysicsIntents(setup, shifted, { assetsRoot: 'assets' });
  assert.equal(res.status, 'FAILED');
  assert.equal(res.steps[res.failedStepIndex]!.id, 'lan-jump-gap');
  assert.equal(res.steps[res.failedStepIndex]!.code, 'JUMP_UNREACHABLE');
  assert.match(res.steps[res.failedStepIndex]!.reason!, /exceeds max jump reach/);
  assert.equal(res.steps.length, res.failedStepIndex + 1); // dừng ngay; CLI exit 1, không ghi film
});

// ─── Phim demo đợt tối ưu vật lý P1–P4 (examples/intents/physics-opt-demo/{setup,intents}.json → CLI compile-intents) ───
test('physics-opt-demo: committed film matches compiler output byte-for-byte with scripted P1–P4 step outcomes', () => {
  const setup = JSON.parse(readFileSync('examples/intents/physics-opt-demo/setup.json', 'utf8')) as FilmData;
  const intents = JSON.parse(readFileSync('examples/intents/physics-opt-demo/intents.json', 'utf8')) as PhysicsIntent[];
  const res = compilePhysicsIntents(setup, intents, { assetsRoot: 'assets' });
  assert.equal(`${JSON.stringify(res.filmData, null, 2)}\n`, readFileSync('examples/films/physics-opt-demo.json', 'utf8'));
  assert.equal(res.status, 'INTERRUPTED');
  assert.equal(res.failedStepIndex, -1);
  const by = new Map(res.steps.map((s) => [s.id, s]));
  assert.equal(by.get('lan-medium-hit')!.status, 'SUCCESS');
  assert.equal(by.get('lan-medium-hit')!.metrics?.reaction, 'recover');
  assert.equal(by.get('lan-turn-after-recover')!.status, 'SUCCESS');
  assert.equal(by.get('lan-walk-forward')!.status, 'INTERRUPTED');
  assert.equal(by.get('lan-walk-forward')!.code, 'WALK_BLOCKED');
  assert.equal(by.get('tam-push-over-plinth')!.status, 'INTERRUPTED');
  assert.equal(by.get('tam-push-over-plinth')!.code, 'WALL_BLOCKED');
  assert.equal(by.get('tam-heavy-hit')!.status, 'INTERRUPTED');
  assert.equal(by.get('tam-heavy-hit')!.code, 'IMPACT_FALL');
});

// ─── Phim demo workflow vật lý thống nhất U1–U4 (examples/intents/unified-workflow-demo/{setup,intents}.json → CLI compile-intents) ───
test('unified-workflow-demo: committed film matches compiler output byte-for-byte with all 8 chained steps succeeding', () => {
  const setup = JSON.parse(readFileSync('examples/intents/unified-workflow-demo/setup.json', 'utf8')) as FilmData;
  const intents = JSON.parse(readFileSync('examples/intents/unified-workflow-demo/intents.json', 'utf8')) as PhysicsIntent[];
  const res = compilePhysicsIntents(setup, intents, { assetsRoot: 'assets' });
  assert.equal(`${JSON.stringify(res.filmData, null, 2)}\n`, readFileSync('examples/films/unified-workflow-demo.json', 'utf8'));
  assert.equal(res.status, 'SUCCESS');
  assert.equal(res.failedStepIndex, -1);
  assert.equal(res.steps.length, 8);
  for (const step of res.steps) {
    assert.equal(step.status, 'SUCCESS', step.id);
  }
});

// ─── Phim demo nghiệm thu T1–T6 dựng lại (examples/intents/t1-t6-acceptance-demo/{setup,intents}.json → CLI compile-intents) ───
test('t1-t6-acceptance-demo: committed film matches compiler output byte-for-byte with T4 WALK_BLOCKED braking and T5 recover', () => {
  const setup = JSON.parse(readFileSync('examples/intents/t1-t6-acceptance-demo/setup.json', 'utf8')) as FilmData;
  const intents = JSON.parse(readFileSync('examples/intents/t1-t6-acceptance-demo/intents.json', 'utf8')) as PhysicsIntent[];
  const res = compilePhysicsIntents(setup, intents, { assetsRoot: 'assets' });
  assert.equal(`${JSON.stringify(res.filmData, null, 2)}\n`, readFileSync('examples/films/t1-t6-acceptance-demo.json', 'utf8'));
  assert.equal(res.status, 'INTERRUPTED');
  assert.equal(res.failedStepIndex, -1);
  const by = new Map(res.steps.map((s) => [s.id, s]));
  assert.equal(by.get('lan-run-crate')!.status, 'INTERRUPTED');
  assert.equal(by.get('lan-run-crate')!.code, 'WALK_BLOCKED');
  assert.equal(by.get('lan-run-crate')!.metrics?.blockedBy, 'prop:crate-1');
  assert.equal(by.get('lan-turn')!.status, 'SUCCESS');
  assert.equal(by.get('tam-walk-wall')!.status, 'INTERRUPTED');
  assert.equal(by.get('tam-walk-wall')!.code, 'WALK_BLOCKED');
  assert.equal(by.get('tam-walk-wall')!.metrics?.blockedBy, 'obstacle:stop-post');
  assert.equal(by.get('orb-hit-tam')!.status, 'SUCCESS');
  assert.equal(by.get('orb-hit-tam')!.metrics?.reaction, 'recover');
});



