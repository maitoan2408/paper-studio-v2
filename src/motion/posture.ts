export interface Posture { squatRatio:number; leanScale:number }

/** Search order is part of the rig contract. Keep the original nested order for push bakes. */
export function postureCandidates(spec:{squatRatios:number[];leanScales:number[]}):Posture[] {
  return spec.squatRatios.flatMap(squatRatio => spec.leanScales.map(leanScale => ({squatRatio,leanScale})));
}
