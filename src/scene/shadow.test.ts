/**
 * Bóng tiếp xúc động (Đợt 3) chọn mặt đỡ ngay dưới chân. m3-chase f184: Tam đang ở pha bay của bước chạy trên sườn cầu
 * đổ xuống; điều kiện cũ so cao độ mặt tại x TRUNG BÌNH hai đế với đế THẤP NHẤT (hai vị trí x khác nhau) nên loại mặt
 * cầu và rơi bóng xuống đáy hố (−95 px). Đúng hình học: so với đường nối hai đế tại chính x đó.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFilm } from '../schema/film.ts';
import { cameraAt, projectAt, sampleFrame } from './sample.ts';
import { characterState, contactWorld } from '../motion/character.ts';
import { terrainOf } from '../core/terrain.ts';

for (const [filmId, from, to] of [['m3-chase', 150, 226], ['m3-workflow-demo', 0, 127]] as const) test(`${filmId}: contact shadow during running flight phases on a descending arch stays on the arch, not on the pit floor below`, () => {
  const film = loadFilm(`examples/films/${filmId}.json`, 'assets');
  const ci = film.data.characters.findIndex((c) => c.id === 'tam');
  const c = film.data.characters[ci]!;
  const bridge = film.data.stage.surfaces.find((s) => s.id === 'bridge')!;
  let checked = 0;
  for (let fr = from; fr < to; fr++) {
    const st = characterState(film, ci, fr);
    if ((st.walk.surfaceId ?? c.on) !== 'bridge') continue;
    const soles = film.rigs.get(c.pack)!.data.ground.map((g) => contactWorld(film, ci, fr, g, st));
    const footX = soles.reduce((a, p) => a + p[0], 0) / soles.length;
    if (footX < bridge.x0 || footX > bridge.x1) continue;
    const shadow = sampleFrame(film, fr).shapes?.find((s) => s.id === 'shadow:tam');
    if (!shadow) continue;
    const meanSy = shadow.points.reduce((a, p) => a + p[1], 0) / shadow.points.length;
    const want = projectAt(film, cameraAt(film, fr), footX, terrainOf(bridge).height(footX), c.depth).sy;
    assert.ok(Math.abs(meanSy - want) < 4, `f${fr}: shadow at sy ${meanSy.toFixed(1)}, bridge under feet at sy ${want.toFixed(1)}`);
    checked++;
  }
  assert.ok(checked > 30, `${filmId}: checked ${checked} frames`);
});

test('m3-chase: ragdoll contact shadow near ledge edge stays on ledge (y=45), not pit-floor (y=-95)', () => {
  const film = loadFilm('examples/films/m3-chase.json', 'assets');
  const ci = film.data.characters.findIndex((c) => c.id === 'tam');
  const c = film.data.characters[ci]!;
  const ledge = film.data.stage.surfaces.find((s) => s.id === 'ledge')!;
  const N = film.data.output.durationFrames;
  const checkFrames = new Set<number>([N - 1]);
  for (let fr = 380; fr < N; fr += 10) checkFrames.add(fr);
  for (const fr of checkFrames) {
    const shadow = sampleFrame(film, fr).shapes?.find((s) => s.id === 'shadow:tam');
    assert.ok(shadow, `expected shadow:tam at f${fr}`);
    const meanSy = shadow.points.reduce((a, p) => a + p[1], 0) / shadow.points.length;
    const want = projectAt(film, cameraAt(film, fr), 200, ledge.y, c.depth).sy;
    assert.ok(Math.abs(meanSy - want) < 4, `f${fr}: ragdoll shadow at sy ${meanSy.toFixed(1)} must sit on ledge sy ${want.toFixed(1)}, not pit-floor`);
  }
});

