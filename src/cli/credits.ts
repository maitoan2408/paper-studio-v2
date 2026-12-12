import { credits } from '../schema/provenance.ts';
import { loadFilm } from '../schema/film.ts';
import { sampleAll } from '../render/render.ts';
import { fail } from '../core/errors.ts';

const [file, flag, ...extra] = process.argv.slice(2);
if (!file || (flag && flag !== '--release') || extra.length) fail('USAGE','credits','<film.json> [--release]');
const film = loadFilm(file,'assets');
console.log(JSON.stringify(credits(film,sampleAll(film),flag === '--release'),null,2));
