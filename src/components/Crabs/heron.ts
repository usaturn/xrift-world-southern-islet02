/**
 * クロサギ（Egretta sacra、黒色型、全長 58 cm）の形と骨の姿勢（Spec §5.F）。
 *
 * 形: 1 つの BufferGeometry（約 1.5k 三角形）。頂点ごとに骨の番号（aBone）を持ち、骨の局所の座標で置く。
 * 骨の行列（uniform mat4 uHeronBones[15]）を頂点シェーダーで掛ける（剛体の部品なので重みは 1）。
 * 影は customDepthMaterial に同じ差し込みを入れて落とす。
 *
 * 骨: 0 体 / 1〜3 首 / 4 頭と嘴 / 5〜7 左の脛・跗蹠・足 / 8〜10 右 / 11・12 左の翼（腕・手）/ 13・14 右。
 * 色: 灰黒の羽（少し青み）、喉の白い筋、黄褐色の嘴（上嘴は暗い）、黄緑の脚、黄色い虹彩。
 */
import { BufferGeometry, Float32BufferAttribute, BufferAttribute, Matrix4, Vector3 } from 'three'

export const HERON_BONES = 15

type V3 = [number, number, number]

class HB {
  pos: number[] = []
  col: number[] = []
  part: number[] = []
  bone: number[] = []
  idx: number[] = []
  v(p: V3, c: V3, part: [number, number, number, number], bone: number): number {
    this.pos.push(p[0], p[1], p[2])
    this.col.push(Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255))
    this.part.push(...part)
    this.bone.push(bone)
    return this.pos.length / 3 - 1
  }
  build(): BufferGeometry {
    const g = new BufferGeometry()
    g.setAttribute('position', new Float32BufferAttribute(this.pos, 3))
    g.setAttribute('color', new BufferAttribute(new Uint8Array(this.col), 3, true))
    g.setAttribute('aPart', new Float32BufferAttribute(this.part, 4))
    g.setAttribute('aBone', new Float32BufferAttribute(this.bone, 1))
    g.setIndex(this.idx)
    g.computeVertexNormals()
    g.computeBoundingSphere()
    return g
  }
}

interface Section {
  c: V3
  /** 断面の 2 つの軸の半径 */
  rx: number
  ry: number
  col: V3 | ((a: number) => V3)
}

/**
 * 軸 axis（'z' か 'y'）に沿って並べた楕円の断面をつなぐ。axis = 'z' の断面は x・y の楕円、'y' は x・z の楕円。
 */
/** 遠い形（lod 1）で断面の角の数に掛ける割合 */
let RES = 1

function loft(b: HB, bone: number, axis: 'y' | 'z', secs: Section[], sidesFull: number, part: [number, number, number, number], caps = true): void {
  const sides = Math.max(3, Math.round(sidesFull * RES))
  const rows: number[][] = []
  for (const s of secs) {
    const row: number[] = []
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      const p: V3 = axis === 'z' ? [s.c[0] + ca * s.rx, s.c[1] + sa * s.ry, s.c[2]] : [s.c[0] + ca * s.rx, s.c[1], s.c[2] + sa * s.ry]
      const col = typeof s.col === 'function' ? s.col(a) : s.col
      row.push(b.v(p, col, part, bone))
    }
    rows.push(row)
  }
  for (let k = 0; k < rows.length - 1; k++) {
    for (let i = 0; i < sides; i++) {
      const i1 = (i + 1) % sides
      // 外向きの面（法線が外）になる巻き
      if (axis === 'z') b.idx.push(rows[k][i], rows[k][i1], rows[k + 1][i1], rows[k][i], rows[k + 1][i1], rows[k + 1][i])
      else b.idx.push(rows[k][i], rows[k + 1][i], rows[k + 1][i1], rows[k][i], rows[k + 1][i1], rows[k][i1])
    }
  }
  if (caps) {
    const f = secs[0]
    const l = secs[secs.length - 1]
    const c0 = b.v(f.c, typeof f.col === 'function' ? f.col(0) : f.col, part, bone)
    const c1 = b.v(l.c, typeof l.col === 'function' ? l.col(0) : l.col, part, bone)
    for (let i = 0; i < sides; i++) {
      const i1 = (i + 1) % sides
      if (axis === 'z') {
        b.idx.push(c0, rows[0][i1], rows[0][i])
        b.idx.push(c1, rows[rows.length - 1][i], rows[rows.length - 1][i1])
      } else {
        b.idx.push(c0, rows[0][i], rows[0][i1])
        b.idx.push(c1, rows[rows.length - 1][i1], rows[rows.length - 1][i])
      }
    }
  }
}

const lin = (r: number, g: number, b: number): V3 => [r ** (1 / 2.2), g ** (1 / 2.2), b ** (1 / 2.2)]
const PLUM = lin(0.045, 0.05, 0.058)
const PLUM_D = lin(0.03, 0.033, 0.04)
const THROAT = lin(0.55, 0.55, 0.52)
const BILL_U = lin(0.12, 0.09, 0.05)
const BILL_L = lin(0.42, 0.33, 0.12)
const LEG = lin(0.3, 0.3, 0.09)
const IRIS = lin(0.7, 0.55, 0.05)

// aPart: (粗さ, AO, 模様, 艶)。模様 20 = 羽、21 = 嘴、22 = 脚、23 = 目、24 = 風切羽
const P_BODY: [number, number, number, number] = [0.72, 1, 20, 0.15]
const P_BILL: [number, number, number, number] = [0.42, 1, 21, 0]
const P_LEG: [number, number, number, number] = [0.5, 1, 22, 0]
const P_EYE: [number, number, number, number] = [0.15, 1, 23, 0]
const P_WING: [number, number, number, number] = [0.7, 1, 24, 0.1]

/** 翼の 1 枚（右は +X、左は −X へ伸ばす）。前縁が +Z、後縁が −Z。手は先に 5 本の指（初列風切）の切れ込み */
function wing(b: HB, bone: number, side: number, span: number, chord0: number, chord1: number, hand: boolean): void {
  const NU = RES < 1 ? (hand ? 4 : 2) : hand ? 7 : 4
  const rowsTop: number[][] = []
  const rowsBot: number[][] = []
  for (let i = 0; i <= NU; i++) {
    const u = i / NU
    const x = side * span * u
    const chord = chord0 + (chord1 - chord0) * u
    const lead = 0.03 * (1 - u * 0.6)
    const top: number[] = []
    const bot: number[] = []
    const NV = RES < 1 ? 2 : 3
    for (let j = 0; j <= NV; j++) {
      const v = j / NV
      let z = lead - chord * v
      // 初列風切の切れ込み
      if (hand && j === NV) z += 0.025 * Math.max(0, u - 0.35) * (0.5 + 0.5 * Math.cos(u * Math.PI * 2 * 4.5))
      const th = 0.006 * (1 - v) * (1 - 0.5 * u)
      const c = v > 0.6 ? PLUM_D : PLUM
      top.push(b.v([x, th, z], c, P_WING, bone))
      bot.push(b.v([x, -th * 0.5, z], c, P_WING, bone))
    }
    rowsTop.push(top)
    rowsBot.push(bot)
  }
  const NV = RES < 1 ? 2 : 3
  for (let i = 0; i < NU; i++) {
    for (let j = 0; j < NV; j++) {
      const a = rowsTop[i][j]
      const bb = rowsTop[i + 1][j]
      const c = rowsTop[i + 1][j + 1]
      const d = rowsTop[i][j + 1]
      if (side > 0) b.idx.push(a, d, c, a, c, bb)
      else b.idx.push(a, bb, c, a, c, d)
      const a2 = rowsBot[i][j]
      const b2 = rowsBot[i + 1][j]
      const c2 = rowsBot[i + 1][j + 1]
      const d2 = rowsBot[i][j + 1]
      if (side > 0) b.idx.push(a2, b2, c2, a2, c2, d2)
      else b.idx.push(a2, d2, c2, a2, c2, b2)
    }
  }
}

export const HERON_DIM = {
  neckBase: [0, 0.03, 0.085] as V3,
  neckLen: [0.07, 0.07, 0.065],
  hip: [0.024, -0.03, 0.012] as V3,
  tibia: 0.11,
  tarsus: 0.095,
  shoulder: [0.036, 0.034, 0.06] as V3,
  innerSpan: 0.23,
  outerSpan: 0.26,
}

/** lod 0 は近く（約 1.1k 三角形）、1 は 12 m より遠く（約 0.5k） */
export function makeHeronGeometry(lod: 0 | 1 = 0): BufferGeometry {
  RES = lod === 0 ? 1 : 0.6
  const b = new HB()
  // 体（Z に沿う）。背は平ら、胸は丸く、尾へ細る
  const body: Array<[number, number, number, number]> = [
    // z, y, rx, ry
    [-0.17, 0.004, 0.008, 0.003],
    [-0.14, 0.006, 0.022, 0.008],
    [-0.1, 0.006, 0.036, 0.022],
    [-0.05, 0.002, 0.046, 0.04],
    [0.0, 0.0, 0.05, 0.05],
    [0.045, 0.004, 0.046, 0.05],
    [0.08, 0.016, 0.034, 0.04],
    [0.1, 0.03, 0.02, 0.022],
  ]
  loft(
    b,
    0,
    'z',
    body.map(([z, y, rx, ry]) => ({ c: [0, y, z] as V3, rx, ry, col: (a: number) => (Math.sin(a) > 0.2 ? PLUM_D : PLUM) })),
    10,
    P_BODY,
  )
  // 首（3 節、+Y に沿う）。喉の白い筋は前（+Z）の側
  const r0 = [0.017, 0.014, 0.012, 0.011]
  for (let s = 0; s < 3; s++) {
    const L = HERON_DIM.neckLen[s]
    loft(
      b,
      1 + s,
      'y',
      [0, 0.5, 1].map((t) => ({
        c: [0, L * t * 1.08 - 0.003, 0] as V3,
        rx: r0[s] + (r0[s + 1] - r0[s]) * t,
        ry: (r0[s] + (r0[s + 1] - r0[s]) * t) * 1.08,
        col: (a: number) => (s === 2 && Math.sin(a) > 0.75 ? THROAT : PLUM),
      })),
      7,
      P_BODY,
      false,
    )
  }
  // 頭（卵形、+Z が前）と嘴
  const head: Array<[number, number, number]> = [
    [-0.022, 0.006, 0.008],
    [-0.012, 0.013, 0.015],
    [0.0, 0.014, 0.017],
    [0.012, 0.011, 0.013],
    [0.022, 0.006, 0.008],
  ]
  loft(
    b,
    4,
    'z',
    head.map(([z, rx, ry]) => ({ c: [0, 0.004, z] as V3, rx, ry, col: (a: number) => (Math.sin(a) < -0.6 && z > 0 ? THROAT : PLUM) })),
    8,
    P_BODY,
  )
  // 嘴: 付け根 z 0.018 → 先 0.105。上嘴は暗く、下嘴は黄褐
  loft(
    b,
    4,
    'z',
    [
      { z: 0.016, r: 0.0055, h: 0.0065 },
      { z: 0.04, r: 0.0042, h: 0.005 },
      { z: 0.07, r: 0.0028, h: 0.0034 },
      { z: 0.095, r: 0.0013, h: 0.0016 },
      { z: 0.106, r: 0.0002, h: 0.0002 },
    ].map((s) => ({ c: [0, 0.0, s.z] as V3, rx: s.r, ry: s.h, col: (a: number) => (Math.sin(a) > -0.1 ? BILL_U : BILL_L) })),
    6,
    P_BILL,
  )
  // 目（黄色い虹彩）。遠い形では省く
  for (const sx of lod === 0 ? [-1, 1] : []) {
    loft(
      b,
      4,
      'y',
      [
        { c: [sx * 0.0125, -0.0022, 0.006] as V3, rx: 0.0005, ry: 0.0005, col: IRIS },
        { c: [sx * 0.0135, 0.0, 0.006] as V3, rx: 0.0032, ry: 0.0032, col: IRIS },
        { c: [sx * 0.0125, 0.0022, 0.006] as V3, rx: 0.0005, ry: 0.0005, col: IRIS },
      ],
      6,
      P_EYE,
    )
  }
  // 脚: 脛（上 4 cm は羽、下は裸）・跗蹠・指
  for (let side = 0; side < 2; side++) {
    const bt = 5 + side * 3
    loft(
      b,
      bt,
      'y',
      [
        { c: [0, 0.01, 0] as V3, rx: 0.014, ry: 0.016, col: PLUM },
        { c: [0, -0.035, 0] as V3, rx: 0.009, ry: 0.01, col: PLUM },
        { c: [0, -0.045, 0] as V3, rx: 0.0042, ry: 0.0045, col: LEG },
        { c: [0, -HERON_DIM.tibia, 0] as V3, rx: 0.0034, ry: 0.0038, col: LEG },
      ],
      6,
      P_LEG,
    )
    loft(
      b,
      bt + 1,
      'y',
      [
        { c: [0, 0.003, 0] as V3, rx: 0.0042, ry: 0.0042, col: LEG },
        { c: [0, -HERON_DIM.tarsus * 0.5, 0] as V3, rx: 0.003, ry: 0.0034, col: LEG },
        { c: [0, -HERON_DIM.tarsus, 0] as V3, rx: 0.0032, ry: 0.0032, col: LEG },
      ],
      5,
      P_LEG,
    )
    // 指 3 本（前、±38°）と後ろ指。足の局所の地面 y = 0
    const toes: Array<[number, number]> = [
      [0, 0.058],
      [0.66, 0.05],
      [-0.66, 0.048],
      [Math.PI, 0.026],
    ]
    for (const [a, L] of toes) {
      const dx = Math.sin(a)
      const dz = Math.cos(a)
      loft(
        b,
        bt + 2,
        'z',
        [0, 0.5, 1].map((t) => ({ c: [dx * L * t, 0.0018 + 0.001 * (1 - t), dz * L * t] as V3, rx: 0.0019 - 0.0008 * t, ry: 0.0017 - 0.0008 * t, col: LEG })),
        4,
        P_LEG,
      )
    }
  }
  // 翼
  wing(b, 11, -1, HERON_DIM.innerSpan, 0.17, 0.15, false)
  wing(b, 12, -1, HERON_DIM.outerSpan, 0.15, 0.08, true)
  wing(b, 13, 1, HERON_DIM.innerSpan, 0.17, 0.15, false)
  wing(b, 14, 1, HERON_DIM.outerSpan, 0.15, 0.08, true)
  RES = 1
  return b.build()
}

/** 世界の行列を骨の配列へ（列優先の 16 要素） */
export function boneMatrix(out: Matrix4, x: Vector3, y: Vector3, z: Vector3, p: Vector3, sx = 1, sy = 1, sz = 1): Matrix4 {
  return out.set(x.x * sx, y.x * sy, z.x * sz, p.x, x.y * sx, y.y * sy, z.y * sz, p.y, x.z * sx, y.z * sy, z.z * sz, p.z, 0, 0, 0, 1)
}
