/**
 * ヤシの形の生成（Spec §5.E、palms 報告の §2〜§4 の試作を移したもの）。
 *
 * - 世界の向きで作る（メッシュは平行移動だけ）。原点は根元の地面の点（layout/palms の groundY）。
 * - 段（high・medium・low・vlow）で変えるのは葉片の数・分割・幅と管の分割だけ。葉の数・樹冠の配置・葉軸の形は全段で
 *   同じにする: 樹冠の値は stream(SEED, 'palms/<id>/crown') から、段によらず同じ回数だけ引き、葉片は葉ごとの流れ
 *   'palms/<id>/f<i>' から引く。葉軸の中心線は段によらず 32 分割で求め、段の分割で間引く。
 * - 風に梳かれた形: 葉の方位を風下へ最大 12°·(1 − |dot(葉, 風)|) 回し、風上の葉を 8° 上げ、葉片を風下へ 10〜20° 寄せ、
 *   平均の曲げの 40 %（葉の先で 0.15 m）を葉軸に焼く。
 * - 生成は Generator で、葉 1〜2 枚ごとに yield する（jobs が 8 ms で区切る）。
 */
import { BufferAttribute, BufferGeometry, CubicBezierCurve3, Quaternion, SphereGeometry, Vector3 } from 'three'
import { SEED, WIND_DIR } from '../../world/constants'
import type { PalmPlan } from '../../world/layout/palms'
import { stream, type Rng } from '../../world/rng'
import { Buf, hex, jitterHSL, mixRGB, NO_WIND, scaleRGB, type RGB, type WindAttr } from './buf'

export type PalmLevel = 'high' | 'medium' | 'low' | 'vlow'
export const LEVEL_ORDER: readonly PalmLevel[] = ['high', 'medium', 'low', 'vlow']

export interface LevelParams {
  /** 葉片の数（片側） */
  leaflets: number
  /** 葉片の長さの分割 */
  leafSegs: number
  /** 葉片の幅の倍率（数を減らした分を幅で埋める） */
  widthMul: number
  /** 幹の周の分割・高さの分割 */
  radial: number
  trunkSegs: number
  /** 葉軸の周の分割（0 なら帯）・長さの分割 */
  rachisRadial: number
  rachisSegs: number
  /** ヤシの実の球の分割（null なら実を作らない） */
  nut: readonly [number, number] | null
  /** 根元の根の本数の割合 */
  rootFrac: number
  /** 仏炎苞と花の小穂、果梗の枝 */
  flowers: boolean
}

export const LEVELS: Record<PalmLevel, LevelParams> = {
  high: { leaflets: 85, leafSegs: 4, widthMul: 1.0, radial: 20, trunkSegs: 96, rachisRadial: 6, rachisSegs: 22, nut: [10, 8], rootFrac: 1, flowers: true },
  medium: { leaflets: 50, leafSegs: 3, widthMul: 1.65, radial: 12, trunkSegs: 48, rachisRadial: 4, rachisSegs: 12, nut: [7, 5], rootFrac: 0.5, flowers: true },
  low: { leaflets: 32, leafSegs: 1, widthMul: 3.2, radial: 8, trunkSegs: 20, rachisRadial: 3, rachisSegs: 5, nut: [5, 3], rootFrac: 0, flowers: false },
  // 葉片を少なく太くしすぎると、葉が櫛ではなく丸い塊の列に見える（low ティアの 20〜40 m）
  vlow: { leaflets: 16, leafSegs: 1, widthMul: 6.0, radial: 6, trunkSegs: 8, rachisRadial: 0, rachisSegs: 4, nut: null, rootFrac: 0, flowers: false },
}

const UP = new Vector3(0, 1, 0)
const DOWN = new Vector3(0, -1, 0)
const X_AXIS = new Vector3(1, 0, 0)
const DEG = Math.PI / 180
const WIND3 = (() => {
  const l = Math.hypot(WIND_DIR[0], WIND_DIR[1])
  return new Vector3(WIND_DIR[0] / l, 0, WIND_DIR[1] / l)
})()
/** 葉の先に焼く風下への平均の変位（m、硬さ 1）。動きの式の平均の 40 % */
const BAKE_TIP = 0.15
/** 葉軸の中心線の分割（段によらず同じ） */
const NF = 32

export const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t

// ---------------------------------------------------------------- 色

const LEAF = {
  young: hex('#8fa53a'),
  mature: hex('#4e6a22'),
  old: hex('#9c9a3a'),
  dead: hex('#8a7457'),
  deadLight: hex('#a4927a'),
  tip: hex('#7a5a34'),
}
const RACHIS = { live: hex('#858c44'), old: hex('#a08f48'), dead: hex('#857257'), golden: hex('#bf9b45') }
const NUT = { green: hex('#4f6e1f'), green2: hex('#7f8c2a'), golden: hex('#b8862e'), ripe: hex('#6a4a2c') }
const BOOT = hex('#5a4630')
const ROOT = hex('#8c6446')
const TRUNK = { top: hex('#d9dccb'), mid: hex('#ece5d8'), base: hex('#a8957a') }
const SPATHE = hex('#8a6a42')
const SPIKELET = hex('#e2cf8a')
const PEDUNCLE = { green: hex('#8f9440'), golden: hex('#c38f3a') }
const SPEAR = hex('#b2bd6c')

/** ヤシごとの葉の色合い（V05 の色の変化） */
interface Tint {
  dh: number
  ks: number
  kl: number
}

function leafColor(age: number, dead: boolean, r: Rng, tint: Tint): RGB {
  let c: RGB
  if (dead) c = mixRGB(LEAF.dead, LEAF.deadLight, r())
  else if (age < 0.2) c = mixRGB(LEAF.young, LEAF.mature, age / 0.2)
  else if (age < 0.8) c = LEAF.mature
  else c = mixRGB(LEAF.mature, LEAF.old, (age - 0.8) / 0.2)
  if (!dead) c = jitterHSL(c, tint.dh, tint.ks, tint.kl)
  return jitterHSL(c, (r() - 0.5) * 0.02, 0.9 + r() * 0.2, 0.88 + r() * 0.24)
}

// ---------------------------------------------------------------- 管

interface TubeOpts {
  radial: number
  colAt: (f: number) => RGB
  aoAt: (f: number, p: Vector3) => number
  /** aWind.x（葉に沿う s） */
  sAt: (f: number) => number
  wind: WindAttr
  /** uv の v = 弧長 × vScale（幹の種類）。葉の種類では v = f */
  vScale: number
  flatten?: number
  /** 幹の種類の部位 */
  part?: number
  /** 葉の種類: uv の u（葉片の Canvas の中肋を避ける） */
  uFixed?: number
  /** 葉の種類: 遠くで太らせる（aLat = 周の向き、半幅 = 半径） */
  widen?: boolean
}

function tube(B: Buf, centers: readonly Vector3[], tangents: readonly Vector3[], radii: readonly number[], o: TubeOpts): void {
  const start = B.count
  const R = o.radial
  const t0 = tangents[0]
  const nrm = new Vector3().crossVectors(t0, Math.abs(t0.y) > 0.9 ? X_AXIS : UP).normalize()
  const bin = new Vector3()
  const dir = new Vector3()
  const p = new Vector3()
  const tmp = new Vector3()
  let s = 0
  const flat = o.flatten ?? 1
  const last = centers.length - 1
  for (let i = 0; i <= last; i++) {
    const T = tangents[i]
    nrm.sub(tmp.copy(T).multiplyScalar(nrm.dot(T))).normalize()
    bin.crossVectors(T, nrm).normalize()
    if (i > 0) s += centers[i].distanceTo(centers[i - 1])
    const f = last > 0 ? i / last : 0
    const col = o.colAt(f)
    const ao = o.aoAt(f, centers[i])
    const sW = o.sAt(f)
    for (let j = 0; j <= R; j++) {
      const th = (j / R) * Math.PI * 2
      dir.copy(nrm).multiplyScalar(Math.cos(th)).addScaledVector(bin, Math.sin(th) * flat)
      p.copy(centers[i]).addScaledVector(dir, radii[i])
      const nd = tmp.copy(nrm).multiplyScalar(Math.cos(th)).addScaledVector(bin, Math.sin(th) / flat).normalize()
      if (B.kind === 'trunk') {
        B.vert(p.x, p.y, p.z, nd.x, nd.y, nd.z, j / R, s * o.vScale, col, ao, sW, 0, o.wind, 0, 0, o.part ?? 0, 0)
      } else {
        const dl = dir.length() || 1
        const w = o.widen ? 1 : 0
        B.vert(p.x, p.y, p.z, nd.x, nd.y, nd.z, o.uFixed ?? j / R, f, col, ao, sW, 0, o.wind, (w * dir.x) / dl, (w * dir.y) / dl, (w * dir.z) / dl, w * radii[i] * dl)
      }
    }
  }
  const row = R + 1
  for (let i = 0; i < last; i++)
    for (let j = 0; j < R; j++) {
      const a = start + i * row + j
      B.quad(a, a + 1, a + row, a + row + 1)
    }
}

/** 平たい帯（vlow の葉軸）。幅は半径の 2.4 倍 */
function ribbon(B: Buf, centers: readonly Vector3[], tangents: readonly Vector3[], radii: readonly number[], o: TubeOpts): void {
  const start = B.count
  const side = new Vector3()
  const n = new Vector3()
  const last = centers.length - 1
  for (let i = 0; i <= last; i++) {
    const T = tangents[i]
    side.crossVectors(T, UP)
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0)
    side.normalize()
    n.crossVectors(side, T).normalize()
    const f = last > 0 ? i / last : 0
    const col = o.colAt(f)
    const ao = o.aoAt(f, centers[i])
    const w = radii[i] * 1.2
    for (const sg of [-1, 1]) {
      const c = centers[i]
      B.vert(c.x + side.x * w * sg, c.y + side.y * w * sg, c.z + side.z * w * sg, n.x, n.y, n.z, o.uFixed ?? 0.3, f, col, ao, o.sAt(f), 0, o.wind, side.x * sg, side.y * sg, side.z * sg, w)
    }
  }
  for (let i = 0; i < last; i++) {
    const a = start + i * 2
    B.quad(a, a + 1, a + 2, a + 3)
  }
}

// ---------------------------------------------------------------- 葉

export interface FrondSpec {
  base: Vector3
  az: number
  elev: number
  length: number
  droop: number
  twist: number
  yawDrift: number
  age: number
  dead: boolean
  stiff: number
  H: number
  fph: number
  /** 地面に落ちた葉: 世界の座標で作り、葉軸を地面へ下ろし、葉片を地面 + 1.5 mm より下へ入れない */
  ground: ((x: number, z: number) => number) | null
  /** 風下へ焼く変位（葉の先、m） */
  bake: number
  /** 樹冠の AO の中心（null なら樹冠の AO を掛けない） */
  crownTop: Vector3 | null
  /** 葉片を風下へ寄せる */
  comb: boolean
  tint: Tint
  /** 葉軸の色（null なら年齢の色） */
  rachisCol: RGB | null
  /** 葉片の数の倍率 */
  leafletMul?: number
}

/** 樹冠の中心からの距離の AO（0.45〜1） */
function crownAo(top: Vector3 | null, p: Vector3): number {
  if (!top) return 1
  return lerp(0.45, 1, smooth(0.2, 2.6, p.distanceTo(top)))
}

/** 1 枚の葉（葉軸と葉片）。r は葉ごとの葉片の流れ */
export function buildFrond(B: Buf, r: Rng, L: LevelParams, P: FrondSpec): void {
  // 葉軸の中心線（段によらず NF 分割）
  const pts: Vector3[] = []
  const p = P.base.clone()
  for (let i = 0; i <= NF; i++) {
    const s = i / NF
    const pitch = P.elev - P.droop * Math.pow(s, 1.6)
    const yaw = P.az + P.yawDrift * s * s
    pts.push(p.clone().addScaledVector(WIND3, P.bake * s * s))
    p.x += (Math.cos(yaw) * Math.cos(pitch) * P.length) / NF
    p.y += (Math.sin(pitch) * P.length) / NF
    p.z += (Math.sin(yaw) * Math.cos(pitch) * P.length) / NF
  }
  const scale = P.length / 5
  const radiusAt = (s: number) => scale * (lerp(0.045, 0.008, Math.pow(s, 0.7)) + 0.06 * Math.exp(-s / 0.05))
  if (P.ground) {
    for (let i = 0; i <= NF; i++) {
      const q = pts[i]
      q.y = P.ground(q.x, q.z) + radiusAt(i / NF) * 0.25
    }
  }
  const tans: Vector3[] = []
  for (let i = 0; i <= NF; i++) {
    const a = pts[Math.max(0, i - 1)]
    const b = pts[Math.min(NF, i + 1)]
    tans.push(b.clone().sub(a).normalize())
  }
  const hdir = new Vector3(Math.cos(P.az), 0, Math.sin(P.az))
  const wind: WindAttr = { fx: hdir.x, fz: hdir.z, stiff: P.stiff, H: P.H, fph: P.fph, lph: 0.5 }
  const sample = (s: number, outP: Vector3, outT: Vector3) => {
    const f = Math.min(NF - 1e-6, Math.max(0, s * NF))
    const i = Math.floor(f)
    const t = f - i
    outP.copy(pts[i]).lerp(pts[i + 1], t)
    outT.copy(tans[i]).lerp(tans[i + 1], t).normalize()
  }

  // 葉軸（D 形の管。vlow は帯）
  const N = L.rachisSegs
  const rc: Vector3[] = []
  const rt: Vector3[] = []
  const rr: number[] = []
  for (let k = 0; k <= N; k++) {
    const s = k / N
    const P0 = new Vector3()
    const T0 = new Vector3()
    sample(s, P0, T0)
    rc.push(P0)
    rt.push(T0)
    rr.push(radiusAt(s))
  }
  const rBase: RGB = P.rachisCol ?? (P.dead ? RACHIS.dead : P.age < 0.85 ? RACHIS.live : RACHIS.old)
  const rCol = jitterHSL(rBase, P.dead ? 0 : P.tint.dh, 1, 1)
  const ropts: TubeOpts = {
    radial: L.rachisRadial,
    colAt: (f) => scaleRGB(rCol, lerp(0.72, 1.0, smooth(0, 0.15, f))),
    aoAt: (_f, q) => crownAo(P.crownTop, q),
    sAt: (f) => f,
    wind,
    vScale: 1,
    flatten: 0.8,
    uFixed: 0.3,
    widen: true,
  }
  if (L.rachisRadial > 0) tube(B, rc, rt, rr, ropts)
  else ribbon(B, rc, rt, rr, ropts)

  // 葉片
  const nSide = Math.max(2, Math.round(L.leaflets * (P.leafletMul ?? 1)))
  const petFrac = 0.22
  const lmax = 0.95 * scale
  const wBase = 0.042 * scale * L.widthMul
  const missing = P.dead ? 0.22 : lerp(0.02, 0.1, P.age)
  const segs = L.leafSegs
  const base = new Vector3()
  const T = new Vector3()
  const Bn = new Vector3()
  const S = new Vector3()
  const d0 = new Vector3()
  const n0 = new Vector3()
  const gPerp = new Vector3()
  const q = new Vector3()
  const dir = new Vector3()
  const nj = new Vector3()
  const wv = new Vector3()
  const tmp = new Vector3()
  const wperp = new Vector3()
  for (const side of [-1, 1]) {
    for (let k = 0; k < nSide; k++) {
      if (r() < missing) continue
      const t = (k + 0.5 + (r() - 0.5) * 0.4) / nSide
      const s = petFrac + t * (1 - petFrac)
      sample(s, base, T)
      // 葉の面の法線: 上向きを接線に直交させ、先へ向かってねじる
      Bn.copy(UP).addScaledVector(T, -UP.dot(T))
      if (Bn.lengthSq() < 1e-4) Bn.set(1, 0, 0)
      Bn.normalize()
      S.crossVectors(T, Bn).normalize()
      const tw = P.twist * s * s
      Bn.applyAxisAngle(T, tw)
      S.applyAxisAngle(T, tw)
      let len = lmax * (0.35 + 0.65 * smooth(0, 0.33, t)) * (1 - 0.76 * smooth(0.35, 1.0, t)) * (0.88 + r() * 0.24)
      if (r() < 0.05) len *= 0.45 + r() * 0.3 // 裂けて短い葉片
      const w = wBase * lerp(1, 0.55, t) * (0.85 + r() * 0.3)
      const alpha = (lerp(62, 32, t) + (r() - 0.5) * 14) * DEG
      const vAng = P.dead ? (-55 - r() * 25) * DEG : (lerp(26, 8, t) + (r() - 0.5) * 10) * DEG
      const droop = P.dead ? (70 + r() * 30) * DEG : (lerp(32, 82, P.age) * (len / lmax) + r() * 20) * DEG
      d0.copy(T).multiplyScalar(Math.cos(alpha)).addScaledVector(S, side * Math.sin(alpha)).normalize()
      d0.multiplyScalar(Math.cos(vAng)).addScaledVector(Bn, Math.sin(vAng)).normalize()
      const combA = (10 + r() * 10) * DEG
      if (P.comb) {
        wperp.copy(WIND3).addScaledVector(d0, -WIND3.dot(d0))
        const wl = wperp.length()
        if (wl > 1e-3) {
          const a = combA * wl
          d0.multiplyScalar(Math.cos(a)).addScaledVector(wperp.multiplyScalar(1 / wl), Math.sin(a)).normalize()
        }
      }
      n0.copy(Bn).addScaledVector(d0, -Bn.dot(d0)).normalize()
      n0.applyAxisAngle(d0, side * 12 * DEG + (r() - 0.5) * 30 * DEG)
      gPerp.copy(DOWN).addScaledVector(d0, -DOWN.dot(d0))
      const maxA = Math.acos(Math.max(-1, Math.min(1, d0.dot(DOWN))))
      if (gPerp.lengthSq() > 1e-6) gPerp.normalize()
      else gPerp.copy(n0).negate()
      const lp = r()
      const base0 = leafColor(P.age, P.dead, r, P.tint)
      const aoS = lerp(0.6, 1.0, smooth(0.0, 0.45, s)) * crownAo(P.crownTop, base)
      const colK = lerp(0.8, 1.0, aoS)
      const dryTip = P.dead ? 0 : smooth(0.55, 1.0, P.age + r() * 0.35)
      const la: WindAttr = { fx: wind.fx, fz: wind.fz, stiff: wind.stiff, H: wind.H, fph: wind.fph, lph: lp }
      q.copy(base)
      const first = B.count
      for (let j = 0; j <= segs; j++) {
        const u = j / segs
        // 1 分割（low・vlow）は 1 枚の台形: 垂れは中ほど（u = 0.6）の向き、幅は根元 0.8・先 0.3
        const a = Math.min(droop * Math.pow(segs === 1 ? 0.6 * u : u, 1.4), maxA)
        dir.copy(d0).multiplyScalar(Math.cos(a)).addScaledVector(gPerp, Math.sin(a)).normalize()
        if (j > 0) q.addScaledVector(dir, len / segs)
        nj.copy(n0).addScaledVector(dir, -n0.dot(dir)).normalize()
        wv.crossVectors(dir, nj).normalize()
        const wj = segs === 1 ? w * lerp(0.8, 0.3, u) : w * (u < 0.1 ? lerp(0.55, 1, u / 0.1) : u > 0.55 ? lerp(1, 0.06, (u - 0.55) / 0.45) : 1)
        const col = mixRGB(scaleRGB(base0, colK), LEAF.tip, dryTip * smooth(0.7, 1.0, u))
        const fold = 0.5 // Λ 折れ: 左右の縁の法線を外へ倒す
        for (const sg of [-1, 1]) {
          tmp.copy(q).addScaledVector(wv, (sg * wj) / 2)
          if (P.ground) {
            const g = P.ground(tmp.x, tmp.z) + 0.0015
            if (tmp.y < g) tmp.y = g
          }
          const nx = nj.x + wv.x * fold * sg
          const ny = nj.y + wv.y * fold * sg
          const nz = nj.z + wv.z * fold * sg
          B.vert(tmp.x, tmp.y, tmp.z, nx, ny, nz, sg < 0 ? 0 : 1, u, col, aoS, s, u, la, wv.x * sg, wv.y * sg, wv.z * sg, wj / 2)
        }
      }
      for (let j = 0; j < segs; j++) {
        const a = first + j * 2
        B.quad(a, a + 1, a + 2, a + 3)
      }
    }
  }
}

// ---------------------------------------------------------------- 幹

export function trunkCurve(plan: PalmPlan): CubicBezierCurve3 {
  const [a, b, c, d] = plan.trunk
  return new CubicBezierCurve3(new Vector3(...a), new Vector3(...b), new Vector3(...c), new Vector3(...d))
}

function buildTrunk(B: Buf, plan: PalmPlan, curve: CubicBezierCurve3, L: LevelParams): void {
  const r = stream(SEED, `palms/${plan.id}/trunk`)
  const len = curve.getLength()
  const segs = L.trunkSegs
  const R = L.radial
  const frames = curve.computeFrenetFrames(segs, false)
  const r0 = plan.radius
  const ph = [r() * 6.28, r() * 6.28, r() * 6.28]
  const tintK = 0.93 + r() * 0.12
  const wind: WindAttr = { ...NO_WIND, H: plan.height }
  const start = B.count
  let ringCoord = 0
  let prevS = 0
  const C = new Vector3()
  const dir = new Vector3()
  const n = new Vector3()
  for (let i = 0; i <= segs; i++) {
    const u = i / segs
    const s = u * len
    const spacing = lerp(0.11, 0.045, smooth(0.15, 0.95, u))
    ringCoord += (s - prevS) / spacing
    prevS = s
    const ringStrength = lerp(0.25, 1.0, smooth(0.1, 0.9, u))
    curve.getPointAt(u, C)
    const N = frames.normals[i]
    const Bn = frames.binormals[i]
    const y = Math.max(0, C.y)
    const bole = 0.7 * Math.exp(-y / 0.42)
    const growth = 1 + 0.035 * Math.sin(s * 1.6 + ph[0]) + 0.02 * Math.sin(s * 4.3 + ph[1])
    const neck = 1 - 0.08 * smooth(len - 2.2, len - 0.9, s) + 0.28 * smooth(len - 0.7, len, s)
    const base = r0 * (1 - 0.2 * u) * growth * neck
    const col = scaleRGB(mixRGB(mixRGB(TRUNK.mid, TRUNK.top, smooth(0.65, 1, u)), TRUNK.base, 1 - smooth(0.0, 0.08, u)), tintK)
    const ao = lerp(1, 0.62, smooth(len - 1.8, len - 0.3, s))
    const slope = (-0.7 / 0.42) * Math.exp(-y / 0.42) * r0
    for (let j = 0; j <= R; j++) {
      const th = (j / R) * Math.PI * 2
      const lobes = 1 + 0.18 * Math.exp(-y / 0.3) * Math.sin(7 * th + ph[2])
      const rad = base * (1 + bole * lobes)
      dir.copy(N).multiplyScalar(Math.cos(th)).addScaledVector(Bn, Math.sin(th))
      n.copy(dir).addScaledVector(frames.tangents[i], -slope).normalize()
      B.vert(C.x + dir.x * rad, C.y + dir.y * rad, C.z + dir.z * rad, n.x, n.y, n.z, j / R, s / 2.14, col, ao, 0, 0, wind, ringCoord, ringStrength, 0, 0)
    }
  }
  const row = R + 1
  for (let i = 0; i < segs; i++)
    for (let j = 0; j < R; j++) {
      const a = start + i * row + j
      B.quad(a, a + 1, a + row, a + row + 1)
    }

  // 根元の露出した根（6〜11 mm、40〜80 本。medium は半分）。先は砂の中で終える
  const rr = stream(SEED, `palms/${plan.id}/roots`)
  const total = 40 + Math.floor(rr() * 41)
  const keepEvery = L.rootFrac >= 1 ? 1 : L.rootFrac > 0 ? Math.round(1 / L.rootFrac) : 0
  const pts: Vector3[] = []
  const tans: Vector3[] = []
  const radii: number[] = []
  for (let k = 0; k < total; k++) {
    const th = rr() * Math.PI * 2
    const y0 = 0.02 + Math.pow(rr(), 1.5) * 0.3
    const spread = (rr() - 0.5) * 0.8
    const lenJ = rr()
    const dipJ = rr()
    const thick = rr()
    if (keepEvery === 0 || k % keepEvery !== 0) continue
    const d = new Vector3(Math.cos(th), 0, Math.sin(th))
    const tang = new Vector3(-d.z, 0, d.x).multiplyScalar(spread)
    const rad = r0 * (1 + 0.7 * Math.exp(-y0 / 0.42)) * 0.97
    const cAt = curve.getPointAt(Math.min(1, (y0 + 0.45) / len))
    const p0 = new Vector3(cAt.x, y0, cAt.z).addScaledVector(d, rad)
    d.add(tang).normalize()
    const dip = (50 + dipJ * 30) * DEG
    const meanSin = Math.sin(dip * 0.7)
    const Lr = Math.max(0.12 + lenJ * 0.25 + y0 * 0.6, (y0 + 0.06) / meanSin)
    pts.length = 0
    tans.length = 0
    radii.length = 0
    const r1 = lerp(0.0055, 0.0045, thick)
    for (let t = 0; t <= 4; t++) {
      const f = t / 4
      const a = dip * (0.4 + 0.6 * f)
      const dd = d.clone().multiplyScalar(Math.cos(a)).addScaledVector(UP, -Math.sin(a)).normalize()
      pts.push(t === 0 ? p0.clone() : pts[t - 1].clone().addScaledVector(dd, Lr / 4))
      tans.push(dd)
      radii.push(lerp(r1 * 2, r1 * 1.3, f))
    }
    tube(B, pts, tans, radii, {
      radial: 3,
      colAt: (f) => scaleRGB(ROOT, lerp(0.75, 1.15, f) * (0.85 + thick * 0.3)),
      aoAt: () => 0.8,
      sAt: () => 0,
      wind: NO_WIND,
      vScale: 2,
      part: 1,
    })
  }
}

// ---------------------------------------------------------------- 樹冠の部品

const NUT_TEMPLATES = new Map<string, SphereGeometry>()

/** 3 つの稜線を持つ楕円体（0.21 × 0.26 m）、先がとがる */
function nutTemplate(ws: number, hs: number): SphereGeometry {
  const key = `${ws}x${hs}`
  const hit = NUT_TEMPLATES.get(key)
  if (hit) return hit
  const g = new SphereGeometry(1, ws, hs)
  const pos = g.attributes.position
  const v = new Vector3()
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i)
    const th = Math.atan2(v.z, v.x)
    const ridge = 1 + 0.07 * Math.cos(3 * th) * (1 - Math.abs(v.y))
    const point = v.y < 0 ? 1 - 0.28 * Math.pow(-v.y, 3) : 1 - 0.1 * Math.pow(v.y, 4)
    v.x *= 0.105 * ridge * point
    v.z *= 0.105 * ridge * point
    v.y *= 0.13
    pos.setXYZ(i, v.x, v.y, v.z)
  }
  g.computeVertexNormals()
  NUT_TEMPLATES.set(key, g)
  return g
}

/** 実を 1 つ足す（軸の向きにとがった先） */
function addNut(B: Buf, tmpl: SphereGeometry, center: Vector3, axis: Vector3, scale: number, col: RGB, ao: number, wind: WindAttr, part = 3): void {
  const q = new Quaternion().setFromUnitVectors(UP, axis.clone().negate().normalize())
  const pos = tmpl.attributes.position
  const nor = tmpl.attributes.normal
  const uv = tmpl.attributes.uv
  const first = B.count
  const p = new Vector3()
  const n = new Vector3()
  for (let i = 0; i < pos.count; i++) {
    p.fromBufferAttribute(pos, i).multiplyScalar(scale).applyQuaternion(q).add(center)
    n.fromBufferAttribute(nor, i).applyQuaternion(q)
    B.vert(p.x, p.y, p.z, n.x, n.y, n.z, uv.getX(i), uv.getY(i), col, ao, 0.04, 0, wind, 0, 0, part, 0)
  }
  const idx = tmpl.index
  if (!idx) return
  for (let i = 0; i < idx.count; i += 3) B.tri(first + idx.getX(i), first + idx.getX(i + 1), first + idx.getX(i + 2))
}

function polyTangents(pts: readonly Vector3[]): Vector3[] {
  const out: Vector3[] = []
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)]
    const b = pts[Math.min(pts.length - 1, i + 1)]
    out.push(b.clone().sub(a).normalize())
  }
  return out
}

// ---------------------------------------------------------------- 1 本の段

export interface LevelOutput {
  trunk: BufferGeometry | null
  leaves: BufferGeometry | null
  triangles: number
}

/**
 * 1 本のヤシの 1 つの段を作る（jobs に渡す Generator）。out に結果を書く。
 * 原点は根元の地面の点（plan.x, plan.groundY, plan.z）。
 */
export function* buildPalmLevel(plan: PalmPlan, level: PalmLevel, out: LevelOutput): Generator<void, void, void> {
  const L = LEVELS[level]
  const curve = trunkCurve(plan)
  const trunkB = new Buf('trunk')
  const leafB = new Buf('leaf')
  buildTrunk(trunkB, plan, curve, L)
  yield
  const top = curve.getPointAt(1)
  const topT = curve.getTangentAt(1)
  const H = plan.height
  const cr = stream(SEED, `palms/${plan.id}/crown`)
  const tint: Tint = { dh: (cr() - 0.5) * 0.03, ks: 0.85 + cr() * 0.3, kl: 0.9 + cr() * 0.2 }
  const golden = plan.variety === 'golden'
  const nF = plan.frondCount
  const az0 = cr() * Math.PI * 2
  const crownTop = top.clone().addScaledVector(topT, -0.35)
  const w2x = WIND3.x
  const w2z = WIND3.z
  for (let i = 0; i < nF; i++) {
    // 樹冠の値（段によらず同じ回数だけ引く）
    const age = i / (nF - 1)
    const jAz = cr()
    const jEl = cr()
    const jLen = cr()
    const jDroop = cr()
    const jTw = cr()
    const jYaw = cr()
    const fph = cr()
    let az = az0 + i * 137.5 * DEG + (jAz - 0.5) * 10 * DEG
    const hx = Math.cos(az)
    const hz = Math.sin(az)
    const dotW = hx * w2x + hz * w2z
    const cross = hx * w2z - hz * w2x
    az += Math.sign(cross) * 12 * DEG * (1 - Math.abs(dotW))
    const upwind = Math.max(0, -dotW)
    const elev = (lerp(64, -38, Math.pow(age, 0.8)) + (jEl - 0.5) * 10 + 8 * upwind) * DEG
    const length = (age < 0.12 ? lerp(2.6, 4.8, age / 0.12) : lerp(5.0, 4.6, age)) * plan.frondScale * (0.92 + jLen * 0.16)
    const base = top
      .clone()
      .addScaledVector(topT, -0.15 - 0.85 * age)
      .add(new Vector3(Math.cos(az), 0, Math.sin(az)).multiplyScalar(0.1 + 0.08 * age))
    buildFrond(leafB, stream(SEED, `palms/${plan.id}/f${i}`), L, {
      base,
      az,
      elev,
      length,
      droop: (lerp(28, 105, age) + jDroop * 14) * DEG,
      twist: (jTw < 0.5 ? -1 : 1) * lerp(10, 55, age) * DEG,
      yawDrift: (jYaw - 0.5) * 16 * DEG,
      age,
      dead: false,
      stiff: 1,
      H,
      fph,
      ground: null,
      bake: BAKE_TIP,
      crownTop,
      comb: true,
      tint,
      rachisCol: golden ? RACHIS.golden : null,
    })
    if (level === 'high' || i % 3 === 2) yield
  }

  // 垂れた枯れ葉 2〜4 枚（幹に沿って下がる）
  const dr = stream(SEED, `palms/${plan.id}/dead`)
  const nDead = 2 + Math.floor(dr() * 3)
  for (let i = 0; i < nDead; i++) {
    const az = dr() * Math.PI * 2
    const dBack = dr()
    const el = dr()
    const lenJ = dr()
    const fph = dr()
    const base = top
      .clone()
      .addScaledVector(topT, -1.0 - dBack * 0.3)
      .add(new Vector3(Math.cos(az), 0, Math.sin(az)).multiplyScalar(0.18))
    buildFrond(leafB, stream(SEED, `palms/${plan.id}/d${i}`), L, {
      base,
      az,
      elev: (-74 - el * 12) * DEG,
      length: (4.2 + lenJ * 0.6) * plan.frondScale,
      droop: 8 * DEG,
      twist: 30 * DEG,
      yawDrift: 0,
      age: 1,
      dead: true,
      stiff: 1.8,
      H,
      fph,
      ground: null,
      bake: 0,
      crownTop,
      comb: false,
      tint,
      rachisCol: null,
    })
  }
  yield

  // 巻いた若い葉（槍の葉、仰角 85°）
  {
    const sr = stream(SEED, `palms/${plan.id}/spear`)
    const az = sr() * Math.PI * 2
    const el = (84 + sr() * 3) * DEG
    const len = (1.5 + sr() * 0.5) * plan.frondScale
    const d = new Vector3(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)).add(topT.clone().multiplyScalar(0.3)).normalize()
    const pts: Vector3[] = []
    const n = level === 'vlow' ? 2 : 5
    for (let k = 0; k <= n; k++) pts.push(top.clone().addScaledVector(topT, -0.1).addScaledVector(d, (len * k) / n))
    const radii = pts.map((_, k) => lerp(0.04, 0.006, Math.pow(k / n, 0.8)) * plan.frondScale)
    tube(leafB, pts, polyTangents(pts), radii, {
      radial: Math.max(3, Math.min(6, L.rachisRadial || 3)),
      colAt: (f) => scaleRGB(SPEAR, lerp(0.8, 1.05, f)),
      aoAt: (f) => lerp(0.55, 1, f),
      sAt: (f) => f * 0.6,
      wind: { fx: Math.cos(az), fz: Math.sin(az), stiff: 0.35, H, fph: sr(), lph: 0.5 },
      vScale: 1,
      uFixed: 0.3,
      widen: true,
    })
  }

  // 葉鞘の繊維の靴（樹冠の付け根）
  {
    const pts: Vector3[] = []
    const radii: number[] = []
    for (let i = 0; i <= 6; i++) {
      const f = i / 6
      pts.push(top.clone().addScaledVector(topT, -1.15 + f * 1.25))
      radii.push(plan.radius * (1.15 + 0.75 * Math.sin(Math.PI * Math.min(1, f * 1.1))))
    }
    tube(trunkB, pts, pts.map(() => topT.clone()), radii, {
      radial: L.radial,
      colAt: (f) => scaleRGB(BOOT, lerp(0.7, 1.1, f)),
      aoAt: (f) => lerp(0.7, 0.5, f),
      sAt: () => 0,
      wind: { ...NO_WIND, H },
      vScale: 3,
      part: 2,
    })
  }

  // ヤシの実の房（葉腋に 3〜5 房 × 5〜12 個）と果梗
  if (L.nut) {
    const nr = stream(SEED, `palms/${plan.id}/nuts`)
    const tmpl = nutTemplate(L.nut[0], L.nut[1])
    const nBunch = 3 + Math.floor(nr() * 3)
    for (let b = 0; b < nBunch; b++) {
      const bAge = (b + nr() * 0.5) / nBunch
      const az = nr() * Math.PI * 2
      const hd = new Vector3(Math.cos(az), 0, Math.sin(az))
      const ctr = top
        .clone()
        .addScaledVector(topT, -0.35 - 0.6 * bAge)
        .addScaledVector(hd, 0.32 + 0.1 * bAge)
        .add(new Vector3(0, -0.15, 0))
      const n = 5 + Math.floor(nr() * 8)
      const sc = lerp(0.55, 1.05, smooth(0, 0.5, bAge))
      const fph = nr()
      const wind: WindAttr = { fx: hd.x, fz: hd.z, stiff: 0.2, H, fph, lph: 0 }
      // 果梗: 樹冠の軸から房の中心へ弓なりに
      const a0 = top.clone().addScaledVector(topT, -0.3 - 0.6 * bAge).addScaledVector(hd, plan.radius * 1.1)
      const pPts: Vector3[] = []
      for (let k = 0; k <= 4; k++) {
        const f = k / 4
        pPts.push(a0.clone().lerp(ctr, f).add(new Vector3(0, 0.12 * Math.sin(Math.PI * f), 0)).addScaledVector(hd, 0.04 * Math.sin(Math.PI * f)))
      }
      tube(trunkB, pPts, polyTangents(pPts), pPts.map((_, k) => lerp(0.03, 0.017, k / 4)), {
        radial: level === 'high' ? 6 : 4,
        colAt: () => (golden ? PEDUNCLE.golden : PEDUNCLE.green),
        aoAt: () => 0.6,
        sAt: () => 0.02,
        wind,
        vScale: 2,
        part: 4,
      })
      for (let k = 0; k < n; k++) {
        const a = k * 2.39996 + nr() * 0.3
        const rr = 0.09 + 0.1 * Math.sqrt(k / n)
        const c = ctr
          .clone()
          .addScaledVector(hd, 0.05)
          .add(new Vector3(Math.cos(a) * rr, -0.05 - 0.22 * (k / n), Math.sin(a) * rr))
        const axis = c.clone().sub(ctr).add(new Vector3(0, -0.25, 0)).normalize()
        let col: RGB = golden ? NUT.golden : mixRGB(NUT.green, NUT.green2, smooth(0.4, 1, bAge))
        const ripe = nr()
        const shade = nr()
        const sz = nr()
        if (bAge > 0.85 && ripe < 0.5) col = NUT.ripe
        col = scaleRGB(col, 0.85 + shade * 0.3)
        addNut(trunkB, tmpl, c, axis, sc * (0.9 + sz * 0.2), col, 0.62, wind)
        // 小穂の枝（high だけ）: 房の中心から実の付け根へ
        if (L.flowers && level === 'high') {
          const tip = c.clone().addScaledVector(axis, -0.12 * sc)
          const sp = [ctr.clone(), ctr.clone().lerp(tip, 0.5).add(new Vector3(0, 0.03, 0)), tip]
          tube(trunkB, sp, polyTangents(sp), [0.007, 0.006, 0.005], {
            radial: 3,
            colAt: () => (golden ? PEDUNCLE.golden : PEDUNCLE.green),
            aoAt: () => 0.62,
            sAt: () => 0.03,
            wind,
            vScale: 2,
            part: 4,
          })
        }
      }
    }
  }

  // 仏炎苞（木質の舟形）と花の小穂
  if (L.flowers) {
    const fr = stream(SEED, `palms/${plan.id}/flower`)
    const az = fr() * Math.PI * 2
    const hd = new Vector3(Math.cos(az), 0, Math.sin(az))
    const pts: Vector3[] = []
    const radii: number[] = []
    const q = top.clone().addScaledVector(topT, -0.2).addScaledVector(hd, 0.2)
    for (let i = 0; i <= 6; i++) {
      const f = i / 6
      const pitch = lerp(40, -50, f) * DEG
      const d = hd.clone().multiplyScalar(Math.cos(pitch)).setY(Math.sin(pitch))
      pts.push(q.clone())
      radii.push(0.055 * Math.sin(Math.PI * Math.min(0.95, 0.12 + f)))
      q.addScaledVector(d, 0.75 / 6)
    }
    const wind: WindAttr = { fx: hd.x, fz: hd.z, stiff: 0.3, H, fph: fr(), lph: 0 }
    tube(trunkB, pts, polyTangents(pts), radii, { radial: 6, colAt: () => SPATHE, aoAt: () => 0.65, sAt: () => 0.1, wind, vScale: 3, flatten: 0.6, part: 4 })
    const root = pts[2]
    for (let k = 0; k < 18; k++) {
      const a = fr() * Math.PI * 2
      const dy = fr()
      const d0 = hd
        .clone()
        .multiplyScalar(0.8)
        .add(new Vector3(Math.cos(a) * 0.5, -0.4 - dy * 0.6, Math.sin(a) * 0.5))
        .normalize()
      const sp = [root.clone()]
      for (let i = 1; i <= 3; i++) {
        const d = d0.clone().add(new Vector3(0, -0.25 * i, 0)).normalize()
        sp.push(sp[i - 1].clone().addScaledVector(d, 0.13))
      }
      tube(trunkB, sp, polyTangents(sp), [0.006, 0.0055, 0.005, 0.004], {
        radial: 3,
        colAt: () => SPIKELET,
        aoAt: () => 0.75,
        sAt: (f) => 0.1 + 0.2 * f,
        wind,
        vScale: 3,
        part: 5,
      })
    }
  }
  yield
  out.trunk = trunkB.geometry()
  out.leaves = leafB.geometry()
  out.triangles = trunkB.triangles + leafB.triangles
}

// ---------------------------------------------------------------- 幼木・芽・落ちた葉・浸食崖の根

export interface ExtrasInput {
  plans: readonly PalmPlan[]
  juveniles: ReadonlyArray<{ id: string; x: number; z: number }>
  sprouts: ReadonlyArray<{ id: string; x: number; z: number; yaw: number }>
  /** 表示のメッシュの高さ（meshHeightAt） */
  ground: (x: number, z: number) => number
  /** 汀線からの距離（m、陸が正） */
  shore: (x: number, z: number) => number
  scarpPoints: ReadonlyArray<readonly [number, number, number]>
  tier: 'high' | 'low'
}

export interface ExtrasOutput {
  /** 幼木の葉鞘・芽の殻・浸食崖の根（幹の材質） */
  trunk: BufferGeometry | null
  /** 幼木と芽の葉（葉の材質） */
  leaves: BufferGeometry | null
  /** 落ちた葉（葉の材質の polygonOffset 版） */
  fallen: BufferGeometry | null
  triangles: number
  counts: { juveniles: number; sprouts: number; fallen: number; scarpRoots: number }
}

export function* buildExtras(inp: ExtrasInput, out: ExtrasOutput): Generator<void, void, void> {
  const high = inp.tier === 'high'
  const trunkB = new Buf('trunk')
  const leafB = new Buf('leaf')
  const fallenB = new Buf('leaf')
  const juvL: LevelParams = { ...LEVELS.medium, leaflets: high ? 44 : 22, leafSegs: high ? 3 : 2, widthMul: high ? 1.1 : 1.8, rachisRadial: high ? 5 : 3, rachisSegs: high ? 12 : 6 }
  const fallL: LevelParams = { ...LEVELS.medium, leaflets: high ? 40 : 18, leafSegs: 2, widthMul: high ? 1.3 : 2.4, rachisRadial: 4, rachisSegs: high ? 12 : 6 }
  const tint: Tint = { dh: 0, ks: 1, kl: 1 }

  // 幼木 J（幹無し、8〜12 枚の 2〜3 m の葉）
  for (const j of inp.juveniles) {
    const r = stream(SEED, `palms/${j.id}`)
    const gy = inp.ground(j.x, j.z)
    const base = new Vector3(j.x, gy + 0.18, j.z)
    // 葉鞘の束（砂に 0.2 m 埋める）
    const pts = [new Vector3(j.x, gy - 0.2, j.z), new Vector3(j.x, gy + 0.05, j.z), new Vector3(j.x, gy + 0.3, j.z), new Vector3(j.x, gy + 0.5, j.z)]
    tube(trunkB, pts, polyTangents(pts), [0.12, 0.11, 0.08, 0.05], {
      radial: high ? 10 : 6,
      colAt: (f) => scaleRGB(mixRGB(BOOT, hex('#7b7a3c'), f), 1.05),
      aoAt: () => 0.7,
      sAt: () => 0,
      wind: NO_WIND,
      vScale: 3,
      part: 2,
    })
    const n = 8 + Math.floor(r() * 5)
    const az0 = r() * Math.PI * 2
    for (let i = 0; i < n; i++) {
      const age = i / (n - 1)
      const az = az0 + i * 137.5 * DEG + (r() - 0.5) * 12 * DEG
      const length = (2.0 + r() * 1.0) * (age < 0.15 ? 0.75 : 1)
      buildFrond(leafB, stream(SEED, `palms/${j.id}/f${i}`), juvL, {
        base: base.clone().add(new Vector3(Math.cos(az) * 0.05, 0.1 * (1 - age), Math.sin(az) * 0.05)),
        az,
        elev: (lerp(74, 22, Math.pow(age, 0.9)) + (r() - 0.5) * 8) * DEG,
        length,
        droop: (lerp(22, 80, age) + r() * 12) * DEG,
        twist: (r() < 0.5 ? -1 : 1) * lerp(8, 40, age) * DEG,
        yawDrift: (r() - 0.5) * 14 * DEG,
        age: age * 0.85,
        dead: false,
        stiff: 0.6,
        H: 0,
        fph: r(),
        ground: null,
        bake: BAKE_TIP * 0.5,
        crownTop: base,
        comb: true,
        tint,
        rachisCol: null,
      })
      if (i % 3 === 2) yield
    }
    yield
  }

  // 芽を出した実 S（殻を 35 % 砂に埋め、2 裂の帯の葉を 2〜4 枚）
  const huskT = nutTemplate(high ? 10 : 6, high ? 8 : 4)
  for (const sp of inp.sprouts) {
    const r = stream(SEED, `palms/${sp.id}`)
    const gy = inp.ground(sp.x, sp.z)
    const ax = new Vector3(Math.cos(sp.yaw), 0.15, Math.sin(sp.yaw)).normalize()
    const sc = 1.25
    const c = new Vector3(sp.x, gy + 0.105 * sc * 0.3, sp.z)
    addNut(trunkB, huskT, c, ax, sc, scaleRGB(hex('#7d5f3e'), 0.9 + r() * 0.2), 0.85, NO_WIND, 2)
    // 葉は殻の付け根の端（とがっていない側）から出る
    const root = c.clone().addScaledVector(ax, -0.13 * sc).add(new Vector3(0, 0.08, 0))
    const nLeaf = 2 + Math.floor(r() * 3)
    for (let k = 0; k < nLeaf; k++) {
      const az = r() * Math.PI * 2
      const h = 0.45 + r() * 0.45
      const lean = (10 + r() * 25) * DEG
      const width = 0.07 + r() * 0.05
      const col = jitterHSL(hex('#7f9a35'), (r() - 0.5) * 0.02, 1, 0.9 + r() * 0.2)
      const wind: WindAttr = { fx: Math.cos(az), fz: Math.sin(az), stiff: 0.5, H: 0, fph: r(), lph: r() }
      // 中心線: 上へ伸び、先で外へ倒れる
      const segs = high ? 8 : 5
      const center: Vector3[] = []
      const tdir: Vector3[] = []
      for (let i = 0; i <= segs; i++) {
        const f = i / segs
        const tilt = lean + f * f * 45 * DEG
        const d = new Vector3(Math.cos(az) * Math.sin(tilt), Math.cos(tilt), Math.sin(az) * Math.sin(tilt))
        tdir.push(d)
        center.push(i === 0 ? root.clone() : center[i - 1].clone().addScaledVector(tdir[i - 1], h / segs))
      }
      const side = new Vector3(-Math.sin(az), 0, Math.cos(az))
      const split = Math.round(segs * 0.55)
      // 3 列（左の縁・中肋・右の縁）、split から先は 2 つの裂片に分かれる
      const rows: number[][] = []
      for (let i = 0; i <= segs; i++) {
        const f = i / segs
        const wHalf = (width / 2) * Math.sin(Math.PI * Math.min(1, 0.25 + f * 0.9)) + 0.004
        const n = new Vector3().crossVectors(side, tdir[i]).normalize()
        const gap = i > split ? ((i - split) / (segs - split)) * wHalf * 0.6 : 0
        const c = center[i]
        const mk = (lat: number, u: number, nOff: number, latSign: number, hw: number) => {
          const pos = c.clone().addScaledVector(side, lat)
          const nrm = n.clone().addScaledVector(side, nOff).normalize()
          return leafB.vertV(pos, nrm, u, f, col, 0.85, f, Math.abs(u - 0.5) * 2, wind, side.x * latSign, 0, side.z * latSign, hw)
        }
        const l = mk(-wHalf - gap, 0, -0.45, -1, wHalf)
        const ml = mk(-gap, 0.5, 0, 0, 0)
        const mr = i > split ? mk(gap, 0.5, 0, 0, 0) : ml
        const rr2 = mk(wHalf + gap, 1, 0.45, 1, wHalf)
        rows.push([l, ml, mr, rr2])
      }
      // row = [左, 中(左裂片), 中(右裂片), 右]
      for (let i = 0; i < segs; i++) {
        const a = rows[i]
        const b = rows[i + 1]
        leafB.quad(a[0], a[1], b[0], b[1])
        leafB.quad(a[2], a[3], b[2], b[3])
      }
    }
    yield
  }

  // 落ちた葉（樹冠の真下、主役 1〜2 枚・背景 1 枚。low ティアは主役 1 枚だけ）
  let fallenCount = 0
  for (const p of inp.plans) {
    const r = stream(SEED, `palms/${p.id}/fallen`)
    const n = p.background ? (high ? 1 : 0) : high ? 1 + Math.floor(r() * 2) : 1
    for (let i = 0; i < n; i++) {
      const a = r() * Math.PI * 2
      const rad = (0.15 + 0.55 * r()) * p.crown.r
      let x = p.crown.x + Math.cos(a) * rad
      let z = p.crown.z + Math.sin(a) * rad
      // 遡上の届く所（汀線から 5 m 未満）には置かない: 根元の方へ寄せる
      for (let k = 0; k < 10 && inp.shore(x, z) < 5; k++) {
        x = lerp(x, p.x, 0.25)
        z = lerp(z, p.z, 0.25)
      }
      const az = r() * Math.PI * 2
      const length = (3.8 + r() * 1.0) * p.frondScale
      const dead = r() < 0.7
      // 葉の付け根を (x, z) に置き、そこから az へ伸ばす
      const bx = x - (Math.cos(az) * length) / 2
      const bz = z - (Math.sin(az) * length) / 2
      buildFrond(fallenB, stream(SEED, `palms/${p.id}/fallen${i}`), fallL, {
        base: new Vector3(bx, inp.ground(bx, bz), bz),
        az,
        elev: 0,
        length,
        droop: 0,
        twist: (r() - 0.5) * 60 * DEG,
        yawDrift: (r() - 0.5) * 30 * DEG,
        age: 1,
        dead,
        stiff: 0,
        H: 0,
        fph: r(),
        ground: inp.ground,
        bake: 0,
        crownTop: null,
        comb: false,
        tint,
        rachisCol: dead ? null : RACHIS.old,
      })
      fallenCount++
      yield
    }
  }
  yield

  // 浸食崖の根（20〜40 本）。崖の上の縁の点のうち、ヤシの根元に近い所ほど多く
  const rr = stream(SEED, 'palms/scarpRoots')
  const roots: Array<{ x: number; z: number }> = inp.plans.map((p) => ({ x: p.x, z: p.z }))
  let scarpCount = 0
  const step = 0.05
  for (const [x, z, yTop] of inp.scarpPoints) {
    let near = Infinity
    for (const q of roots) near = Math.min(near, Math.hypot(q.x - x, q.z - z))
    const want = near < 9 ? 1 + Math.floor(rr() * 2) : rr() < 0.35 ? 1 : 0
    // 海の向き（汀線までの距離が減る向き）
    const e = 0.5
    const gx = inp.shore(x + e, z) - inp.shore(x - e, z)
    const gz = inp.shore(x, z + e) - inp.shore(x, z - e)
    const gl = Math.hypot(gx, gz) || 1
    const nx = -gx / gl
    const nz = -gz / gl
    // 崖の断面を海側へたどる
    const prof: number[] = []
    for (let t = 0; t <= 1.6; t += step) prof.push(inp.ground(x + nx * t, z + nz * t))
    const yT = Math.max(yTop, prof[0])
    let footI = prof.length - 1
    for (let i = 2; i < prof.length; i++) {
      if (prof[i - 1] - prof[i] < 0.012) {
        footI = i - 1
        break
      }
    }
    const yF = prof[footI]
    const hScarp = yT - yF
    if (hScarp < 0.12) continue
    for (let k = 0; k < want && scarpCount < 40; k++) {
      const along = (rr() - 0.5) * 1.1
      const tx = -nz
      const tz = nx
      const hf = 0.12 + rr() * 0.55
      const yE = yT - hf * hScarp
      let iE = 0
      while (iE < footI && prof[iE] > yE) iE++
      const sx = x + tx * along
      const sz = z + tz * along
      const at = (t: number, y: number) => new Vector3(sx + nx * t, y, sz + nz * t)
      const tE = iE * step
      const tF = footI * step + 0.05 + rr() * 0.35
      const rad = 0.003 + rr() * 0.0025
      const pIn = at(Math.max(0, tE - 0.3), yE + 0.06)
      const pE = at(tE + 0.015, yE)
      const sag = 0.04 + rr() * 0.08
      const pM = at((tE + tF) / 2 + sag, (yE + inp.ground(sx + nx * tF, sz + nz * tF)) / 2 + 0.02)
      const pF = at(tF, inp.ground(sx + nx * tF, sz + nz * tF) + rad)
      const pOut = at(tF + 0.08, inp.ground(sx + nx * (tF + 0.08), sz + nz * (tF + 0.08)) - 0.05)
      const ctl = [pIn, pE, pM, pF, pOut]
      const pts: Vector3[] = []
      const seg = high ? 10 : 6
      for (let i = 0; i <= seg; i++) {
        const f = (i / seg) * (ctl.length - 1)
        const i0 = Math.min(ctl.length - 2, Math.floor(f))
        const t = f - i0
        const P0 = ctl[Math.max(0, i0 - 1)]
        const P1 = ctl[i0]
        const P2 = ctl[i0 + 1]
        const P3 = ctl[Math.min(ctl.length - 1, i0 + 2)]
        const t2 = t * t
        const t3 = t2 * t
        const v = new Vector3()
        for (const key of ['x', 'y', 'z'] as const) {
          v[key] = 0.5 * (2 * P1[key] + (-P0[key] + P2[key]) * t + (2 * P0[key] - 5 * P1[key] + 4 * P2[key] - P3[key]) * t2 + (-P0[key] + 3 * P1[key] - 3 * P2[key] + P3[key]) * t3)
        }
        // 崖の面の中へ入らない（両端の埋まる所を除く）
        const fi = i / seg
        if (fi > 0.2 && fi < 0.85) v.y = Math.max(v.y, inp.ground(v.x, v.z) + rad * 1.2)
        pts.push(v)
      }
      const col = scaleRGB(mixRGB(ROOT, hex('#5d4330'), rr()), 0.85 + rr() * 0.25)
      tube(trunkB, pts, polyTangents(pts), pts.map((_, i) => rad * lerp(1.2, 0.8, i / seg)), {
        radial: high ? 4 : 3,
        colAt: () => col,
        aoAt: () => 0.75,
        sAt: () => 0,
        wind: NO_WIND,
        vScale: 2,
        part: 1,
      })
      scarpCount++
    }
    yield
  }
  yield
  out.trunk = trunkB.count > 0 ? trunkB.geometry(0.2) : null
  out.leaves = leafB.count > 0 ? leafB.geometry(0.5) : null
  out.fallen = fallenB.count > 0 ? fallenB.geometry(0.1) : null
  out.triangles = trunkB.triangles + leafB.triangles + fallenB.triangles
  out.counts = { juveniles: inp.juveniles.length, sprouts: inp.sprouts.length, fallen: fallenCount, scarpRoots: scarpCount }
}

// ---------------------------------------------------------------- 代理のメッシュ

/** 影だけの代理（low ティア）: 幹と葉の low の段を、position・normal・aWind・aFrond だけで 1 つにまとめる */
export function mergeShadowProxy(trunk: BufferGeometry, leaves: BufferGeometry): BufferGeometry {
  const parts = [trunk, leaves]
  let nv = 0
  let ni = 0
  for (const g of parts) {
    nv += g.getAttribute('position').count
    ni += g.getIndex()?.count ?? 0
  }
  const pos = new Float32Array(nv * 3)
  const nor = new Int8Array(nv * 3)
  const wind = new Uint8Array(nv * 4)
  const frond = new Int8Array(nv * 4)
  const idx = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni)
  let vo = 0
  let io = 0
  for (const g of parts) {
    const n = g.getAttribute('position').count
    pos.set(g.getAttribute('position').array as Float32Array, vo * 3)
    nor.set(g.getAttribute('normal').array as Int8Array, vo * 3)
    wind.set(g.getAttribute('aWind').array as Uint8Array, vo * 4)
    frond.set(g.getAttribute('aFrond').array as Int8Array, vo * 4)
    const gi = g.getIndex()
    if (gi) for (let i = 0; i < gi.count; i++) idx[io++] = gi.getX(i) + vo
    vo += n
  }
  const out = new BufferGeometry()
  out.setAttribute('position', new BufferAttribute(pos, 3))
  out.setAttribute('normal', new BufferAttribute(nor, 3, true))
  out.setAttribute('aWind', new BufferAttribute(wind, 4, true))
  out.setAttribute('aFrond', new BufferAttribute(frond, 4, true))
  out.setIndex(new BufferAttribute(idx, 1))
  out.computeBoundingSphere()
  if (out.boundingSphere) out.boundingSphere.radius += 1.5
  return out
}
