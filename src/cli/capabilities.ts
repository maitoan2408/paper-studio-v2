import { readdirSync } from 'node:fs';
import { parseWith, readJsonFile, fail } from '../core/errors.ts';
import { Id } from '../schema/common.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { FilmSchema, loadPackMotion } from '../schema/film.ts';
import { capabilityGaps } from '../schema/action.ts';

const id = parseWith(Id, process.argv[2], 'USAGE', 'capabilities <pack>');
const {rig, clips} = loadPackMotion(loadArtPack('assets/' + id));
if (!rig) fail('RIG_MISSING',id,'choose a character pack');
const films = readdirSync('examples/films').filter(f => f.endsWith('.json')).sort()
  .map(f => FilmSchema.parse(readJsonFile('examples/films/' + f)));
const characters = rig.data.characters.map(c => ({
  id:c.id,
  variants:Object.fromEntries(Object.keys(c.skin).sort().map(b => [b,['default',...Object.keys(c.skin[b]!.variants ?? {}).sort()]])),
  views:c.views ?? [],
  clips:Object.fromEntries([...clips.keys()].sort().map(name => {
    const clip = clips.get(name)!;
    const supports = (side?:'l'|'r') => !capabilityGaps(rig,c.id,clip,side).length;
    const usedInFilms = films.filter(f => f.timeline.some(t => t.clip === name &&
      f.characters.some(actor => actor.id === t.character && actor.character === c.id && actor.pack === id))).map(f => f.id);
    return [name,{satisfiable:{l:supports('l'),r:supports('r'),none:supports()},requires:clip.requires,usedInFilms}];
  })),
}));
console.log(JSON.stringify({pack:id,characters},null,2));
