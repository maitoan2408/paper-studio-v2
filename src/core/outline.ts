/**
 * Đường viền vẽ ra của một art SVG (đỉnh các path, chỉ lệnh M/L/H/V/Z tuyệt đối — đủ cho art cắt giấy của repo; lệnh
 * khác ⇒ OUTLINE_SVG, không đoán). Art đã được kiểm SHA khi nạp pack; ở đây chỉ đọc hình học, không chạy gì trong SVG.
 * Dùng cho: footprint bàn chân (src/motion/footprint.ts — tư thế bàn chân trên mặt cong) và phép đo đế nhìn thấy
 * (src/motion/footing.ts). Hình học là TỪNG CẠNH của từng vòng khép kín, không chỉ đỉnh.
 */
import { readFileSync } from 'node:fs';
import { fail } from './errors.ts';
import type { V2 } from './space.ts';

const cache = new Map<string, V2[][]>();

/**
 * Các VÒNG khép kín của nét vẽ: mỗi lệnh M mở một vòng mới (mỗi path, mỗi subpath); vòng được hiểu là khép (cạnh cuối →
 * đầu) như phép tô của SVG. Không nối đỉnh của hai vòng khác nhau — cạnh chỉ tồn tại trong một vòng.
 */
export function svgOutlinePaths(file: string): V2[][] {
  const hit = cache.get(file);
  if (hit) return hit;
  const svg = readFileSync(file, 'utf8');
  const rings: V2[][] = [];
  for (const m of svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)) {
    const toks = m[1]!.match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
    let cmd = '', i = 0, cur: V2 = [0, 0], ring: V2[] | null = null;
    while (i < toks.length) {
      const t = toks[i]!;
      if (/[A-Za-z]/.test(t)) { cmd = t; i++; if (cmd === 'Z' || cmd === 'z') { ring = null; continue; } }
      if (cmd === 'M') { cur = [Number(toks[i]), Number(toks[i + 1])]; i += 2; ring = [cur]; rings.push(ring); cmd = 'L'; }
      else if (cmd === 'L') { cur = [Number(toks[i]), Number(toks[i + 1])]; i += 2; }
      else if (cmd === 'H') { cur = [Number(toks[i]), cur[1]]; i += 1; }
      else if (cmd === 'V') { cur = [cur[0], Number(toks[i])]; i += 1; }
      else return fail('OUTLINE_SVG', file, `path command "${cmd}" is not supported by the outline reader (use absolute M/L/H/V/Z)`);
      if (!Number.isFinite(cur[0]) || !Number.isFinite(cur[1])) fail('OUTLINE_SVG', file, 'malformed path coordinates');
      if (!ring) fail('OUTLINE_SVG', file, 'drawing command before M');
      if (ring.at(-1) !== cur) ring.push(cur);
    }
  }
  if (rings.length === 0) fail('OUTLINE_SVG', file, 'no path points');
  cache.set(file, rings);
  return rings;
}

/** Mọi đỉnh của mọi vòng (không có cạnh) — tiện cho vẽ/chẩn đoán. */
export function svgOutlinePoints(file: string): V2[] {
  return svgOutlinePaths(file).flat();
}
