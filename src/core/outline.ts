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
      else if (cmd === 'Q') {
        const cx = Number(toks[i]), cy = Number(toks[i + 1]), ex = Number(toks[i + 2]), ey = Number(toks[i + 3]);
        i += 4;
        if (![cx, cy, ex, ey].every(Number.isFinite)) fail('OUTLINE_SVG', file, 'malformed Q coordinates');
        if (!ring) fail('OUTLINE_SVG', file, 'drawing command before M');
        const sx = cur[0], sy = cur[1];
        for (let k = 1; k <= 4; k++) {
          const u = k / 4, m1 = 1 - u;
          cur = [m1 * m1 * sx + 2 * m1 * u * cx + u * u * ex, m1 * m1 * sy + 2 * m1 * u * cy + u * u * ey];
          ring.push(cur);
        }
        continue;
      }
      else return fail('OUTLINE_SVG', file, `path command "${cmd}" is not supported by the outline reader (use absolute M/L/H/V/Q/Z)`);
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

const filledCache = new Map<string, V2[][][]>();

/**
 * Các phần tử `<path>` TÔ KÍN (fill ≠ "none", mỗi vòng con đóng bằng Z/z có ≥ 3 đỉnh) của một file SVG:
 * mỗi phần tử là mảng các `subpaths: V2[][]` thuộc cùng thẻ `<path>` (vỏ ngoài + các lỗ thủng con theo quy tắc chẵn–lẻ).
 * Loại bỏ các đường nét hở hoặc `fill="none"` (như dây treo, gân trang trí).
 */
export function svgFilledElements(file: string): V2[][][] {
  const hit = filledCache.get(file);
  if (hit) return hit;
  const svg = readFileSync(file, 'utf8');
  const elements: V2[][][] = [];
  for (const m of svg.matchAll(/<path\b([^>]*)>/g)) {
    const attrs = m[1]!;
    if (/\bfill\s*=\s*"none"/i.test(attrs) || /\bfill\s*:\s*none\b/i.test(attrs)) continue;
    const dm = attrs.match(/\bd="([^"]+)"/);
    if (!dm) continue;
    const toks = dm[1]!.match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
    const subpaths: V2[][] = [];
    let cmd = '', i = 0, cur: V2 = [0, 0], ring: V2[] | null = null;
    while (i < toks.length) {
      const t = toks[i]!;
      if (/[A-Za-z]/.test(t)) {
        cmd = t;
        i++;
        if (cmd === 'Z' || cmd === 'z') {
          if (ring && ring.length >= 3) subpaths.push(ring);
          ring = null;
          continue;
        }
      }
      if (cmd === 'M') { cur = [Number(toks[i]), Number(toks[i + 1])]; i += 2; ring = [cur]; cmd = 'L'; }
      else if (cmd === 'L') { cur = [Number(toks[i]), Number(toks[i + 1])]; i += 2; }
      else if (cmd === 'H') { cur = [Number(toks[i]), cur[1]]; i += 1; }
      else if (cmd === 'V') { cur = [cur[0], Number(toks[i])]; i += 1; }
      else if (cmd === 'Q') {
        const cx = Number(toks[i]), cy = Number(toks[i + 1]), ex = Number(toks[i + 2]), ey = Number(toks[i + 3]);
        i += 4;
        if (![cx, cy, ex, ey].every(Number.isFinite)) fail('OUTLINE_SVG', file, 'malformed Q coordinates');
        if (!ring) fail('OUTLINE_SVG', file, 'drawing command before M');
        const sx = cur[0], sy = cur[1];
        for (let k = 1; k <= 4; k++) {
          const u = k / 4, m1 = 1 - u;
          cur = [m1 * m1 * sx + 2 * m1 * u * cx + u * u * ex, m1 * m1 * sy + 2 * m1 * u * cy + u * u * ey];
          ring.push(cur);
        }
        continue;
      }
      else return fail('OUTLINE_SVG', file, `path command "${cmd}" is not supported by the outline reader (use absolute M/L/H/V/Q/Z)`);
      if (!Number.isFinite(cur[0]) || !Number.isFinite(cur[1])) fail('OUTLINE_SVG', file, 'malformed path coordinates');
      if (!ring) fail('OUTLINE_SVG', file, 'drawing command before M');
      if (ring.at(-1) !== cur) ring.push(cur);
    }
    if (subpaths.length > 0) elements.push(subpaths);
  }
  filledCache.set(file, elements);
  return elements;
}
