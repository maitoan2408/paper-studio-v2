/**
 * CLI biên dịch ý định vật lý tổng quát → Film JSON đã kiểm chứng (M3 mở rộng — Đợt 6).
 *
 * Cách dùng:
 *   node src/cli/compile-intents.ts <scene-setup.json> <intents.json> <out-film.json> [assets-dir]
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readJsonFile } from '../core/errors.ts';
import type { FilmData } from '../schema/film.ts';
import { compilePhysicsIntents, type PhysicsIntent } from '../motion/intent.ts';

const [, , setupPath, intentsPath, outPath, assetsArg] = process.argv;
if (!setupPath || !intentsPath || !outPath) {
  console.error('Usage: node src/cli/compile-intents.ts <scene-setup.json> <intents.json> <out-film.json> [assets-dir]');
  process.exit(2);
}

const setup = readJsonFile(resolve(setupPath)) as FilmData;
const intents = readJsonFile(resolve(intentsPath)) as PhysicsIntent[];
const res = compilePhysicsIntents(setup, intents, { assetsRoot: resolve(assetsArg ?? 'assets') });

console.log(JSON.stringify({ status: res.status, failedStepIndex: res.failedStepIndex, steps: res.steps }, null, 2));
if (res.status === 'FAILED' || !res.filmData) {
  process.exit(1);
}
writeFileSync(resolve(outPath), `${JSON.stringify(res.filmData, null, 2)}\n`);
console.log(`WROTE ${outPath} (${res.filmData.output.durationFrames} frames)`);
