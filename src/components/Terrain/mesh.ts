/**
 * 地形の表示用メッシュ（Spec §5.A）。
 *
 * - 格子は islandField の meshGrid・meshStepAt と同じ: ±160 m の内の 2 m のブロックのうち、中心が d ≥ −18 のものは
 *   細かい格子（high 0.5 m / low 1 m）、それ以外は中間のセル（high 2 m / low 4 m。low で細かいブロックを含む 4 m の
 *   セルの残りは 2 m）。±160〜±256 m は high 8 m・low 16 m。
 * - 対角線はセルの (i, j) → (i+1, j+1)（meshHeightAt と同じ三角形）。上から見て反時計回り（法線 +Y）。
 * - 段の境目は、粗い側のセルを扇形にして細かい側の辺の頂点を共有する（islandField の cellRing。meshHeightAt と同じ
 *   三角形）。T 字の継ぎ目が無いので割れ目が出ない。Spec のスカート（細かい側の外周を 0.3 m 下げる）は使わない
 *   （±160 m の継ぎ目では両側の辺の高さの差が最大 0.95 m あり、0.3 m では隠せなかった）。
 * - 高さは field.heightAt（±96 m の内は heightHi の双線形、外は解析関数）、法線は中心差分。
 * - 頂点属性: position、normal、aCoast（vec3: Tas, E, sdf、Float32、coastAt の双線形）、
 *   color（仮の材質の色。sRGB で符号化した Uint8、normalized）。UV は持たない。
 * - jobs のキューで約 3 ms ずつ区切って作る（high で約 77k 頂点）。頂点の列は型付き配列で持つ（大きな number[] の
 *   伸長と GC の止まりを避ける）。ティアごとに 1 回だけ作って使い回す。unmount では
 *   GPU の buffer だけを dispose で返す（次に描くときに three が作り直す）。
 */
import { BufferAttribute, BufferGeometry, Color, Float32BufferAttribute, SRGBColorSpace, Uint8BufferAttribute } from 'three'
import { enqueue } from '../../world/jobs'
import { cellRing, MESH, meshGrid, type CoastSample, type IslandField, type MeshGrid } from '../../world/islandField'
import type { QualityTier } from '../../world/quality'

const SAND = new Color('#d8ccb0')
/** 水深の色の段（水深 m、sRGB）。礁嶺（0〜0.5 m）・ラグーン（1.5〜3 m）・礁斜面・外洋が見分けられるように */
const DEPTH_RAMP: ReadonlyArray<readonly [number, Color]> = [
  [0, new Color('#b9e3d2')],
  [0.6, new Color('#7fd0c2')],
  [1.5, new Color('#45b4b0')],
  [3, new Color('#2a8fa8')],
  [8, new Color('#17598a')],
  [20, new Color('#0d3566')],
  [40, new Color('#071d40')],
]
const RUBBLE = new Color('#b8a98c')
const SEAGRASS = new Color('#3f5f45')

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

const tmpC = new Color()

/**
 * 仮の色（sRGB の 0..1）。H > 0 は砂色、H < 0 は水深の段で青くし（汀線は H ∈ [−0.15, 0.05] で砂色から混ぜる）、
 * coastB のサンゴ片・岩（浅い所）と海草を少し混ぜる。
 */
function colorAt(h: number, rubble: number, seagrass: number, out: Color): Color {
  const d = Math.max(0, -h)
  let i = 0
  while (i < DEPTH_RAMP.length - 2 && d > DEPTH_RAMP[i + 1][0]) i++
  const [d0, c0] = DEPTH_RAMP[i]
  const [d1, c1] = DEPTH_RAMP[i + 1]
  out.copy(c0).lerp(c1, Math.min(1, (d - d0) / (d1 - d0)))
  out.lerp(RUBBLE, 0.55 * rubble * (1 - smooth(2, 6, d)))
  out.lerp(SEAGRASS, 0.6 * seagrass)
  return out.lerp(tmpC.copy(SAND), 1 - smooth(-0.05, 0.15, -h))
}

export interface TerrainMeshStats {
  vertices: number
  triangles: number
  /** 扇形にしたセルの数と、その三角形の数 */
  fanCells: number
  fanTriangles: number
  buildMs: number
}

/**
 * 型付き配列の伸びる列（足りなくなったら倍に広げる）。high で 46 万個になる number[] の伸長と、それを GC が
 * 調べる止まり（1 回 20〜30 ms）を避ける。
 */
class Grow<T extends Float32Array | Uint8Array | Uint32Array> {
  a: T
  n = 0
  constructor(
    private make: (n: number) => T,
    cap: number,
  ) {
    this.a = make(cap)
  }
  push3(x: number, y: number, z: number): void {
    if (this.n + 3 > this.a.length) {
      const b = this.make(this.a.length * 2)
      b.set(this.a)
      this.a = b
    }
    const a = this.a
    a[this.n] = x
    a[this.n + 1] = y
    a[this.n + 2] = z
    this.n += 3
  }
  /** 使った分だけの写し */
  done(): T {
    return this.a.slice(0, this.n) as T
  }
}

class Builder {
  pos = new Grow((n) => new Float32Array(n), 3 << 16)
  nor = new Grow((n) => new Float32Array(n), 3 << 16)
  coast = new Grow((n) => new Float32Array(n), 3 << 16)
  col = new Grow((n) => new Uint8Array(n), 3 << 16)
  idx = new Grow((n) => new Uint32Array(n), 3 << 17)
  fanCells = 0
  fanTris = 0
  /** 格子の点の頂点の番号 + 1（0 は未作成）。辺 side の正方形（±MESH.HALF を unit おき） */
  private map: Int32Array
  private side: number
  private ring: number[] = []
  private cs: CoastSample = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }
  private c = new Color()
  private rgb = { r: 0, g: 0, b: 0 }
  constructor(
    private field: IslandField,
    /** 頂点の鍵の格子の間隔（細かい格子） */
    private unit: number,
  ) {
    this.side = 2 * Math.round(MESH.HALF / unit) + 1
    this.map = new Int32Array(this.side * this.side)
  }

  /** 格子の点 (x, z) の頂点（同じ点は 1 つ）。e は法線の中心差分の幅 */
  vertex(x: number, z: number, e: number): number {
    const h = (this.side - 1) / 2
    const key = (Math.round(z / this.unit) + h) * this.side + (Math.round(x / this.unit) + h)
    const hit = this.map[key]
    if (hit > 0) return hit - 1
    const id = this.add(x, z, e)
    this.map[key] = id + 1
    return id
  }

  /** 新しい頂点 */
  add(x: number, z: number, e: number): number {
    const f = this.field
    const h = f.heightAt(x, z)
    this.pos.push3(x, h, z)
    const dx = f.heightAt(x + e, z) - f.heightAt(x - e, z)
    const dz = f.heightAt(x, z + e) - f.heightAt(x, z - e)
    const l = Math.hypot(dx, 2 * e, dz)
    this.nor.push3(-dx / l, (2 * e) / l, -dz / l)
    f.coastAt(x, z, this.cs)
    this.coast.push3(this.cs.Tas, this.cs.E, this.cs.sdf)
    // colorAt は線形で混ぜる。頂点色は sRGB の 8 bit で持つ（材質の srgbVertexColor が線形に戻す）
    colorAt(h, this.cs.rubble, this.cs.seagrass, this.c).getRGB(this.rgb, SRGBColorSpace)
    this.col.push3(Math.round(this.rgb.r * 255), Math.round(this.rgb.g * 255), Math.round(this.rgb.b * 255))
    return this.pos.n / 3 - 1
  }

  /** 一辺 s のセル（左下 x0, z0）を 2 つの三角形にする（隣がすべて同じか粗いと分かっているセル） */
  cell(x0: number, z0: number, s: number): void {
    const e = Math.max(0.25, s * 0.5)
    const a = this.vertex(x0, z0, e)
    const b = this.vertex(x0, z0 + s, e)
    const c = this.vertex(x0 + s, z0 + s, e)
    const d = this.vertex(x0 + s, z0, e)
    this.idx.push3(a, b, c)
    this.idx.push3(a, c, d)
  }

  /** 粗い側のセル: 細かい隣と接するなら中心のまわりの扇形、そうでなければ 2 つの三角形（cellRing） */
  ringCell(g: MeshGrid, x0: number, z0: number, s: number): void {
    const ring = cellRing(g, x0, z0, s, this.ring)
    if (ring.length === 8) {
      this.cell(x0, z0, s)
      return
    }
    const e = Math.max(0.25, s * 0.5)
    const c = this.vertex(x0 + 0.5 * s, z0 + 0.5 * s, e)
    const n = ring.length / 2
    const first = this.vertex(ring[0], ring[1], e)
    let prev = first
    for (let k = 1; k <= n; k++) {
      const cur = k < n ? this.vertex(ring[2 * k], ring[2 * k + 1], e) : first
      this.idx.push3(c, prev, cur)
      prev = cur
    }
    this.fanCells++
    this.fanTris += n
  }
}

function* buildGen(field: IslandField, g: MeshGrid, out: { geometry: BufferGeometry | null; stats: TerrainMeshStats | null }) {
  const t0 = performance.now()
  // 1 回の next() を約 3 ms に収める（行の終わりで調べる）
  let at = t0
  const due = (): boolean => {
    const now = performance.now()
    if (now - at < 3) return false
    at = now
    return true
  }
  const B = new Builder(field, g.fine)
  const H = MESH.MID_HALF
  const { mid, nMid, fineMask, fine, nBlock, blockMask } = g
  const BL = MESH.BLOCK
  // 細かい格子（先に作り、境目の頂点の法線を細かい幅にする）。隣は同じか粗いので 2 つの三角形
  const sub = Math.round(BL / fine)
  for (let bj = 0; bj < nBlock; bj++) {
    for (let bi = 0; bi < nBlock; bi++) {
      if (!blockMask[bj * nBlock + bi]) continue
      const x0 = -H + bi * BL
      const z0 = -H + bj * BL
      for (let b = 0; b < sub; b++) for (let a = 0; a < sub; a++) B.cell(x0 + a * fine, z0 + b * fine, fine)
      if (due()) {
        yield
        at = performance.now()
      }
    }
  }
  // 中間の格子（細かい隣と接するセルは扇形）。細かいブロックを含む中間のセルの残りは 2 m のブロック
  const per = Math.round(mid / BL)
  for (let cj = 0; cj < nMid; cj++) {
    for (let ci = 0; ci < nMid; ci++) {
      const x0 = -H + ci * mid
      const z0 = -H + cj * mid
      if (!fineMask[cj * nMid + ci]) {
        B.ringCell(g, x0, z0, mid)
      } else {
        for (let b = 0; b < per; b++) {
          for (let a = 0; a < per; a++) {
            if (blockMask[(cj * per + b) * nBlock + ci * per + a]) continue
            B.ringCell(g, x0 + a * BL, z0 + b * BL, BL)
          }
        }
      }
      if (due()) {
        yield
        at = performance.now()
      }
    }
  }
  // 遠くの 8 m・16 m（±160〜±256 m。±160 m で中間の格子と接するセルは扇形）
  const F = g.far
  const nF = Math.round((2 * MESH.HALF) / F)
  for (let j = 0; j < nF; j++) {
    const z0 = -MESH.HALF + j * F
    for (let i = 0; i < nF; i++) {
      const x0 = -MESH.HALF + i * F
      if (x0 >= -H && x0 < H && z0 >= -H && z0 < H) continue
      B.ringCell(g, x0, z0, F)
      if (due()) {
        yield
        at = performance.now()
      }
    }
  }
  yield
  const geom = new BufferGeometry()
  geom.setAttribute('position', new Float32BufferAttribute(B.pos.done(), 3))
  geom.setAttribute('normal', new Float32BufferAttribute(B.nor.done(), 3))
  yield
  geom.setAttribute('aCoast', new Float32BufferAttribute(B.coast.done(), 3))
  geom.setAttribute('color', new Uint8BufferAttribute(B.col.done(), 3, true))
  geom.setIndex(new BufferAttribute(B.idx.done(), 1))
  yield
  geom.computeBoundingBox()
  geom.computeBoundingSphere()
  // 巻きの確認: 最初の三角形の外積の y > 0（上から見て反時計回り）
  {
    const p = B.pos.a
    const i0 = B.idx.a[0] * 3
    const i1 = B.idx.a[1] * 3
    const i2 = B.idx.a[2] * 3
    const e1x = p[i1] - p[i0]
    const e1z = p[i1 + 2] - p[i0 + 2]
    const e2x = p[i2] - p[i0]
    const e2z = p[i2 + 2] - p[i0 + 2]
    if (!(e1z * e2x - e1x * e2z > 0)) console.error('[Terrain] the first triangle faces down; the winding is reversed.')
  }
  out.geometry = geom
  out.stats = {
    vertices: B.pos.n / 3,
    triangles: B.idx.n / 3,
    fanCells: B.fanCells,
    fanTriangles: B.fanTris,
    buildMs: Math.round(performance.now() - t0),
  }
}

const cache = new Map<string, Promise<{ geometry: BufferGeometry; stats: TerrainMeshStats }>>()
let lastStats: TerrainMeshStats | null = null

/** 地形のメッシュ（ティアごとに 1 回だけ作る）。React の use() で待つ */
export function loadTerrainGeometry(
  field: IslandField,
  tier: QualityTier,
): Promise<{ geometry: BufferGeometry; stats: TerrainMeshStats }> {
  const key = tier
  let p = cache.get(key)
  if (!p) {
    const out: { geometry: BufferGeometry | null; stats: TerrainMeshStats | null } = { geometry: null, stats: null }
    p = enqueue(`terrainMesh/${tier}`, buildGen(field, meshGrid(tier), out)).then(() => {
      if (!out.geometry || !out.stats) throw new Error('terrain mesh finished without a geometry')
      lastStats = out.stats
      return { geometry: out.geometry, stats: out.stats }
    })
    cache.set(key, p)
  }
  return p
}

/** 最後に作ったメッシュの数（stats 用） */
export function terrainMeshStats(): TerrainMeshStats | null {
  return lastStats
}
