import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shardFilms } from './shard-films.ts';

test('CI shards: every example film is rendered exactly once, deterministically, with balanced frame totals', () => {
  const films = readdirSync('examples/films').filter((f) => f.endsWith('.json')).map((f) => {
    const path = join('examples/films', f);
    return { path, frames: JSON.parse(readFileSync(path, 'utf8')).output.durationFrames as number };
  });
  const shards = shardFilms(films, 4);
  const all = shards.flat().sort();
  assert.deepEqual(all, films.map((f) => f.path).sort());
  assert.deepEqual(shardFilms([...films].reverse(), 4), shards); // không phụ thuộc thứ tự liệt kê
  const totals = shards.map((s) => s.reduce((a, p) => a + films.find((f) => f.path === p)!.frames, 0));
  const longest = Math.max(...films.map((f) => f.frames));
  assert.ok(Math.max(...totals) - Math.min(...totals) <= longest, `totals ${totals}`);
});
