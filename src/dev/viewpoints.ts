/// <reference types="vite/client" />
/**
 * プレビューの視点（Spec §9.3）。開発専用（本番のビルドには入らない）。
 *
 * - カメラの `h` はその地点の地形からの高さ（computeSpawn と同じ解析関数 height で求める）。`abs` は絶対の y。
 * - 時刻の phase(x, z, u) は、t ≥ 1000 で、その点の振幅 A_k が 0.9·(RMAX − RMIN)·E 以上の最初の波で位相が u になる時刻
 *   （swashPhaseTime）。場のベイクが要るので、resolveViewpoint は場を受け取る。
 * - 見せ場の時刻は layout/birds.ts・layout/fauna.ts・sky/weather.ts を読むだけ。
 */
import { EYE_HEIGHT, SWASH } from '../world/constants'
import { computeSpawn, height, type CoastSample, type IslandField } from '../world/islandField'
import { SHOWCASE_T_V11 } from '../world/layout/birds'
import { SHOWCASE_T_V06, SHOWCASE_T_V12 } from '../world/layout/fauna'
import { SHOWCASE_T_CLOUDSHADOW } from '../world/sky/weather'
import { boreTimes, swashPhaseTime } from '../world/swash'
import { waterLevelAt } from '../world/waterSurface'

export type Vec3 = [number, number, number]

type CamSpec =
  | { kind: 'ground'; x: number; z: number; h: number }
  | { kind: 'abs'; x: number; y: number; z: number }
  | { kind: 'spawnEye' }
  | { kind: 'water'; x: number; z: number; below: number }

type TimeSpec =
  | { kind: 'fixed'; t: number }
  | { kind: 'phase'; x: number; z: number; u: number }
  /** 同じ波の別の位相（基準の phase の波で u を変える） */
  | { kind: 'samewave'; x: number; z: number; u0: number; u: number }

export interface ViewpointDef {
  id: string
  name: string
  cam: CamSpec
  look: Vec3
  fov: number
  time: TimeSpec
}

const T0 = 1000

export const VIEWPOINTS: readonly ViewpointDef[] = [
  { id: 'V00', name: 'thumb', cam: { kind: 'ground', x: -17, z: -29.5, h: 1.2 }, look: [6, 3.2, -20], fov: 55, time: { kind: 'phase', x: -8, z: -31, u: 0.45 } },
  { id: 'V01', name: 'spawn', cam: { kind: 'spawnEye' }, look: [9.55, 0.3, -43.7], fov: 50, time: { kind: 'fixed', t: T0 } },
  { id: 'V01c', name: 'cloud-shadow', cam: { kind: 'spawnEye' }, look: [9.55, 0.3, -43.7], fov: 50, time: { kind: 'fixed', t: SHOWCASE_T_CLOUDSHADOW } },
  { id: 'V02u', name: 'swash-up', cam: { kind: 'ground', x: -2, z: -26.4, h: 0.85 }, look: [-1.5, 0.0, -31], fov: 50, time: { kind: 'phase', x: -1.5, z: -29.5, u: 0.22 } },
  { id: 'V02d', name: 'swash-down', cam: { kind: 'ground', x: -2, z: -26.4, h: 0.85 }, look: [-1.5, 0.0, -31], fov: 50, time: { kind: 'samewave', x: -1.5, z: -29.5, u0: 0.22, u: 0.62 } },
  { id: 'V03', name: 'wet-band', cam: { kind: 'ground', x: 3, z: -21.5, h: 3.3 }, look: [2.5, 0.1, -29.5], fov: 50, time: { kind: 'phase', x: 2.5, z: -29, u: 0.8 } },
  { id: 'V04', name: 'palm-crown', cam: { kind: 'ground', x: -4.6, z: -15.8, h: 1.5 }, look: [-6.2, 10.0, -16.0], fov: 60, time: { kind: 'fixed', t: T0 } },
  { id: 'V05', name: 'grove', cam: { kind: 'ground', x: -20, z: -27.5, h: 1.6 }, look: [8, 4.0, -14], fov: 55, time: { kind: 'fixed', t: T0 } },
  { id: 'V06', name: 'crabs', cam: { kind: 'ground', x: 2.6, z: -22.0, h: 0.35 }, look: [0.6, 0.62, -24.8], fov: 40, time: { kind: 'fixed', t: SHOWCASE_T_V06 } },
  { id: 'V07', name: 'wrack', cam: { kind: 'ground', x: -5, z: -22.5, h: 0.6 }, look: [-7.5, 0.4, -25.8], fov: 45, time: { kind: 'fixed', t: T0 } },
  { id: 'V08', name: 'outcrop', cam: { kind: 'ground', x: 38, z: -4, h: 1.6 }, look: [52, 1.5, 6], fov: 55, time: { kind: 'fixed', t: T0 } },
  { id: 'V09', name: 'aerial', cam: { kind: 'abs', x: -70, y: 55, z: -110 }, look: [0, 0, -10], fov: 50, time: { kind: 'fixed', t: T0 } },
  { id: 'V10', name: 'glitter', cam: { kind: 'abs', x: -12, y: 12, z: 30 }, look: [-27, 0, 38], fov: 55, time: { kind: 'fixed', t: T0 } },
  { id: 'V11', name: 'sky', cam: { kind: 'spawnEye' }, look: [10, 40, -40], fov: 70, time: { kind: 'fixed', t: SHOWCASE_T_V11 } },
  { id: 'V12', name: 'wade', cam: { kind: 'ground', x: -10, z: -34, h: 1.45 }, look: [-10, 0.05, -44], fov: 55, time: { kind: 'fixed', t: SHOWCASE_T_V12 } },
  { id: 'V13', name: 'underwater', cam: { kind: 'water', x: -8, z: -38, below: 0.2 }, look: [-8, -0.6, -48], fov: 55, time: { kind: 'fixed', t: T0 } },
]

export function findViewpoint(id: string): ViewpointDef | null {
  return VIEWPOINTS.find((v) => v.id.toLowerCase() === id.toLowerCase()) ?? null
}

/** 視点の時刻を求めるのに場が要る（phase・samewave） */
export function needsField(v: ViewpointDef): boolean {
  return v.time.kind !== 'fixed'
}

const sample: CoastSample = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }

function minAmpAt(field: IslandField, x: number, z: number): number {
  field.coastAt(x, z, sample)
  return 0.9 * (SWASH.RMAX - SWASH.RMIN) * sample.E
}

export function viewpointTime(v: ViewpointDef, field: IslandField | null): number {
  const t = v.time
  if (t.kind === 'fixed') return t.t
  if (!field) return T0
  if (t.kind === 'phase') return swashPhaseTime(field, t.x, t.z, t.u, minAmpAt(field, t.x, t.z), T0)
  const tU = swashPhaseTime(field, t.x, t.z, t.u0, minAmpAt(field, t.x, t.z), T0)
  field.coastAt(t.x, t.z, sample)
  const b = boreTimes(sample.Tas, tU)
  return b.tStart + t.u * (b.tEnd - b.tStart)
}

export interface ResolvedViewpoint {
  id: string
  cam: Vec3
  look: Vec3
  fov: number
  t: number
}

export function resolveViewpoint(v: ViewpointDef, field: IslandField | null): ResolvedViewpoint {
  const t = viewpointTime(v, field)
  let cam: Vec3
  const c = v.cam
  if (c.kind === 'ground') cam = [c.x, height(c.x, c.z) + c.h, c.z]
  else if (c.kind === 'abs') cam = [c.x, c.y, c.z]
  else if (c.kind === 'water') cam = [c.x, waterLevelAt(c.x, c.z, t) - c.below, c.z]
  else {
    const s = computeSpawn()
    cam = [s.position[0], s.position[1] - 0.05 + EYE_HEIGHT, s.position[2]]
  }
  return { id: v.id, cam, look: [...v.look], fov: v.fov, t }
}
