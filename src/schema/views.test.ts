import test from 'node:test';
import assert from 'node:assert/strict';
import { loadArtPack } from './art-pack.ts';
import { validateRig } from './rig.ts';
import { validateAction } from './action.ts';
import { loadFilm, validateFilm } from './film.ts';
import { sampleFrame } from '../scene/sample.ts';
import { characterPose } from '../motion/timeline.ts';
import { readJsonFile } from '../core/errors.ts';

const pack = loadArtPack('assets/xuong-giay');
function fixture() {
  const d = readJsonFile(pack.dir + '/rig.json') as any;
  d.nearSide = 'r';
  delete d.gait.view;
  d.views = {default:'front',list:{front:{variants:{},z:{}},side:{variants:{head:'side'},z:{'hand@far':-2,'hand@near':2}}}};
  for (const c of d.characters) c.views = c.id === 'tam' ? ['front','side'] : ['front'];
  return d;
}
for (const [code, change] of [
  ['RIG_VIEW_UNKNOWN',(d:any) => d.views.default='missing'],
  ['RIG_VIEW_BAD_KEY',(d:any) => d.views.list.side.z['unknown@far']=1],
  ['RIG_VIEW_DEFAULT_UNDECLARED',(d:any) => d.characters[0].views=['side']],
  ['RIG_VIEW_INCOMPLETE',(d:any) => d.views.list.side.variants.head='absent'],
  ['RIG_VIEW_GEOMETRY',(d:any) => d.characters[0].rest['thigh.l']=30],
] as const) test(code, () => {
  const d = fixture();
  change(d);
  assert.throws(() => validateRig(d,pack),{code});
});

function setup() {
  const f = loadFilm('examples/films/m3-run-stop.json','assets');
  const rig = validateRig(fixture(),pack);
  const clip = validateAction({schemaVersion:1,id:'change',rig:rig.data.id,events:[],requires:{},channels:[
    {prop:'view',mode:'absolute',keys:[{t:0,v:'front'},{t:0.5,v:'side'}]},
    {prop:'layer',bone:'hand.l',mode:'absolute',keys:[{t:0,v:'default'},{t:0.8,v:'near'}]},
  ]},rig);
  const data = {...f.data,camera:{keys:f.data.camera.keys.slice(0,1)},output:{...f.data.output,durationFrames:48},walks:[],turns:[],timeline:[]};
  const rigs = new Map(f.rigs).set(pack.id,rig);
  const clips = new Map(f.clips).set(pack.id,new Map([[clip.id,clip]]));
  return (extra:object) => validateFilm({...data,...extra},f.packs,rigs,clips);
}
test('view persists, layer is temporary, seek order independent, missing capability rejected', () => {
  const build = setup();
  const item = {character:'tam',start:0,durationFrames:11,clip:'change',bind:{}};
  assert.throws(() => build({timeline:[{...item,character:'lan'}]}),{code:'ACTION_CAPABILITY_MISSING'});
  const f = build({timeline:[item]});
  for (const frame of [11,8,4,7,20,7]) {
    const ids = sampleFrame(f,frame).sprites.map(s => s.id);
    assert.equal(ids.indexOf('tam/hand.l') < ids.indexOf('tam/torso'), frame >= 5 && (frame < 8 || frame > 10));
    assert.equal(characterPose(f,0,frame).variants.get('head'),frame >= 5 ? 'side' : undefined);
  }
});
for (const facing of ['left','right']) for (const durationFrames of [8,9]) test('flip layer ' + facing + durationFrames, () => {
  const build = setup();
  const f = build({characters:[{...build({}).data.characters[0],facing,view:'side'}],
    turns:[{character:'tam',start:2,face:facing==='right'?'left':'right',durationFrames}]});
  const near = Array.from({length:16},(_,i) => {
    const ss = sampleFrame(f,i).sprites;
    const ix = (b:string) => ss.findIndex(s => s.id === 'tam/'+b);
    const right = ss[ix('torso')]!.scaleX > 0;
    assert.equal(ix('hand.r') > ix('torso'),right);
    assert.equal(ix('hand.l') > ix('torso'),!right);
    return right;
  });
  assert.equal(near.filter((v,i) => i && near[i-1] !== v).length,1);
});

import { checkViewSwitch } from '../audit/view-switch.ts';
import { characterState } from '../motion/character.ts';
import { segmentAt } from '../motion/props.ts';
import { canonicalSha256 } from '../core/hash.ts';

test('view switches enforce support and held grip continuity independently', () => {
  const f = loadFilm('examples/films/m1-view-carry.json','assets');
  const state = characterState(f,0,318);
  const stopped = {...state,fx:1};
  assert.throws(()=>checkViewSwitch(f,0,318,stopped,{...stopped,root:[state.root[0]+1,state.root[1]]}),
    {code:'VIEW_SWITCH_FOOT_SLIP'});
  const angles = new Map(stopped.angles);
  angles.set('forearm.l',angles.get('forearm.l')!+8);
  assert.throws(()=>checkViewSwitch(f,0,318,stopped,{...stopped,angles}),{code:'VIEW_SWITCH_GRIP_JUMP'});
});

test('carry follows receiver, frontmost grip, flip and released depth in random seek order', () => {
  const film = loadFilm('examples/films/m1-view-carry.json','assets');
  const id = 'lantern-1';
  const kinds = new Set<string>();
  const hashes = new Map<number,string>();
  for (let f=0; f<film.data.output.durationFrames; f++) {
    const seg = segmentAt(film,id,f);
    const owner = seg.holders.at(-1) ?? seg.releasedBy;
    if (!owner) continue;
    const sf = sampleFrame(film,f);
    hashes.set(f,canonicalSha256(sf));
    const ix = (key:string) => sf.sprites.findIndex(s=>s.id===key);
    const actor = film.data.characters[owner.ci]!;
    const rig = film.rigs.get(actor.pack)!;
    const hands = seg.holders.filter(h=>h.ci===owner.ci).map(h=>ix(actor.id+'/'+rig.data.contacts[h.contact]!.bone));
    const prop = ix(id);
    if (hands.length) {
      assert.equal(prop,Math.max(...hands)-1,'frame '+f);
      kinds.add(hands.length===2?'both':seg.holders.length===2?'handover':'single');
      if (hands.length===2 && sf.sprites[ix(actor.id+'/torso')]!.paperX) kinds.add('flip');
      if (prop < ix(actor.id+'/torso')) kinds.add('far');
    } else {
      const prev = sampleFrame(film,seg.from-1).sprites.map(s=>s.id);
      const torso = actor.id+'/torso';
      assert.equal(prop < ix(torso),prev.indexOf(id)<prev.indexOf(torso));
      kinds.add('released');
    }
  }
  for (const f of [325,323,330,285,492,318,268,321,323]) assert.equal(canonicalSha256(sampleFrame(film,f)),hashes.get(f));
  assert.deepEqual([...kinds].sort(),['both','far','flip','handover','released','single']);
});

test('view precedence uses blend threshold, repeat and timeline layers', () => {
  const build = setup();
  const item = {character:'tam',clip:'change',start:0,durationFrames:21,bind:{},repeat:2};
  const f = build({timeline:[item,{...item,repeat:1,start:6,layer:2,blendIn:3,blendOut:3}]});
  const at = (n:number)=>characterPose(f,0,n).view;
  assert.equal(at(5),'side');
  assert.equal(at(6),'side');
  assert.equal(at(7),'front');
  assert.equal(at(15),'front');
  assert.equal(at(16),'side');
  assert.equal(at(27),'side');
});
