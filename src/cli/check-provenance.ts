import { readdirSync } from 'node:fs';
import { loadArtPack } from '../schema/art-pack.ts';
import { provenance } from '../schema/provenance.ts';

for (const id of readdirSync('assets').sort()) {
  const p = provenance(loadArtPack('assets/' + id));
  console.log(id, p?.entries.size ?? 'untracked', p?.sha256 ?? '');
}
