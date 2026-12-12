import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { fail } from '../core/errors.ts';
import { contactWorld, type CharacterState } from '../motion/character.ts';
import { groundOf } from '../motion/walk.ts';
import { segmentAt, propPivot } from '../motion/props.ts';
import type { Film } from '../schema/film.ts';
import type { SceneFrame } from '../scene/sample.ts';
import type { V2 } from '../core/space.ts';

export const SwitchTolerance = z.object({footPx:z.number().positive(),gripPx:z.number().positive()}).strict();
const limits = SwitchTolerance.parse(JSON.parse(readFileSync(new URL('../../config/audit.json',import.meta.url),'utf8')).viewSwitch);
const distance = (a:V2,b:V2) => Math.hypot(a[0]-b[0],a[1]-b[1]);

export function checkViewSwitch(film:Film, ci:number, frame:number, before:CharacterState, after:CharacterState) {
  const c = film.data.characters[ci]!;
  const rig = film.rigs.get(c.pack)!;
  const path = c.id+' frame '+frame+' '+before.view+' → '+after.view;
  const point = (s:CharacterState,contact:string) => contactWorld(film,ci,s===before ? frame-1 : frame,contact,s);
  const planted = (s:CharacterState,p:V2) => !s.walk.jump?.airborne &&
    Math.abs(p[1]-groundOf(film,ci,s.walk.surfaceId).height(p[0])) <= limits.footPx;
  for (const contact of rig.data.ground) {
    const a = point(before,contact), b = point(after,contact);
    if (planted(before,a) && planted(after,b) && distance(a,b)>limits.footPx)
      fail('VIEW_SWITCH_FOOT_SLIP',path,contact+' moved '+distance(a,b).toFixed(3)+' px, align support anchors');
  }
  for (const p of film.data.props) {
    const old = segmentAt(film,p.id,frame-1).holders;
    for (const h of segmentAt(film,p.id,frame).holders) {
      if (h.ci !== ci || !old.some(g => g.ci===ci && g.contact===h.contact)) continue;
      const pivot = (f:number) => propPivot(film,p.id,f,(index,k)=>contactWorld(film,index,f,k));
      const jump = Math.max(distance(point(before,h.contact),point(after,h.contact)),distance(pivot(frame-1),pivot(frame)));
      if (jump > limits.gripPx) fail('VIEW_SWITCH_GRIP_JUMP',path,p.id+' moved '+jump.toFixed(3)+' px, hold steady through switch');
    }
  }
}

/** Screen-space displacement of all joints, including shoulders, hips and neck. */
export function viewDisplacements(film:Film, frames:SceneFrame[], state:(i:number,f:number)=>CharacterState) {
  return film.data.characters.flatMap((c,i) => {
    if (!film.rigs.get(c.pack)!.data.views) return [];
    let prev = state(i,0).view;
    return frames.slice(1).flatMap((sf,f) => {
      const next = state(i,f+1).view;
      if (next === prev) return [];
      const from = prev;
      prev = next;
      const joints = sf.sprites.filter(s=>s.id.startsWith(c.id+'/')).map(s=>{
        const old = frames[f]!.sprites.find(o=>o.id===s.id)!;
        return {id:s.id,px:Math.hypot(s.x-old.x,s.y-old.y)};
      });
      return [{frame:f+1,character:c.id,from,to:next,joints}];
    });
  });
}
