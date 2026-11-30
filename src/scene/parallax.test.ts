/**
 * Trượt chân do thị sai (multiplane): nhân vật ở depth khác mặt đỡ được vẽ của nó trượt trên màn hình khi camera dịch,
 * dù chân khóa đúng trong thế giới (QA chân trụ đo trong thế giới nên không thấy). Phát hiện khi xem m3-chase thật:
 * Lan depth 1,25 trên mặt vẽ ở depth 1 trượt 173,7 px. Validator fail closed PARALLAX_FOOT_SLIP (> 0,5 px — ngưỡng
 * trượt chân của Đợt 1).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFilm } from '../schema/film.ts';
import { code } from '../schema/test-helpers.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ps-parallax-'));
const write = (d: any) => {
  const p = join(tmp, `${d.id}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(p, JSON.stringify(d));
  return p;
};
const base = () => JSON.parse(readFileSync('examples/films/m3-chase.json', 'utf8'));

test('character drawn at another depth than the surface it stands on slides on screen when the camera moves ⇒ PARALLAX_FOOT_SLIP', () => {
  const d = base();
  d.characters.find((c: any) => c.id === 'lan').depth = 1.25; // mặt cầu/bậc vẽ ở depth 1
  assert.throws(() => loadFilm(write(d), 'assets'), (e: Error) => code('PARALLAX_FOOT_SLIP')(e) && /\(lan\)/.test(e.message));
});

test('same depth mismatch with a static camera does not slide (frame 0 projects identically at every depth)', () => {
  const d = base();
  d.characters.find((c: any) => c.id === 'lan').depth = 1.25;
  d.camera.keys = [{ ...d.camera.keys[0], frame: 0 }];
  assert.doesNotThrow(() => loadFilm(write(d), 'assets'));
});

test('matching depths (the committed m3-chase) load', () => {
  assert.doesNotThrow(() => loadFilm('examples/films/m3-chase.json', 'assets'));
});
