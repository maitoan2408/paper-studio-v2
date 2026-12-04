import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StudioError } from '../core/errors.ts';
import { auditRender } from '../audit/audit.ts';

/** npm run audit -- <out/<film>/render-manifest.json> [--seed <hex8>] [--assets <dir>] */
const args = process.argv.slice(2);
let manifest: string | undefined;
let seed: string | undefined;
let assets = 'assets';
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === '--seed' || a === '--assets') {
    const val = args[i + 1];
    if (!val || val.startsWith('--')) {
      console.error(`AUDIT FAIL AUDIT_ARGS: cli — missing value for ${a}`);
      process.exit(2);
    }
    if (a === '--seed') seed = val;
    else assets = val;
    i++;
  } else if (a.startsWith('--')) {
    console.error(`AUDIT FAIL AUDIT_ARGS: cli — unknown option "${a}"`);
    process.exit(2);
  } else if (!manifest) {
    manifest = a;
  } else {
    console.error(`AUDIT FAIL AUDIT_ARGS: cli — unexpected positional argument "${a}"`);
    process.exit(2);
  }
}
if (!manifest) {
  console.error('usage: npm run audit -- <render-manifest.json> [--seed <hex8>] [--assets <dir>]');
  process.exit(2);
}
try {
  const r = await auditRender(manifest, assets, 'config/audit.json', seed);
  writeFileSync(join(dirname(manifest), 'audit-report.json'), JSON.stringify(r, null, 2) + '\n');
  console.log(`AUDIT ${r.status} seed=${r.seed} frames=[${r.frames}] minPSNR=${Math.min(...Object.values(r.psnrDb)).toFixed(2)} dB (>= ${r.minPsnrDb}) bake=${r.bakeSha256 ?? 'none'}`);
} catch (e) {
  console.error(`AUDIT FAIL ${e instanceof StudioError ? e.message : e}`);
  process.exit(1);
}
