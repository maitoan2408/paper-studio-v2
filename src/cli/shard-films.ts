/**
 * npm run shard:films -- <index> <count> [dir]
 * In danh sách phim (một đường dẫn/dòng) của phần `index` trong `count` phần để CI render song song.
 * Chia tất định theo tổng số frame (phim dài trước, vào phần đang nhẹ nhất; hòa thì theo tên) — mọi phim thuộc đúng một phần.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonFile } from '../core/errors.ts';

export function shardFilms(films: { path: string; frames: number }[], count: number): string[][] {
  const sorted = [...films].sort((a, b) => b.frames - a.frames || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const shards = Array.from({ length: count }, () => ({ frames: 0, paths: [] as string[] }));
  for (const f of sorted) {
    let k = 0;
    for (let i = 1; i < count; i++) if (shards[i]!.frames < shards[k]!.frames) k = i;
    shards[k]!.frames += f.frames;
    shards[k]!.paths.push(f.path);
  }
  return shards.map((s) => s.paths);
}

if (import.meta.main) {
  const [indexArg, countArg, dirArg] = process.argv.slice(2);
  const index = Number(indexArg);
  const count = Number(countArg);
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 0 || index >= count) {
    console.error('usage: npm run shard:films -- <index> <count> [dir]');
    process.exit(2);
  }
  const dir = dirArg ?? 'examples/films';
  const films = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const path = join(dir, f);
      const data = readJsonFile(path) as { output?: { durationFrames?: number } };
      return { path, frames: data.output?.durationFrames ?? 0 };
    });
  for (const p of shardFilms(films, count)[index]!) console.log(p);
}
