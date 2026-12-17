/**
 * 小物の形の部品と、部品を 1 つの BufferGeometry にまとめる道具（Spec §5.G）。
 *
 * Part は 1 個の物の局所の形（位置・法線・模様の座標・縁の印・頂点色・小分類）。Merger は部品を世界座標へ置いて
 * 足し、物ごとの属性（aGround・aItem・aHole）を頂点へ写す。描画は材質ごとに 1 回。
 */
import { BufferAttribute, BufferGeometry, Matrix3, Matrix4, Quaternion, Vector3 } from 'three'
import type { IslandField } from '../../world/islandField'

export interface Part {
  pos: number[]
  nrm: number[]
  /** 模様の座標 */
  pat: number[]
  /** (縁の印, 凸の度合い) */
  edge: number[]
  /** 線形の頂点色 */
  col: number[]
  /** 部品の中の小分類（材質の分岐に使う） */
  sub: number[]
  idx: number[]
}

export function newPart(): Part {
  return { pos: [], nrm: [], pat: [], edge: [], col: [], sub: [], idx: [] }
}

/** 頂点を 1 つ足して番号を返す */
export function vert(p: Part, x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number, sub = 0, col: readonly number[] = [1, 1, 1], edge: readonly number[] = [0, 0]): number {
  const i = p.pos.length / 3
  p.pos.push(x, y, z)
  const l = Math.hypot(nx, ny, nz) || 1
  p.nrm.push(nx / l, ny / l, nz / l)
  p.pat.push(u, v)
  p.edge.push(edge[0], edge[1])
  p.col.push(col[0], col[1], col[2])
  p.sub.push(sub)
  return i
}

/** 部品を別の部品へ足す（変換 m を掛ける） */
export function appendPart(dst: Part, src: Part, m?: Matrix4): void {
  const base = dst.pos.length / 3
  const v = new Vector3()
  const n = new Vector3()
  const nm = m ? new Matrix3().getNormalMatrix(m) : null
  for (let i = 0; i < src.pos.length / 3; i++) {
    v.set(src.pos[i * 3], src.pos[i * 3 + 1], src.pos[i * 3 + 2])
    n.set(src.nrm[i * 3], src.nrm[i * 3 + 1], src.nrm[i * 3 + 2])
    if (m && nm) {
      v.applyMatrix4(m)
      n.applyMatrix3(nm).normalize()
    }
    dst.pos.push(v.x, v.y, v.z)
    dst.nrm.push(n.x, n.y, n.z)
  }
  dst.pat.push(...src.pat)
  dst.edge.push(...src.edge)
  dst.col.push(...src.col)
  dst.sub.push(...src.sub)
  for (const k of src.idx) dst.idx.push(k + base)
}

/**
 * 格子の面（u × v）。f(u, v) が局所の位置を返す。法線は格子の差（closedU なら u を巻く）。
 * flip で巻きの向きを反転（裏返し）する。
 */
export function gridSurface(
  p: Part,
  nu: number,
  nv: number,
  closedU: boolean,
  f: (u: number, v: number) => [number, number, number],
  opts: { sub?: number; col?: (u: number, v: number) => readonly number[]; pat?: (u: number, v: number) => [number, number]; flip?: boolean; edge?: (u: number, v: number) => readonly number[] } = {},
): void {
  const W = nu + 1
  const H = nv + 1
  const P: Array<[number, number, number]> = []
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) P.push(f(closedU && i === nu ? 0 : i / nu, j / nv))
  const base = p.pos.length / 3
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      let i0 = i - 1
      let i1 = i + 1
      if (closedU) {
        if (i0 < 0) i0 = nu - 1
        if (i1 > nu) i1 = 1
      } else {
        i0 = Math.max(0, i0)
        i1 = Math.min(nu, i1)
      }
      const j0 = Math.max(0, j - 1)
      const j1 = Math.min(nv, j + 1)
      const a = P[j * W + i1]
      const b = P[j * W + i0]
      let c = P[j1 * W + i]
      let d = P[j0 * W + i]
      let du = [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
      let dv = [c[0] - d[0], c[1] - d[1], c[2] - d[2]]
      if (Math.hypot(du[0], du[1], du[2]) < 1e-10) {
        // 縮んだ行（極）: 1 つ内側の行の差を使う
        const jj = j === 0 ? 1 : nv - 1
        const a2 = P[jj * W + i1]
        const b2 = P[jj * W + i0]
        du = [a2[0] - b2[0], a2[1] - b2[1], a2[2] - b2[2]]
      }
      if (Math.hypot(dv[0], dv[1], dv[2]) < 1e-10) {
        c = P[Math.min(nv, j + 1) * W + i]
        d = P[Math.max(0, j - 1) * W + i]
        dv = [c[0] - d[0] + 1e-9, c[1] - d[1], c[2] - d[2]]
      }
      let nx = du[1] * dv[2] - du[2] * dv[1]
      let ny = du[2] * dv[0] - du[0] * dv[2]
      let nz = du[0] * dv[1] - du[1] * dv[0]
      if (opts.flip) {
        nx = -nx
        ny = -ny
        nz = -nz
      }
      const u = i / nu
      const v = j / nv
      const q = P[j * W + i]
      const pt = opts.pat ? opts.pat(u, v) : [u, v]
      vert(p, q[0], q[1], q[2], nx, ny, nz, pt[0], pt[1], opts.sub ?? 0, opts.col ? opts.col(u, v) : [1, 1, 1], opts.edge ? opts.edge(u, v) : [0, 0])
    }
  }
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const a = base + j * W + i
      const b = a + 1
      const c = a + W
      const d = c + 1
      if (opts.flip) p.idx.push(a, c, b, b, c, d)
      else p.idx.push(a, b, c, b, d, c)
    }
  }
}

/**
 * 管（中心線 path、半径 radius(t)、断面 nr 角）。両端に蓋を付ける。u は周、v は長さ（m）。
 * 断面の向きは平行移動の枠（ねじれない）。
 */
export function tube(
  p: Part,
  path: ReadonlyArray<readonly [number, number, number]>,
  radius: (t: number, a: number) => number,
  nr: number,
  opts: { sub?: number; col?: readonly number[]; caps?: boolean; capSub?: number } = {},
): void {
  const n = path.length
  const T: Vector3[] = []
  for (let i = 0; i < n; i++) {
    const a = new Vector3(...path[Math.max(0, i - 1)])
    const b = new Vector3(...path[Math.min(n - 1, i + 1)])
    T.push(b.sub(a).normalize())
  }
  // 平行移動の枠
  const N: Vector3[] = []
  const B: Vector3[] = []
  const up = Math.abs(T[0].y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(1, 0, 0)
  N.push(new Vector3().crossVectors(T[0], up).normalize())
  B.push(new Vector3().crossVectors(T[0], N[0]).normalize())
  const q = new Quaternion()
  for (let i = 1; i < n; i++) {
    q.setFromUnitVectors(T[i - 1], T[i])
    N.push(N[i - 1].clone().applyQuaternion(q).normalize())
    B.push(new Vector3().crossVectors(T[i], N[i]).normalize())
  }
  let len = 0
  const L: number[] = [0]
  for (let i = 1; i < n; i++) {
    len += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1], path[i][2] - path[i - 1][2])
    L.push(len)
  }
  const base = p.pos.length / 3
  const col = opts.col ?? [1, 1, 1]
  for (let i = 0; i < n; i++) {
    const t = n > 1 ? i / (n - 1) : 0
    for (let k = 0; k <= nr; k++) {
      const a = ((k % nr) / nr) * Math.PI * 2
      const r = radius(t, a)
      const cx = Math.cos(a)
      const sy = Math.sin(a)
      const nx = N[i].x * cx + B[i].x * sy
      const ny = N[i].y * cx + B[i].y * sy
      const nz = N[i].z * cx + B[i].z * sy
      vert(p, path[i][0] + nx * r, path[i][1] + ny * r, path[i][2] + nz * r, nx, ny, nz, (k / nr) * 2 * Math.PI * r, L[i], opts.sub ?? 0, col)
    }
  }
  for (let i = 0; i < n - 1; i++) {
    for (let k = 0; k < nr; k++) {
      const a = base + i * (nr + 1) + k
      const b = a + 1
      const c = a + nr + 1
      const d = c + 1
      p.idx.push(a, c, b, b, c, d)
    }
  }
  if (opts.caps !== false) {
    for (const end of [0, n - 1]) {
      const sgn = end === 0 ? -1 : 1
      const cx = path[end][0]
      const cy = path[end][1]
      const cz = path[end][2]
      const t = T[end]
      const c0 = vert(p, cx + t.x * sgn * 0.0005, cy + t.y * sgn * 0.0005, cz + t.z * sgn * 0.0005, t.x * sgn, t.y * sgn, t.z * sgn, 0, L[end], opts.capSub ?? opts.sub ?? 0, col, [1, 0])
      const ring = base + end * (nr + 1)
      const rb = p.pos.length / 3
      for (let k = 0; k <= nr; k++) {
        const s = ring + k
        vert(p, p.pos[s * 3], p.pos[s * 3 + 1], p.pos[s * 3 + 2], t.x * sgn, t.y * sgn, t.z * sgn, p.pat[s * 2], L[end], opts.capSub ?? opts.sub ?? 0, col, [1, 0])
      }
      for (let k = 0; k < nr; k++) {
        if (sgn > 0) p.idx.push(c0, rb + k, rb + k + 1)
        else p.idx.push(c0, rb + k + 1, rb + k)
      }
    }
  }
}

/** 物の大きさの情報 */
export interface Bounds {
  minY: number
  maxY: number
  /** 境界の箱の対角線 */
  diag: number
}

export function boundsOf(pos: ArrayLike<number>, from = 0, to = pos.length / 3): Bounds {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (let i = from; i < to; i++) {
    const x = pos[i * 3]
    const y = pos[i * 3 + 1]
    const z = pos[i * 3 + 2]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  return { minY, maxY, diag: Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) }
}

// ---------------------------------------------------------------- 置き方

const tmpV = new Vector3()
const tmpN = new Vector3()
const tmpQ = new Quaternion()
const UP = new Vector3(0, 1, 0)

/**
 * 局所の形を世界へ置く変換: 安静の姿勢 rest → yaw → 地面の法線へ傾ける（tiltToGround の割合）→ (x, ?, z)。
 * y は settle で決める。
 */
export function placementMatrix(field: IslandField, x: number, z: number, yaw: number, scale: number | Vector3, rest: Quaternion | null, tiltToGround: number, out: Matrix4): Matrix4 {
  const q = new Quaternion()
  if (rest) q.copy(rest)
  tmpQ.setFromAxisAngle(UP, yaw)
  q.premultiply(tmpQ)
  if (tiltToGround > 0) {
    field.meshNormalAt(x, z, tmpN)
    tmpQ.setFromUnitVectors(UP, tmpN)
    tmpQ.slerp(new Quaternion(), 1 - tiltToGround)
    q.premultiply(tmpQ)
  }
  const s = typeof scale === 'number' ? new Vector3(scale, scale, scale) : scale
  return out.compose(new Vector3(x, 0, z), q, s)
}

/**
 * 世界へ置いた頂点（pos の [from, to)）を、最も低い点が地面から −bury の深さになるよう下げる。
 * bury は m。戻り値は下げた量（y に足した値）と、最も低い点の地面からの差（下げた後）。
 */
export function settle(field: IslandField, pos: Float32Array | number[], from: number, to: number, bury: number): { dy: number; gap: number } {
  let minGap = Infinity
  for (let i = from; i < to; i++) {
    const x = pos[i * 3]
    const z = pos[i * 3 + 2]
    const g = pos[i * 3 + 1] - field.meshHeightAt(x, z)
    if (g < minGap) minGap = g
  }
  const dy = -minGap - bury
  for (let i = from; i < to; i++) pos[i * 3 + 1] += dy
  return { dy, gap: -bury }
}

/** 局所の頂点を行列で世界へ移す（out は位置・法線の配列に追記） */
export function transformInto(src: Part, m: Matrix4, outPos: number[], outNrm: number[]): void {
  const nm = new Matrix3().getNormalMatrix(m)
  for (let i = 0; i < src.pos.length / 3; i++) {
    tmpV.set(src.pos[i * 3], src.pos[i * 3 + 1], src.pos[i * 3 + 2]).applyMatrix4(m)
    tmpN.set(src.nrm[i * 3], src.nrm[i * 3 + 1], src.nrm[i * 3 + 2]).applyMatrix3(nm).normalize()
    outPos.push(tmpV.x, tmpV.y, tmpV.z)
    outNrm.push(tmpN.x, tmpN.y, tmpN.z)
  }
}

// ---------------------------------------------------------------- まとめる

/** 物ごとの属性 */
export interface ItemAttrs {
  /** (地面の高さ, Tas, E, 砂の高さ) */
  ground: readonly [number, number, number, number]
  /** 材質ごとの意味（模様・種・状態・白化など） */
  item: readonly [number, number, number, number]
  /** 穿孔 (中心 x, y, z, 半径)。無ければ半径 0 */
  hole?: readonly [number, number, number, number]
}

/** 置いた物の記録（接地の検査と接触の影） */
export interface PlacedRecord {
  label: string
  /** まとめた配列の中の頂点の範囲 */
  from: number
  to: number
  x: number
  z: number
  /** 物の半径・地面からの高さ（接触の影） */
  r: number
  h: number
}

export class Merger {
  pos: number[] = []
  nrm: number[] = []
  pat: number[] = []
  edge: number[] = []
  col: number[] = []
  sub: number[] = []
  ground: number[] = []
  item: number[] = []
  hole: number[] = []
  idx: number[] = []
  records: PlacedRecord[] = []

  get vertexCount(): number {
    return this.pos.length / 3
  }

  /**
   * 局所の部品を行列 m で世界へ置き、地面へ沈めて足す。buryFrac は置いた姿勢の高さに対する埋める割合。
   * 戻り値は記録（頂点の範囲を含む）。
   */
  add(field: IslandField, part: Part, m: Matrix4, buryFrac: number, attrs: (from: number, to: number) => ItemAttrs, label: string, x: number, z: number, r: number): PlacedRecord {
    const from = this.vertexCount
    transformInto(part, m, this.pos, this.nrm)
    const to = this.vertexCount
    // 埋める深さは置いた姿勢の高さの割合
    const bb = boundsOf(this.pos, from, to)
    settle(field, this.pos, from, to, buryFrac * (bb.maxY - bb.minY))
    return this.finish(field, part, from, to, attrs, label, x, z, r)
  }

  /** 部品を行列 m で置いたときに、最も低い点を地面から −buryFrac × 高さ にする y の移動量 */
  static settleDy(field: IslandField, part: Part, m: Matrix4, buryFrac: number): number {
    const pos: number[] = []
    const nrm: number[] = []
    transformInto(part, m, pos, nrm)
    const bb = boundsOf(pos)
    return settle(field, pos, 0, pos.length / 3, buryFrac * (bb.maxY - bb.minY)).dy
  }

  /** 決めた y の移動量 dy で足す（瓶の中の物を瓶と同じ移動で置く） */
  addFixed(field: IslandField, part: Part, m: Matrix4, dy: number, attrs: (from: number, to: number) => ItemAttrs, label: string, x: number, z: number, r: number): PlacedRecord {
    const from = this.vertexCount
    transformInto(part, m, this.pos, this.nrm)
    const to = this.vertexCount
    for (let i = from; i < to; i++) this.pos[i * 3 + 1] += dy
    return this.finish(field, part, from, to, attrs, label, x, z, r)
  }

  /**
   * 地面に沿わせて足す（海藻・ロープ）。局所の y は地面からの高さ。yaw と (x, z) で置き、各頂点の y を
   * meshHeightAt + 局所の y − sink にする。
   */
  addDraped(field: IslandField, part: Part, x: number, z: number, yaw: number, scale: number, sink: number, attrs: (from: number, to: number) => ItemAttrs, label: string, r: number): PlacedRecord {
    const from = this.vertexCount
    const c = Math.cos(yaw)
    const s = Math.sin(yaw)
    const n = new Vector3()
    for (let i = 0; i < part.pos.length / 3; i++) {
      const lx = part.pos[i * 3] * scale
      const ly = part.pos[i * 3 + 1] * scale
      const lz = part.pos[i * 3 + 2] * scale
      const wx = x + lx * c + lz * s
      const wz = z - lx * s + lz * c
      this.pos.push(wx, field.meshHeightAt(wx, wz) + ly - sink, wz)
      const nx = part.nrm[i * 3]
      const ny = part.nrm[i * 3 + 1]
      const nz = part.nrm[i * 3 + 2]
      n.set(nx * c + nz * s, ny, -nx * s + nz * c).normalize()
      this.nrm.push(n.x, n.y, n.z)
    }
    const to = this.vertexCount
    return this.finish(field, part, from, to, attrs, label, x, z, r)
  }

  private finish(field: IslandField, part: Part, from: number, to: number, attrs: (from: number, to: number) => ItemAttrs, label: string, x: number, z: number, r: number): PlacedRecord {
    const b = boundsOf(this.pos, from, to)
    const a = attrs(from, to)
    for (let i = 0; i < to - from; i++) {
      this.ground.push(a.ground[0], a.ground[1], a.ground[2], a.ground[3])
      this.item.push(a.item[0], a.item[1], a.item[2], a.item[3])
      const h = a.hole ?? [0, 0, 0, 0]
      this.hole.push(h[0], h[1], h[2], h[3])
    }
    this.pat.push(...part.pat)
    this.edge.push(...part.edge)
    this.col.push(...part.col)
    this.sub.push(...part.sub)
    for (const k of part.idx) this.idx.push(k + from)
    const rec: PlacedRecord = { label, from, to, x, z, r, h: Math.max(0, b.maxY - field.meshHeightAt(x, z)) }
    this.records.push(rec)
    return rec
  }

  /** BufferGeometry にする（use は使う属性の名前） */
  build(use: { edge?: boolean; col?: boolean; sub?: boolean; hole?: boolean }): BufferGeometry {
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(new Float32Array(this.pos), 3))
    g.setAttribute('normal', new BufferAttribute(new Float32Array(this.nrm), 3))
    g.setAttribute('aPat', new BufferAttribute(new Float32Array(this.pat), 2))
    g.setAttribute('aGround', new BufferAttribute(new Float32Array(this.ground), 4))
    g.setAttribute('aItem', new BufferAttribute(new Float32Array(this.item), 4))
    if (use.edge) g.setAttribute('aEdge', new BufferAttribute(new Float32Array(this.edge), 2))
    if (use.col) g.setAttribute('color', new BufferAttribute(new Float32Array(this.col), 3))
    if (use.sub) g.setAttribute('aSub', new BufferAttribute(new Float32Array(this.sub), 1))
    if (use.hole) g.setAttribute('aHole', new BufferAttribute(new Float32Array(this.hole), 4))
    const n = this.vertexCount
    g.setIndex(new BufferAttribute(n > 65535 ? new Uint32Array(this.idx) : new Uint16Array(this.idx), 1))
    g.computeBoundingBox()
    g.computeBoundingSphere()
    return g
  }

  /** 接地の検査用: 物ごとの頂点を、地面からの差の小さい順に並べた位置の配列 */
  probePositions(field: IslandField, rec: PlacedRecord): Float32Array {
    const n = rec.to - rec.from
    const order: Array<[number, number]> = []
    for (let i = 0; i < n; i++) {
      const k = (rec.from + i) * 3
      order.push([this.pos[k + 1] - field.meshHeightAt(this.pos[k], this.pos[k + 2]), k])
    }
    order.sort((a, b) => a[0] - b[0])
    const out = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      const k = order[i][1]
      out[i * 3] = this.pos[k]
      out[i * 3 + 1] = this.pos[k + 1]
      out[i * 3 + 2] = this.pos[k + 2]
    }
    return out
  }
}
