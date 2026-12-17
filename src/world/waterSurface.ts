/**
 * 海面の高さの CPU 版（Spec §4.2・§5.C）。G の浮かぶ瓶と、水の中に入ったときの覆いが使う。
 *
 * シェーダー（src/world/ocean/oceanGlsl.ts の頂点）と同じ式を倍精度で求める:
 * - Gerstner: そのティアの波（high 10 波・low 6 波。位相・向き・尖りは ocean/waves.ts の表）。水深 1.5〜7 m で消し、
 *   格子の間隔 sp に対して smoothstep(4sp, 8sp, λ) で短い波を消す（sp は Ocean が毎フレーム知らせる格子の中心からの距離で
 *   求める。Ocean が無いときは 0 = 消さない）。水平にも動くので、変位後に (x, z) へ来る静止位置を不動点反復で探す。
 * - 近岸: 砕波列（Green の法則・砕波指標 0.78）+ 礁嶺の唇 + 遡上面（汀線の近くで遡上の水位へ寄せ、砂の上は 5 cm まで、
 *   1.5 cm 持ち上げる）。場のベイクが終わる前は近岸を入れず、水深は解析関数の地形から求める。
 *
 * シェーダーとの差は 2 cm 以内（?only=Ocean&probe=1 で GPU の値を読み戻して比べる）。
 * Spec は「上位 6 波」と書くが、high の残り 4 波（振幅の和 0.1 m）を抜くと 2 cm に収まらないため、ティアの波をすべて使う。
 */
import { Vector3 } from 'three'
import { phaseOf } from './clock'
import { COAST, REEF, SWASH } from './constants'
import { getIslandField, height, type CoastSample } from './islandField'
import { OC, wavesFor, type GerstnerWave } from './ocean/waves'
import { getQualityTier } from './quality'
import { boreIndex, runup, SW_TABLE, type RunupState } from './swash'

export type { GerstnerWave } from './ocean/waves'
export { makeGerstnerWaves } from './ocean/waves'

const N = SWASH.TABLE
const CYC = SWASH.CYCLE

/** 海の格子の中心と間隔（Ocean が毎フレーム書く）。active でなければ短い波を消さない */
const view = { active: false, x: 0, z: 0, a: 2.6, b: (2 * Math.PI) / 192 }

export function setOceanViewer(x: number, z: number, a: number, b: number): void {
  view.active = true
  view.x = x
  view.z = z
  view.a = a
  view.b = b
}

export function clearOceanViewer(): void {
  view.active = false
}

/** その点の格子の間隔（m）。Ocean が無ければ 0 */
export function gridSpacingAt(x: number, z: number): number {
  return view.active ? view.b * (Math.hypot(x - view.x, z - view.z) + view.a) : 0
}

/** CPU 版が使う波（今のティアの全部） */
export function cpuWaves(): readonly GerstnerWave[] {
  return wavesFor(getQualityTier())
}

function smooth01(e0: number, e1: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

function mod(a: number, m: number): number {
  const r = a % m
  return r < 0 ? r + m : r
}

function boreS(k: number): number {
  const i = k & (N - 1)
  return SW_TABLE.S[i] + ((k - i) / N) * CYC
}

const cs: CoastSample = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }
const rs: RunupState = { R: 0, u: 0, k: 0, A: 0, colliding: false }

/** 近岸の水位（GLSL の ocShore と同じ式）。H を depthOut[0] に書く */
function shoreEta(x: number, z: number, tAbs: number, sp: number, depthOut: number[]): number {
  const f = getIslandField()
  if (!f) {
    depthOut[0] = -height(x, z)
    return 0
  }
  f.coastAt(x, z, cs)
  depthOut[0] = -cs.H
  if (cs.sdf < -290) return 0
  const H = cs.H
  const E = cs.E
  const h = Math.max(-H, 0)
  const tSw = mod(tAbs, CYC)
  const c = mod(tSw - cs.Ta, CYC)
  const Hg = OC.H0 * E * Math.pow(2 / Math.max(h, 0.02), 0.25)
  const Hl = Math.min(Hg, REEF.BREAK * h)
  const brk = smooth01(0.75, 1.05, Hg / Math.max(REEF.BREAK * h, 1e-3))
  const m = Math.max(brk, smooth01(2.0, 0.6, h))
  const wf = Math.max(OC.FRONT_S, (1.5 * sp) / Math.sqrt(9.81 * Math.max(h, 0.05)))
  const wr = 0.5 * SWASH.T_MEAN + (wf - 0.5 * SWASH.T_MEAN) * m
  const cc = c + wr
  const k = boreIndex(mod(cc, CYC)) + (cc >= CYC ? N : 0)
  const s0 = boreS(k)
  const tau = c - s0
  const T = boreS(k + 1) - s0
  const amp = SW_TABLE.amp[k & (N - 1)]
  let shp: number
  if (tau < 0) shp = 0.5 + 0.5 * Math.cos((Math.PI * tau) / wr)
  else {
    const xx = Math.min(1, Math.max(0, tau / Math.max(T - wr, 0.5)))
    const sine = 0.5 + 0.5 * Math.cos(Math.PI * xx)
    shp = sine + (1 - xx - sine) * m
  }
  const wz = smooth01(-1.5, -1.2, H) * (1 - smooth01(-0.6, -0.35, H))
  let etaT = Hl * (amp * (1 + (OC.WADE_GAIN - 1) * wz) * shp - OC.TROUGH) * (1 - smooth01(5, 9, h))
  etaT = Math.min(etaT, 1e3 + (OC.WADE_CAP - 1e3) * wz)
  const cd = cs.crestDepth
  let lip = 0
  if (cd > 0) {
    const ccr = c + OC.LIP_RISE
    const kr = boreIndex(mod(ccr, CYC)) + (ccr >= CYC ? N : 0)
    const age = c - boreS(kr)
    const Hk = REEF.H0 * SW_TABLE.amp[kr & (N - 1)] * REEF.SHOAL
    const broke = smooth01(0.95, 1.1, Hk / (REEF.BREAK * Math.max(cd, 0.05)))
    const hump = age < 0 ? smooth01(-OC.LIP_RISE, 0, age) : 1 - smooth01(0, OC.LIP_FALL, age)
    lip = 0.5 * Hk * hump * broke * smooth01(cd + 1.2, cd + 0.15, h)
  }
  const wS = smooth01(-3, -0.8, cs.sdf)
  if (wS <= 0) return etaT + lip
  const r = runup(tSw, cs.Tas, E, x, z, rs)
  const inHi = Math.max(Math.abs(x), Math.abs(z)) < COAST.HI_HALF - 0.5
  const hs = inHi ? f.heightAt(x, z) : H
  const etaS = Math.min(r.R, Math.max(hs, 0) + OC.SHEET + 0.12 * Math.exp(-Math.max(r.u, 0) / 0.05))
  return etaT + lip + (etaS - etaT - lip) * wS + OC.LIFT * wS
}

const pos = { x: 0, y: 0, z: 0 }

/** 静止位置 (x0, z0) の Gerstner の変位後の位置（keep は水深の重み、sp は格子の間隔） */
function gerstner(waves: readonly GerstnerWave[], x0: number, z0: number, tAbs: number, wDeep: number, sp: number, out: typeof pos) {
  let x = x0
  let y = 0
  let z = z0
  for (const w of waves) {
    const keep = (sp > 0 ? smooth01(4 * sp, 8 * sp, w.lambda) : 1) * wDeep
    if (keep <= 0) continue
    const A = w.A * keep
    const th = w.k * (w.dx * x0 + w.dz * z0) - phaseOf(w.omega, w.phi, tAbs)
    const c = Math.cos(th)
    x += w.Q * A * w.dx * c
    z += w.Q * A * w.dz * c
    y += A * Math.sin(th)
  }
  out.x = x
  out.y = y
  out.z = z
  return out
}

const depthTmp = [0]

/**
 * 検査用（?probe=1）: 静止位置 (x0, z0) の水の粒の変位後の位置。シェーダーの頂点と同じ値（sp は格子の間隔）。
 * out.y が高さ、out.x・out.z が水平の位置
 */
export function surfaceAtRest(x0: number, z0: number, tAbs: number, sp: number, out: { x: number; y: number; z: number }) {
  const eta = shoreEta(x0, z0, tAbs, sp, depthTmp)
  const wD = smooth01(1.5, 7, depthTmp[0])
  if (wD > 0) gerstner(cpuWaves(), x0, z0, tAbs, wD, sp, out)
  else {
    out.x = x0
    out.y = 0
    out.z = z0
  }
  out.y += eta
  return out
}

/** 世界座標 (x, z) の海面の高さ（静水面 0 からの m）。シェーダーの頂点と同じ式 */
export function waterLevelAt(x: number, z: number, tAbs: number): number {
  const waves = cpuWaves()
  // Gerstner は水平にも動くので、変位後に (x, z) へ来る静止位置を不動点反復で探す（近岸は水平に動かない）
  let x0 = x
  let z0 = z
  let sp = gridSpacingAt(x, z)
  for (let i = 0; i < 4; i++) {
    shoreEta(x0, z0, tAbs, sp, depthTmp)
    const wD = smooth01(1.5, 7, depthTmp[0])
    if (wD <= 0) break
    gerstner(waves, x0, z0, tAbs, wD, sp, pos)
    x0 -= pos.x - x
    z0 -= pos.z - z
    sp = gridSpacingAt(x0, z0)
  }
  const eta = shoreEta(x0, z0, tAbs, sp, depthTmp)
  const wD = smooth01(1.5, 7, depthTmp[0])
  return eta + (wD > 0 ? gerstner(waves, x0, z0, tAbs, wD, sp, pos).y : 0)
}

/** 世界座標 (x, z) の海面の法線（Gerstner の解析の法線 + 近岸の差分） */
export function waterNormalAt(x: number, z: number, tAbs: number, out: Vector3): Vector3 {
  const waves = cpuWaves()
  const sp = gridSpacingAt(x, z)
  const e0 = shoreEta(x, z, tAbs, sp, depthTmp)
  const wD = smooth01(1.5, 7, depthTmp[0])
  const eps = Math.max(0.3, 0.5 * sp)
  const ex = shoreEta(x + eps, z, tAbs, sp, depthTmp)
  const ez = shoreEta(x, z + eps, tAbs, sp, depthTmp)
  let nx = 0
  let ny = 1
  let nz = 0
  for (const w of waves) {
    const keep = (sp > 0 ? smooth01(4 * sp, 8 * sp, w.lambda) : 1) * wD
    if (keep <= 0) continue
    const A = w.A * keep
    const th = w.k * (w.dx * x + w.dz * z) - phaseOf(w.omega, w.phi, tAbs)
    const c = Math.cos(th)
    const s = Math.sin(th)
    nx -= w.dx * w.k * A * c
    nz -= w.dz * w.k * A * c
    ny -= w.Q * w.k * A * s
  }
  return out.set(nx - (ex - e0) / eps, ny, nz - (ez - e0) / eps).normalize()
}
