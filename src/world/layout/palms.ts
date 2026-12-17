/**
 * ヤシの配置（Spec §3.4・§5.E）。E が持つ。純粋な計算だけ（three を使わない）なので、D（groundMask の腐植・風下・木陰）、
 * G（根元の砂のスカート・地面のヤシの実）、H（低木の配置）が場のベイクを待たずに読める。
 *
 * - 主役のヤシ P01〜P12 と若木 Y01 は §3.4 の表のまま。背景のヤシ B01〜（最大 30 本、入るだけ。今の配置で 28 本）は
 *   stream(SEED, 'palms/bg') の最良候補法のポアソン円板（5〜7.5 m 間隔、d ≥ 16、主役から 4.5 m 以上、スポーンの通路
 *   x ∈ [−4, 6]・d < 20 を避ける）。Spec §3.4 の 20 本・6〜9 m では d ≥ 16 の内陸（約 1900 m²）が 10 m 余りの間隔に
 *   しかならず、V09 で樹冠が閉じない（樹冠の高さで内陸の 37 %）ので、間隔を詰めて本数を増やし、葉を長くした（54 %）。
 * - 傾きの向き「自動」は normalize(0.7·seaward + 0.3·awayFromCluster) を ±20° 回す。seaward は汀線までの距離の
 *   勾配の逆（海の向き）、awayFromCluster は 12 m 以内のほかのヤシの重心から離れる向き。
 * - 幹は 3 次ベジェの弓なりの曲線（根元は 0.45 m 砂に埋める）。制御点をここで決め、Palms の生成器が同じ値を使う
 *   （樹冠の中心・根元の点・当たりが見た目と一致する）。
 * - 樹冠の中心と半径は、生成器の葉の作り方（長さ・仰角・垂れ）から求めた水平の広がりの近似。
 */
import { SEED } from '../constants'
import { height, shoreParam } from '../islandField'
import { stream, type Rng } from '../rng'
import { OUTCROP, SPAWN_CORRIDOR_X, TIDE_POOL } from './core'

export type PalmRole = 'groupA' | 'postcard' | 'groupB' | 'west' | 'spit' | 'north' | 'eastInland' | 'center' | 'young' | 'background'

export interface PalmSpec {
  id: string
  x: number
  z: number
  /** 高さ H（m）。樹冠の付け根の、根元の地面からの鉛直の高さ */
  height: number
  /** 傾き（度）。根元から樹冠の付け根への線と鉛直の角度 */
  tiltDeg: number
  /** 傾きの向き（単位ベクトル (x, z)）か 'auto' */
  tiltDir: 'auto' | readonly [number, number]
  role: PalmRole
}

/** §3.4 の主役のヤシと若木 */
export const PALMS: readonly PalmSpec[] = [
  { id: 'P01', x: -6.0, z: -14.0, height: 11.0, tiltDeg: 12, tiltDir: 'auto', role: 'groupA' },
  { id: 'P02', x: -3.4, z: -11.6, height: 9.5, tiltDeg: 16, tiltDir: 'auto', role: 'groupA' },
  { id: 'P03', x: -8.8, z: -10.8, height: 8.0, tiltDeg: 9, tiltDir: 'auto', role: 'groupA' },
  { id: 'P04', x: 12.0, z: -19.0, height: 8.5, tiltDeg: 44, tiltDir: [-0.3, -0.95], role: 'postcard' },
  { id: 'P05', x: 17.5, z: -9.0, height: 10.0, tiltDeg: 14, tiltDir: 'auto', role: 'groupB' },
  { id: 'P06', x: 23.0, z: -12.5, height: 7.2, tiltDeg: 22, tiltDir: 'auto', role: 'groupB' },
  { id: 'P07', x: -22.0, z: -8.5, height: 9.0, tiltDeg: 18, tiltDir: 'auto', role: 'west' },
  { id: 'P08', x: -38.0, z: 2.0, height: 15.0, tiltDeg: 26, tiltDir: 'auto', role: 'spit' },
  { id: 'P09', x: -8.0, z: 21.0, height: 9.8, tiltDeg: 15, tiltDir: 'auto', role: 'north' },
  { id: 'P10', x: 7.0, z: 23.5, height: 8.8, tiltDeg: 30, tiltDir: 'auto', role: 'north' },
  { id: 'P11', x: 30.0, z: 10.0, height: 14.5, tiltDeg: 10, tiltDir: 'auto', role: 'eastInland' },
  { id: 'P12', x: 0.0, z: 4.0, height: 16.0, tiltDeg: 6, tiltDir: 'auto', role: 'center' },
  { id: 'Y01', x: -14.0, z: -17.5, height: 4.5, tiltDeg: 8, tiltDir: 'auto', role: 'young' },
]

/** 幹の無い幼木 J01〜J03 */
export const JUVENILES: ReadonlyArray<{ id: string; x: number; z: number }> = [
  { id: 'J01', x: 4.5, z: -9.0 },
  { id: 'J02', x: -17.0, z: -4.0 },
  { id: 'J03', x: 21.0, z: 4.0 },
]

/** 芽を出したヤシの実 S01〜S03 を置く樹冠（その真下付近） */
export const SPROUT_UNDER: readonly string[] = ['P01', 'P05', 'P09']

/** 背景のヤシ B01〜 の決まり（stream(SEED, 'palms/bg') の最良候補法のポアソン円板で作る。count は上限） */
export const BACKGROUND_RULE = {
  count: 30,
  minD: 16,
  spacing: [5, 7.5] as const,
  height: [9, 18] as const,
  tallCount: 6,
  tallHeight: [14, 18] as const,
  tiltDeg: [4, 20] as const,
  /** 背景の林の葉の長さの倍率（林の中で光を求めて伸びた古い木。葉 5.2〜5.9 m） */
  frondScale: [1.04, 1.18] as const,
  minDistToHero: 4.5,
  corridorX: SPAWN_CORRIDOR_X,
  corridorMaxD: 20,
} as const

/** 幹と葉の作り方の、ヤシごとに決まる値（生成器と当たりが使う） */
export interface PalmPlan extends PalmSpec {
  /** 0 から始まる通し番号（主役 13 本、背景の順） */
  index: number
  background: boolean
  /** 傾きの向き（解いた後の単位ベクトル (x, z)） */
  dir: readonly [number, number]
  /** 根元の地面の高さ（解析関数 height） */
  groundY: number
  /** 胸の高さの幹の半径（m） */
  radius: number
  /** 葉の長さの倍率 */
  frondScale: number
  /** 生きた葉の枚数（28〜30） */
  frondCount: number
  /** 実の色の系統（1 本だけ金色） */
  variety: 'green' | 'golden'
  /**
   * 幹の 3 次ベジェの制御点（根元の地面の点を原点にした座標、m）。P0 は砂の中（y = −0.45）、P3 は樹冠の付け根
   */
  trunk: readonly [readonly [number, number, number], readonly [number, number, number], readonly [number, number, number], readonly [number, number, number]]
  /** 樹冠の付け根（世界座標） */
  top: readonly [number, number, number]
  /** 樹冠の中心（世界座標）と水平の半径（m） */
  crown: { x: number; y: number; z: number; r: number }
}

const DEG = Math.PI / 180

/** 樹冠の水平の広がり（成熟した葉の長さ 5 m のとき）。生成器の葉の仰角・垂れから求めた平均の届く距離 */
const CROWN_REACH = 3.9

function isOnLand(x: number, z: number, minD: number): boolean {
  return shoreParam(x, z) >= minD
}

function rotate2(v: readonly [number, number], a: number): [number, number] {
  const c = Math.cos(a)
  const s = Math.sin(a)
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c]
}

function norm2(x: number, z: number): [number, number] {
  const l = Math.hypot(x, z)
  return l > 1e-9 ? [x / l, z / l] : [0, 0]
}

/** 海の向き（汀線までの距離が減る向き） */
function seaward(x: number, z: number): [number, number] {
  const e = 1.0
  const gx = shoreParam(x + e, z) - shoreParam(x - e, z)
  const gz = shoreParam(x, z + e) - shoreParam(x, z - e)
  const n = norm2(-gx, -gz)
  return n[0] === 0 && n[1] === 0 ? norm2(x, z) : n
}

// ---------------------------------------------------------------- 背景のヤシ

let BG: PalmSpec[] | null = null

/** 背景のヤシ B01〜（決定的。最初の呼び出しで一度だけ作る） */
export function backgroundPalms(): readonly PalmSpec[] {
  if (BG) return BG
  const R = BACKGROUND_RULE
  const r = stream(SEED, 'palms/bg')
  const fixed: Array<[number, number]> = [...PALMS.map((p) => [p.x, p.z] as [number, number]), ...JUVENILES.map((j) => [j.x, j.z] as [number, number])]
  const placed: Array<{ x: number; z: number; s: number }> = []
  const valid = (x: number, z: number, s: number): boolean => {
    const d = shoreParam(x, z)
    if (d < R.minD) return false
    if (x >= R.corridorX[0] && x <= R.corridorX[1] && d < R.corridorMaxD) return false
    if (Math.hypot(x - OUTCROP.x, z - OUTCROP.z) < OUTCROP.r + 3) return false
    if (Math.hypot(x - TIDE_POOL.x, z - TIDE_POOL.z) < 6) return false
    for (const [fx, fz] of fixed) if (Math.hypot(x - fx, z - fz) < Math.max(R.minDistToHero, s * 0.8)) return false
    for (const q of placed) if (Math.hypot(x - q.x, z - q.z) < Math.max(s, q.s)) return false
    return true
  }
  // 最良候補法: 候補を 16 個引き、既に置いたヤシ（主役を含む）から最も遠いものを採る（樹冠が内陸を均等に覆う）
  let guard = 0
  while (placed.length < R.count && guard < 400) {
    guard++
    let best: { x: number; z: number; s: number; score: number } | null = null
    for (let k = 0; k < 16; k++) {
      const x = -72 + r() * 128
      const z = -30 + r() * 62
      const s = R.spacing[0] + r() * (R.spacing[1] - R.spacing[0])
      if (!valid(x, z, s)) continue
      let near = Infinity
      for (const [fx, fz] of fixed) near = Math.min(near, Math.hypot(x - fx, z - fz))
      for (const q of placed) near = Math.min(near, Math.hypot(x - q.x, z - q.z))
      if (!best || near > best.score) best = { x, z, s, score: near }
    }
    if (best) placed.push({ x: best.x, z: best.z, s: best.s })
  }
  // 高さ: 4 本を 14〜18 m、残りを 9〜14 m。傾き 4〜20°
  const tallIdx = new Set<number>()
  while (tallIdx.size < Math.min(R.tallCount, placed.length)) tallIdx.add(Math.floor(r() * placed.length))
  BG = placed.map((q, i) => {
    const tall = tallIdx.has(i)
    const h = tall ? R.tallHeight[0] + r() * (R.tallHeight[1] - R.tallHeight[0]) : R.height[0] + r() * (R.tallHeight[0] - R.height[0])
    return {
      id: `B${String(i + 1).padStart(2, '0')}`,
      x: Math.round(q.x * 100) / 100,
      z: Math.round(q.z * 100) / 100,
      height: Math.round(h * 10) / 10,
      tiltDeg: Math.round(R.tiltDeg[0] + r() * (R.tiltDeg[1] - R.tiltDeg[0])),
      tiltDir: 'auto' as const,
      role: 'background' as const,
    }
  })
  return BG
}

// ---------------------------------------------------------------- 計画（向き・幹・樹冠）

let PLANS: PalmPlan[] | null = null

function trunkControlPoints(
  r: Rng,
  H: number,
  tiltDeg: number,
  dir: readonly [number, number],
): PalmPlan['trunk'] {
  // 弓なりの曲線: 根元が最も傾き、上の幹は鉛直へ戻る（重力屈性）。L は樹冠の付け根の水平のずれ
  const L = H * Math.tan(tiltDeg * DEG)
  const side: [number, number] = [-dir[1], dir[0]]
  const wob = (r() - 0.5) * 0.12 * H
  const P = (f: number, y: number, sw: number): readonly [number, number, number] => [dir[0] * L * f + side[0] * sw, y, dir[1] * L * f + side[1] * sw]
  return [P(-0.03, -0.45, 0), P(0.42, H * 0.28, wob * 0.5), P(0.82, H * 0.64, wob), P(1, H, 0)]
}

/** 主役・若木・背景のすべてのヤシの計画（決定的。最初の呼び出しで一度だけ作る） */
export function palmPlans(): readonly PalmPlan[] {
  if (PLANS) return PLANS
  const specs: Array<PalmSpec & { background: boolean }> = [
    ...PALMS.map((p) => ({ ...p, background: false })),
    ...backgroundPalms().map((p) => ({ ...p, background: true })),
  ]
  const goldenId = 'P05'
  PLANS = specs.map((p, index) => {
    const r = stream(SEED, `palms/${p.id}/plan`)
    let dir: readonly [number, number]
    if (p.tiltDir === 'auto') {
      const sw = seaward(p.x, p.z)
      let cx = 0
      let cz = 0
      let n = 0
      for (const q of specs) {
        if (q === p) continue
        if (Math.hypot(q.x - p.x, q.z - p.z) < 12) {
          cx += q.x
          cz += q.z
          n++
        }
      }
      const away = n > 0 ? norm2(p.x - cx / n, p.z - cz / n) : ([0, 0] as [number, number])
      const v = norm2(0.7 * sw[0] + 0.3 * away[0], 0.7 * sw[1] + 0.3 * away[1])
      dir = rotate2(v[0] === 0 && v[1] === 0 ? sw : v, (r() * 2 - 1) * 20 * DEG)
    } else {
      dir = norm2(p.tiltDir[0], p.tiltDir[1])
      r()
    }
    const groundY = height(p.x, p.z)
    const young = p.role === 'young'
    const radius = young ? 0.2 : 0.15 + 0.035 * r()
    const fsR = BACKGROUND_RULE.frondScale
    const frondScale = young ? 0.82 : p.background ? fsR[0] + (fsR[1] - fsR[0]) * r() : (0.93 + 0.12 * r()) * (p.height > 13 ? 1.03 : 1)
    const frondCount = 28 + Math.floor(r() * 3)
    const trunk = trunkControlPoints(r, p.height, p.tiltDeg, dir)
    const t3 = trunk[3]
    const top: [number, number, number] = [p.x + t3[0], groundY + t3[1], p.z + t3[2]]
    const crown = { x: top[0], y: top[1] - 0.6 * frondScale, z: top[2], r: CROWN_REACH * frondScale }
    return {
      id: p.id,
      x: p.x,
      z: p.z,
      height: p.height,
      tiltDeg: p.tiltDeg,
      tiltDir: p.tiltDir,
      role: p.role,
      index,
      background: p.background,
      dir,
      groundY,
      radius,
      frondScale,
      frondCount,
      variety: p.id === goldenId ? 'golden' : 'green',
      trunk,
      top,
      crown,
    }
  })
  return PLANS
}

// ---------------------------------------------------------------- ほかの担当が読む形

export interface ResolvedPalm extends PalmSpec {
  /** 傾きの向き（解いた後の単位ベクトル） */
  dir: readonly [number, number]
  /** 樹冠の中心（x, y は世界の高さ, z）と水平の半径 */
  crown: { x: number; y: number; z: number; r: number }
}

/**
 * 樹冠の中心と半径。表（PALMS）か背景のヤシなら palmPlans の値を返す。groundY は互換のための引数で、
 * 計画にあるヤシでは使わない（計画は解析関数 height の根元の高さを使う）。
 */
export function resolvePalm(p: PalmSpec, groundY = 0): ResolvedPalm {
  const plan = palmPlans().find((q) => q.id === p.id)
  if (plan) return { ...p, dir: plan.dir, crown: { ...plan.crown } }
  const l = Math.hypot(p.x, p.z) || 1
  const dir: readonly [number, number] = p.tiltDir === 'auto' ? [p.x / l, p.z / l] : norm2(p.tiltDir[0], p.tiltDir[1])
  const t = (p.tiltDeg * Math.PI) / 180
  const off = p.height * Math.tan(t)
  return { ...p, dir, crown: { x: p.x + dir[0] * off, y: groundY + p.height - 0.6, z: p.z + dir[1] * off, r: CROWN_REACH } }
}

/**
 * 根元の点と半径（G のスカート・D の風下が使う）。主役・若木・背景のヤシと幼木（J）。
 * r は根元の膨らみを含む幹の半径（ヤシは r0·1.7、幼木は葉の付け根の束）
 */
export function palmRoots(): ReadonlyArray<{ id: string; x: number; z: number; r: number }> {
  return [
    ...palmPlans().map((p) => ({ id: p.id, x: p.x, z: p.z, r: Math.round(p.radius * 1.7 * 100) / 100 })),
    ...JUVENILES.map((j) => ({ id: j.id, x: j.x, z: j.z, r: 0.22 })),
  ]
}

/**
 * 樹冠（D の腐植・木陰、G の地面のヤシの実、H が使う）。x・z は樹冠の中心の真下、y は樹冠の中心の世界の高さ、
 * r は水平の半径（m）。幼木は低い小さな樹冠として入れる
 */
export function palmCrowns(): ReadonlyArray<{ id: string; x: number; z: number; y: number; r: number; background: boolean }> {
  return [
    ...palmPlans().map((p) => ({ id: p.id, x: p.crown.x, z: p.crown.z, y: p.crown.y, r: p.crown.r, background: p.background })),
    ...JUVENILES.map((j) => ({ id: j.id, x: j.x, z: j.z, y: height(j.x, j.z) + 1.2, r: 1.8, background: false })),
  ]
}

/** 芽を出した実 S01〜S03 の位置（SPROUT_UNDER の樹冠の真下付近）。x, z と向き（rad） */
export function sproutPoints(): ReadonlyArray<{ id: string; x: number; z: number; yaw: number }> {
  const r = stream(SEED, 'palms/sprouts')
  const plans = palmPlans()
  return SPROUT_UNDER.map((pid, i) => {
    const p = plans.find((q) => q.id === pid)
    const a = r() * Math.PI * 2
    const d = (0.25 + 0.4 * r()) * (p ? p.crown.r : 3)
    const cx = p ? p.crown.x : 0
    const cz = p ? p.crown.z : 0
    return { id: `S0${i + 1}`, x: cx + Math.cos(a) * d, z: cz + Math.sin(a) * d, yaw: r() * Math.PI * 2 }
  })
}

/** 地上の点か（汀線からの距離 minD 以上）。ほかの担当の配置の確認用 */
export function palmLandCheck(x: number, z: number, minD = 0): boolean {
  return isOnLand(x, z, minD)
}
