/**
 * 種ごとの寸法と色（Spec §5.F）。寸法は基準の大きさ（ref）の実寸（m）で書き、個体の大きさの比で拡大する。
 * 体の局所の座標: +X 右、+Y 上、+Z 前（目の側）。原点は甲の赤道の中心（スナガニ・イワガニ）。
 *
 * - スナガニ（Ocypode ceratophthalma）: 甲幅 4.8 cm、脚を広げて 12 cm、体の中心は地面から 2.2 cm（脚で高く立つ）。
 *   research/props/proto/crab.js の表を基に、脚 1・4 を短くした。
 * - イワガニ（Grapsus）: 甲幅 6.5 cm、平たく四角い甲、脚は長く平たい。体は低い（1.4 cm）。
 * - オカヤドカリ（Coenobita）: 殻の高さ 3.6 cm を基準。見える歩脚 2 対、左の大きなはさみ、長い触角。
 */

export type V3 = [number, number, number]

export interface LegDef {
  /** 付け根（体の局所、m） */
  hip: V3
  /** 休むときの足先の位置（体の局所の x, z。地面の上） */
  rest: [number, number]
  /** 長節・腕節＋前節・指節の長さ（m） */
  L1: number
  L2: number
  L3: number
  /** 幅（脚の面の中の半径、m）。z の向きの厚さは × flat */
  w1: number
  w2: number
  w3: number
}

export interface ChelaDef {
  shoulder: V3
  /** 食べないときの手首（体の局所） */
  wrist: V3
  /** 口元の手首 */
  mouth: V3
  /** 地面をつまむ手首 */
  pick: V3
  L1: number
  L2: number
  w: number
  /** はさみの長さ（小さい側） */
  len: number
}

export interface EyeDef {
  base: V3
  /** 目の長さ（形の 1.0 の長さ。角はその先 0.3） */
  len: number
}

export interface SpeciesDef {
  /** 0 スナガニ、1 ヤドカリ、2 イワガニ */
  kind: 0 | 1 | 2
  ref: number
  bodyH: number
  /** 甲（幅 1 の形）の拡大（x, y, z、× 個体の幅） */
  carapace: V3
  legs: LegDef[]
  chela: ChelaDef
  /** 大きい側のはさみの倍率 */
  major: number
  eye: EyeDef
  /** 振り出す脚の持ち上げ（m） */
  stepH: number
  flat: number
  /** sRGB の色: 甲・脚・指節・はさみ・眼柄 */
  colors: { carapace: V3; leg: V3; dactyl: V3; claw: V3; eye: V3 }
}

const lin = (r: number, g: number, b: number): V3 => [r ** (1 / 2.2), g ** (1 / 2.2), b ** (1 / 2.2)]

const ghostLegs = (): LegDef[] => {
  const hz = [0.009, 0.002, -0.006, -0.013]
  const rx = [0.054, 0.064, 0.062, 0.05]
  const rz = [0.034, 0.013, -0.013, -0.032]
  const L1 = [0.025, 0.029, 0.029, 0.024]
  const L2 = [0.023, 0.026, 0.026, 0.022]
  const out: LegDef[] = []
  for (let i = 0; i < 4; i++) {
    out.push({ hip: [0.019, -0.006, hz[i]], rest: [rx[i], rz[i]], L1: L1[i], L2: L2[i], L3: 0.011, w1: 0.0031, w2: 0.0022, w3: 0.0012 })
  }
  return out
}

export const GHOST: SpeciesDef = {
  kind: 0,
  ref: 0.048,
  bodyH: 0.021,
  carapace: [1, 1, 1],
  legs: ghostLegs(),
  chela: {
    shoulder: [0.012, -0.008, 0.015],
    wrist: [0.01, -0.014, 0.03],
    mouth: [0.004, -0.009, 0.027],
    pick: [0.01, -0.02, 0.031],
    L1: 0.013,
    L2: 0.009,
    w: 0.0022,
    len: 0.016,
  },
  major: 1.35,
  eye: { base: [0.0115, 0.007, 0.017], len: 0.0135 },
  stepH: 0.006,
  flat: 0.45,
  // 甲 (0.42, 0.38, 0.28)、はさみ (0.75, 0.68, 0.55) は線形の反射率
  colors: {
    carapace: lin(0.42, 0.38, 0.28),
    leg: lin(0.5, 0.45, 0.34),
    dactyl: lin(0.42, 0.35, 0.25),
    claw: lin(0.75, 0.68, 0.55),
    eye: lin(0.5, 0.46, 0.36),
  },
}

const rockLegs = (): LegDef[] => {
  const hz = [0.014, 0.005, -0.006, -0.016]
  const rx = [0.068, 0.08, 0.078, 0.064]
  const rz = [0.05, 0.02, -0.02, -0.048]
  const out: LegDef[] = []
  for (let i = 0; i < 4; i++) {
    out.push({ hip: [0.027, -0.003, hz[i]], rest: [rx[i], rz[i]], L1: 0.036, L2: 0.033, L3: 0.011, w1: 0.0034, w2: 0.0024, w3: 0.0012 })
  }
  return out
}

export const ROCK: SpeciesDef = {
  kind: 2,
  ref: 0.065,
  bodyH: 0.013,
  carapace: [1, 0.62, 1.15],
  legs: rockLegs(),
  chela: {
    shoulder: [0.017, -0.004, 0.024],
    wrist: [0.012, -0.008, 0.038],
    mouth: [0.005, -0.005, 0.034],
    pick: [0.016, -0.013, 0.044],
    L1: 0.014,
    L2: 0.01,
    w: 0.0028,
    len: 0.016,
  },
  major: 1.0,
  eye: { base: [0.022, 0.006, 0.03], len: 0.008 },
  stepH: 0.006,
  flat: 0.38,
  colors: {
    carapace: lin(0.06, 0.07, 0.035),
    leg: lin(0.09, 0.07, 0.04),
    dactyl: lin(0.06, 0.04, 0.025),
    claw: lin(0.35, 0.08, 0.05),
    eye: lin(0.08, 0.07, 0.05),
  },
}

/** オカヤドカリ。座標は殻の局所（殻口 +Z、殻頂 +Y、殻の高さ 1 を 1 として）ではなく、体の局所（m、殻の高さ 3.6 cm 基準） */
const hermitLegs = (): LegDef[] => {
  // 見える歩脚 2 対（第 2・第 3 胸脚）
  return [
    // オカヤドカリの歩脚は太く短い（クモのように細長く見せない）
    { hip: [0.006, -0.002, 0.004], rest: [0.027, 0.029], L1: 0.017, L2: 0.019, L3: 0.008, w1: 0.0031, w2: 0.0026, w3: 0.0015 },
    { hip: [0.006, -0.003, -0.001], rest: [0.031, 0.007], L1: 0.019, L2: 0.02, L3: 0.008, w1: 0.0031, w2: 0.0026, w3: 0.0015 },
  ]
}

export const HERMIT: SpeciesDef = {
  kind: 1,
  ref: 0.036,
  bodyH: 0.012,
  carapace: [0.42, 0.62, 0.66],
  legs: hermitLegs(),
  chela: {
    shoulder: [0.005, -0.002, 0.007],
    wrist: [0.006, -0.006, 0.016],
    mouth: [0.002, -0.003, 0.014],
    pick: [0.007, -0.01, 0.022],
    L1: 0.008,
    L2: 0.006,
    w: 0.002,
    len: 0.009,
  },
  major: 1.7,
  eye: { base: [0.0035, 0.004, 0.011], len: 0.009 },
  stepH: 0.004,
  flat: 0.6,
  colors: {
    carapace: lin(0.32, 0.12, 0.07),
    leg: lin(0.45, 0.13, 0.06),
    dactyl: lin(0.1, 0.05, 0.04),
    claw: lin(0.3, 0.1, 0.25),
    eye: lin(0.4, 0.15, 0.08),
  },
}

/** ヤドカリの脚の色（橙赤・紫） */
export const HERMIT_LEG_COLORS: readonly V3[] = [lin(0.45, 0.13, 0.06), lin(0.2, 0.08, 0.2)]
export const HERMIT_CLAW_COLORS: readonly V3[] = [lin(0.38, 0.12, 0.1), lin(0.24, 0.09, 0.26)]
