/**
 * カニの姿勢 → 部品の InstancedMesh の行列（Spec §5.F）。
 *
 * - 体の変換（位置・向き・地面の傾き・走る向きへ 5° の前傾・2 倍の歩調で 1.5 mm の上下）→ 脚ごとの 2 関節の IK
 *   （膝は上と外へ 0.25）→ 節ごとに makeBasis(x, y, z).scale(L, w, w')（ここでは配列へ直接書く）。
 * - 歩容: 交互の 4 脚（L1 R2 L3 R4 / R1 L2 R3 L4）、デューティ 0.6 → 0.4、立脚の長さ = speed·duty/f（足が地面で滑らない）。
 *   1.0 m/s より速いと第 4 脚、1.5 m/s より速いと第 3・4 脚を上げる。
 * - 足先は meshHeightAt に置く（立脚）。振り出す脚は持ち上がる。隠れた部品は大きさ 0 の行列（地面の高さ）。
 * - 脚の影: 節の端を太陽の向きに地面へ投げた帯（乗算）。体の影は A の ContactShadows（動く、directional）。
 * - 接地の検査（probe=grounding）は立脚の指節だけを写した見えないメッシュで行う（振り出す脚は持ち上がるのが正しい）。
 * - 12 m より遠い個体は 1 フレームおき（30 Hz）に姿勢を書く。
 * - 見える個体だけを部品の配列の前から詰めて書き、InstancedMesh.count を使う数にする（三角形と頂点の処理を減らす。
 *   §5.F の予算 14k / 8k）。見えない = 見ている人から high 18 m / low 13 m より遠い（甲幅 5 cm が 2 画素ほど）、視線から 63° より外（2.5 m 以内は残す）、
 *   巣穴に入りきった。7 m（low 5 m）より遠い個体は目・指節・ヤドカリの頭胸部と触角を省く（1〜2 画素より細い）。
 *   詰め方が変わったフレームでは、見える個体の instanceColor と aInst を新しい位置へ書き直す。
 */
import { type InstancedMesh, Matrix4, Vector3 } from 'three'
import { SUN_DIR } from '../../world/constants'
import type { IslandField } from '../../world/islandField'
import { type Crab, type CrabSet, S } from './sim'
import { HERMIT_CLAW_COLORS, HERMIT_LEG_COLORS, type LegDef, type V3 } from './species'

export interface CrabMeshes {
  carapace: InstancedMesh
  segment: InstancedMesh
  dactyl: InstancedMesh
  claw: InstancedMesh
  eye: InstancedMesh
  /** ヤドカリの殻（サザエ・アマオブネ・タマガイ） */
  shells: [InstancedMesh, InstancedMesh, InstancedMesh]
  /** 接地の検査用（見えない）。立脚の指節 */
  stance: InstancedMesh
}

export interface CullParams {
  /** これより遠い個体は描かない（m） */
  far: number
  /** これより遠い個体は目・指節を省く（m） */
  near: number
}

export const CULL: Record<'high' | 'low', CullParams> = {
  high: { far: 18, near: 7 },
  low: { far: 13, near: 5 },
}

export interface ContactSink {
  set(i: number, x: number, y: number, z: number, r: number): void
  commit(): void
}

/** 部品の配列の中の位置（−1 = この詳しさでは描かない） */
interface Alloc {
  carapace: number
  seg: number
  dactyl: number
  claw: number
  eye: number
  shell: number
  shadow: number
  /** 0 近い（全部）、1 遠い（目・指節・頭胸部・触角を省く） */
  lod: number
}

export interface Counts {
  carapace: number
  seg: number
  dactyl: number
  claw: number
  eye: number
  shells: [number, number, number]
  shadowQuads: number
}

const SUN = new Vector3(SUN_DIR[0], SUN_DIR[1], SUN_DIR[2]).normalize()

/** 部品の数（index.tsx がメッシュを作る前に読む） */
export function countParts(set: CrabSet): Counts {
  let carapace = 0
  let seg = 0
  let dactyl = 0
  let claw = 0
  let eye = 0
  const shells: [number, number, number] = [0, 0, 0]
  let shadowQuads = 0
  for (const c of set.all) {
    const nl = c.sp.legs.length * 2
    carapace++
    seg += nl * 2 + 4 + (c.sp.kind === 1 ? 2 : 0)
    dactyl += nl
    claw += 2
    eye += 2
    if (c.sp.kind === 1) shells[c.shell]++
    shadowQuads += nl * 3 + 2 * 3
  }
  return { carapace, seg, dactyl, claw, eye, shells, shadowQuads }
}

// ---------------------------------------------------------------- 一時変数

const tP = new Vector3()
const tQ = new Vector3()
const tA = new Vector3()
const tK = new Vector3()
const tH = new Vector3()
const tX = new Vector3()
const tY = new Vector3()
const tZ = new Vector3()
const tPole = new Vector3()
const tOut = new Vector3()
const tN = new Vector3()
const tmpM = new Matrix4()
const tAp = new Vector3()
const bx = new Vector3()
const by = new Vector3()
const bz = new Vector3()
const bp = new Vector3()

function writeBasis(arr: Float32Array, i: number, x: Vector3, sx: number, y: Vector3, sy: number, z: Vector3, sz: number, p: Vector3): void {
  const o = i * 16
  arr[o] = x.x * sx
  arr[o + 1] = x.y * sx
  arr[o + 2] = x.z * sx
  arr[o + 3] = 0
  arr[o + 4] = y.x * sy
  arr[o + 5] = y.y * sy
  arr[o + 6] = y.z * sy
  arr[o + 7] = 0
  arr[o + 8] = z.x * sz
  arr[o + 9] = z.y * sz
  arr[o + 10] = z.z * sz
  arr[o + 11] = 0
  arr[o + 12] = p.x
  arr[o + 13] = p.y
  arr[o + 14] = p.z
  arr[o + 15] = 1
}

function writeZero(arr: Float32Array, i: number, x: number, y: number, z: number): void {
  const o = i * 16
  for (let k = 0; k < 12; k++) arr[o + k] = 0
  arr[o + 12] = x
  arr[o + 13] = y
  arr[o + 14] = z
  arr[o + 15] = 1
}

/** 体の局所の点 → 世界（bx, by, bz, bp） */
function toWorld(out: Vector3, lx: number, ly: number, lz: number): Vector3 {
  return out.set(
    bp.x + bx.x * lx + by.x * ly + bz.x * lz,
    bp.y + bx.y * lx + by.y * ly + bz.y * lz,
    bp.z + bx.z * lx + by.z * ly + bz.z * lz,
  )
}

/** 体の局所の向き → 世界 */
function dirWorld(out: Vector3, lx: number, ly: number, lz: number): Vector3 {
  return out.set(bx.x * lx + by.x * ly + bz.x * lz, bx.y * lx + by.y * ly + bz.y * lz, bx.z * lx + by.z * ly + bz.z * lz).normalize()
}

/** 2 関節の IK: H → K → A（長さ L1, L2）、膝は pole の側 */
function ik(H: Vector3, A: Vector3, L1: number, L2: number, pole: Vector3, K: Vector3): void {
  tX.subVectors(A, H)
  let d = tX.length()
  const dMax = (L1 + L2) * 0.999
  const dMin = Math.abs(L1 - L2) + 1e-4
  if (d > dMax) {
    // 届かない: 足先を引き寄せる
    tX.multiplyScalar(dMax / d)
    A.copy(H).add(tX)
    d = dMax
  }
  d = Math.max(d, dMin)
  tX.normalize()
  const a = (L1 * L1 + d * d - L2 * L2) / (2 * d)
  const h = Math.sqrt(Math.max(0, L1 * L1 - a * a))
  tY.copy(pole).addScaledVector(tX, -pole.dot(tX))
  if (tY.lengthSq() < 1e-10) tY.set(0, 1, 0)
  tY.normalize()
  K.copy(H).addScaledVector(tX, a).addScaledVector(tY, h)
}

export class CrabRig {
  readonly set: CrabSet
  readonly meshes: CrabMeshes
  readonly alloc: Alloc[] = []
  readonly counts: Counts
  readonly cull: CullParams
  /** 脚の影の頂点（4 頂点 × 位置 3）と陰（4 頂点 × 3） */
  readonly shadowPos: Float32Array
  readonly shadowShade: Float32Array
  shadowUsed = 0
  stanceUsed = 0
  /** 描いた個体の数（stats の確かめ用） */
  visibleCount = 0
  private frame = 0
  private probe = false
  /** 個体ごとの詳しさ（0 描かない、1 近い、2 遠い）。前のフレームと比べて詰め直す */
  private level: Uint8Array
  private levelNext: Uint8Array
  /** 体の下の地面の平面（脚の影を置く） */
  private gpx = 0
  private gpz = 0
  private gpy = 0
  private gdx = 0
  private gdz = 0

  constructor(set: CrabSet, meshes: CrabMeshes, counts: Counts, cull: CullParams) {
    this.set = set
    this.meshes = meshes
    this.counts = counts
    this.cull = cull
    this.shadowPos = new Float32Array(counts.shadowQuads * 4 * 3)
    this.shadowShade = new Float32Array(counts.shadowQuads * 4 * 3)
    this.level = new Uint8Array(set.all.length)
    this.levelNext = new Uint8Array(set.all.length)
    for (let n = 0; n < set.all.length; n++) {
      this.alloc.push({ carapace: -1, seg: -1, dactyl: -1, claw: -1, eye: -1, shell: -1, shadow: -1, lod: 0 })
    }
    this.applyCounts({ carapace: 0, seg: 0, dactyl: 0, claw: 0, eye: 0, shells: [0, 0, 0], shadowQuads: 0 })
    meshes.stance.count = 0
  }

  private applyCounts(c: Counts): void {
    const m = this.meshes
    m.carapace.count = c.carapace
    m.segment.count = c.seg
    m.dactyl.count = c.dactyl
    m.claw.count = c.claw
    m.eye.count = c.eye
    for (let k = 0; k < 3; k++) m.shells[k].count = c.shells[k]
    this.shadowUsed = c.shadowQuads
  }

  /** 見える個体を前から詰めて部品の位置を決め、instanceColor と aInst を書く */
  private reassign(): void {
    const used: Counts = { carapace: 0, seg: 0, dactyl: 0, claw: 0, eye: 0, shells: [0, 0, 0], shadowQuads: 0 }
    const set = this.set
    for (let n = 0; n < set.all.length; n++) {
      const c = set.all[n]
      const lv = this.level[n]
      const al = this.alloc[n]
      if (lv === 0) {
        al.carapace = al.seg = al.dactyl = al.claw = al.eye = al.shell = al.shadow = -1
        continue
      }
      const far = lv === 2
      const hermit = c.sp.kind === 1
      const nl = c.sp.legs.length * 2
      al.lod = far ? 1 : 0
      al.carapace = hermit && far ? -1 : used.carapace++
      al.seg = used.seg
      used.seg += nl * 2 + 4 + (hermit && !far ? 2 : 0)
      al.dactyl = far ? -1 : used.dactyl
      if (!far) used.dactyl += nl
      al.claw = used.claw
      used.claw += 2
      al.eye = far ? -1 : used.eye
      if (!far) used.eye += 2
      al.shell = hermit ? used.shells[c.shell]++ : -1
      al.shadow = used.shadowQuads
      used.shadowQuads += nl * 3 + 6
      this.writeAttributes(c, al)
    }
    this.applyCounts(used)
    const m = this.meshes
    for (const mesh of [m.carapace, m.segment, m.dactyl, m.claw, m.eye, ...m.shells]) {
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      mesh.geometry.getAttribute('aInst').needsUpdate = true
    }
  }

  /** 1 匹の instanceColor（sRGB）と aInst（種・乱数・濡れ・印） */
  private writeAttributes(c: Crab, al: Alloc): void {
    const m = this.meshes
    const setC = (mesh: InstancedMesh, i: number, col: V3) => {
      const a = mesh.instanceColor?.array as Float32Array | undefined
      if (!a) return
      a[i * 3] = col[0]
      a[i * 3 + 1] = col[1]
      a[i * 3 + 2] = col[2]
    }
    const setI = (mesh: InstancedMesh, i: number, seed: number, kind: number, wet: number, flag: number) => {
      const a = mesh.geometry.getAttribute('aInst').array as Float32Array
      a[i * 4] = seed
      a[i * 4 + 1] = kind
      a[i * 4 + 2] = wet
      a[i * 4 + 3] = flag
    }
    const kind = c.sp.kind
    const seed = ((c.i * 0.618 + kind * 0.31) % 1) * 7.3
    const col = c.sp.colors
    const wet = Math.round(c.wet * 20) / 20
    // 個体差（明るさ ±6 %）
    const v = 0.94 + 0.12 * ((c.i * 0.754 + kind * 0.13) % 1)
    const sc = (x: V3): V3 => [Math.min(1, x[0] * v), Math.min(1, x[1] * v), Math.min(1, x[2] * v)]
    const legC = kind === 1 ? HERMIT_LEG_COLORS[c.legHue] : col.leg
    const clawC = kind === 1 ? HERMIT_CLAW_COLORS[c.legHue] : col.claw
    if (al.carapace >= 0) {
      setC(m.carapace, al.carapace, sc(kind === 1 ? legC : col.carapace))
      setI(m.carapace, al.carapace, seed, kind, wet, 0)
    }
    const nLeg = c.sp.legs.length * 4
    const nSeg = nLeg + 4 + (kind === 1 && al.lod === 0 ? 2 : 0)
    for (let s = 0; s < nSeg; s++) {
      const isChela = s >= nLeg && s < nLeg + 4
      setC(m.segment, al.seg + s, sc(isChela ? (kind === 0 ? col.claw : clawC) : legC))
      setI(m.segment, al.seg + s, seed + s * 0.37, kind, s < nLeg + 4 ? wet : 0, 0)
    }
    if (al.dactyl >= 0) {
      for (let s = 0; s < c.sp.legs.length * 2; s++) {
        setC(m.dactyl, al.dactyl + s, sc(kind === 1 ? col.dactyl : legC))
        setI(m.dactyl, al.dactyl + s, seed, kind, wet, 0)
      }
    }
    for (let s = 0; s < 2; s++) {
      setC(m.claw, al.claw + s, sc(clawC))
      setI(m.claw, al.claw + s, seed + s, kind, wet, 0)
      if (al.eye >= 0) {
        setC(m.eye, al.eye + s, sc(kind === 1 ? legC : col.eye))
        setI(m.eye, al.eye + s, seed, kind, 0, kind === 0 ? 1 : 0)
      }
    }
    if (al.shell >= 0) {
      const sm = m.shells[c.shell]
      setC(sm, al.shell, [1, 1, 1])
      setI(sm, al.shell, seed, kind, 0, c.shell)
    }
  }

  /** 濡れ（イワガニ・鰓を濡らしたスナガニ）を aInst.z へ */
  private writeWet(c: Crab, al: Alloc): boolean {
    if (al.carapace < 0) return false
    const m = this.meshes
    const a = m.carapace.geometry.getAttribute('aInst').array as Float32Array
    const w = Math.round(c.wet * 20) / 20
    if (a[al.carapace * 4 + 2] === w) return false
    a[al.carapace * 4 + 2] = w
    const nSeg = c.sp.legs.length * 4 + 4
    const sa = m.segment.geometry.getAttribute('aInst').array as Float32Array
    for (let s = 0; s < nSeg; s++) sa[(al.seg + s) * 4 + 2] = w
    const ca = m.claw.geometry.getAttribute('aInst').array as Float32Array
    ca[al.claw * 4 + 2] = w
    ca[(al.claw + 1) * 4 + 2] = w
    if (al.dactyl >= 0) {
      const da = m.dactyl.geometry.getAttribute('aInst').array as Float32Array
      for (let s = 0; s < c.sp.legs.length * 2; s++) da[(al.dactyl + s) * 4 + 2] = w
    }
    return true
  }

  /**
   * 全部の個体の姿勢を書く。viewer・fwd は見ている人の位置と視線（見えない個体を省き、遠い個体を間引く）。
   * probe は接地の検査の写しを作る（このときは全部の個体を近い詳しさで書く）。
   */
  update(viewer: Vector3, fwd: Vector3, contact: ContactSink | null, probe: boolean, field: IslandField): void {
    this.frame++
    this.probe = probe
    this.stanceUsed = 0
    const set = this.set
    // 見える個体と詳しさ（ヒステリシス 0.5 m・0.05）
    const next = this.levelNext
    let changed = false
    let nVis = 0
    for (let n = 0; n < set.all.length; n++) {
      const c = set.all[n]
      const prev = this.level[n]
      let lv = 0
      if (c.sink < 0.999) {
        if (probe) lv = 1
        else {
          const dx = c.x - viewer.x
          const dz = c.z - viewer.z
          const d = Math.hypot(dx, dz)
          const farLim = this.cull.far + (prev > 0 ? 0.5 : -0.5)
          if (d < farLim) {
            const dy = field.meshHeightAt(c.x, c.z) - viewer.y
            const d3 = Math.hypot(dx, dy, dz)
            const cosA = d3 > 1e-3 ? (dx * fwd.x + dy * fwd.y + dz * fwd.z) / d3 : 1
            const cosLim = prev > 0 ? 0.4 : 0.45
            if (d < 2.5 || cosA > cosLim) {
              // ヤドカリは小さい（殻 3.6 cm）ので近い詳しさの距離を 0.55 倍に
              const nearLim = this.cull.near * (c.sp.kind === 1 ? 0.55 : 1) + (prev === 1 ? 0.5 : -0.5)
              lv = d < nearLim ? 1 : 2
            }
          }
        }
      }
      next[n] = lv
      if (lv !== prev) changed = true
      if (lv > 0) nVis++
    }
    this.visibleCount = nVis
    if (changed) {
      this.level.set(next)
      this.reassign()
    }
    let wetChanged = false
    for (let n = 0; n < set.all.length; n++) {
      const c = set.all[n]
      const al = this.alloc[n]
      const lv = this.level[n]
      if (lv === 0) {
        contact?.set(n, c.x, c.gy, c.z, 0)
        continue
      }
      const far = Math.hypot(c.x - viewer.x, c.z - viewer.z) > 12
      if (!changed && far && !probe && (this.frame + n) % 2 === 1) continue
      if (c.sp.kind === 1) this.poseHermit(field, c, al)
      else this.poseCrab(field, c, al)
      if (c.sp.kind !== 1 && this.writeWet(c, al)) wetChanged = true
      if (contact) {
        const r = c.sp.kind === 1 ? 0.42 * c.shellH : 0.5 * c.sp.ref * c.k * (1 - c.sink)
        contact.set(n, c.x, c.gy, c.z, r)
      }
    }
    const m = this.meshes
    for (const mesh of [m.carapace, m.segment, m.dactyl, m.claw, m.eye, ...m.shells]) mesh.instanceMatrix.needsUpdate = true
    if (wetChanged) {
      for (const mesh of [m.carapace, m.segment, m.claw, m.dactyl]) mesh.geometry.getAttribute('aInst').needsUpdate = true
    }
    if (probe) {
      m.stance.count = this.stanceUsed
      m.stance.instanceMatrix.needsUpdate = true
    }
    contact?.commit()
  }

  // ------------------------------------------------------------ 体の枠

  private bodyFrame(field: IslandField, c: Crab, lift: number, sinkDepth: number): void {
    const gy = field.meshHeightAt(c.x, c.z)
    c.gy = gy
    field.meshNormalAt(c.x, c.z, tN)
    by.set(tN.x * 0.7, tN.y * 0.7 + 0.3, tN.z * 0.7)
    // 走る向きへ前傾（5°）
    if (c.speed > 0.05) {
      const lean = 0.087 * Math.min(1, c.speed / 1.0)
      by.x += (c.vx / c.speed) * lean
      by.z += (c.vz / c.speed) * lean
    }
    by.normalize()
    tZ.set(Math.sin(c.yaw), 0, Math.cos(c.yaw))
    bx.crossVectors(by, tZ).normalize()
    bz.crossVectors(bx, by).normalize()
    const k = c.k
    // 2 倍の歩調で 1.5 mm の上下
    const bob = c.speed > 0.03 ? 0.0015 * Math.sin(c.gait * Math.PI * 4) * Math.min(1, c.speed / 0.3) : 0
    bp.set(c.x, gy + c.sp.bodyH * k + lift + bob - sinkDepth, c.z)
    this.setPlane(c.x, c.z, gy)
  }

  /** 体の下の地面の平面（meshNormalAt の結果 tN から）。脚の影の高さに使う */
  private setPlane(x: number, z: number, gy: number): void {
    this.gpx = x
    this.gpz = z
    this.gpy = gy
    const ny = Math.max(0.2, tN.y)
    this.gdx = -tN.x / ny
    this.gdz = -tN.z / ny
  }

  private plane(x: number, z: number): number {
    return this.gpy + this.gdx * (x - this.gpx) + this.gdz * (z - this.gpz)
  }

  // ------------------------------------------------------------ スナガニ・イワガニ

  private poseCrab(field: IslandField, c: Crab, al: Alloc): void {
    const sp = c.sp
    const k = c.k
    const m = this.meshes
    const sinkDepth = c.sink * (sp.bodyH * k + 0.03)
    const hop = c.st === S.Hop ? 0.016 * Math.sin(Math.PI * c.hopU) : 0
    this.bodyFrame(field, c, c.lift + hop, sinkDepth)
    const carr = m.carapace.instanceMatrix.array as Float32Array
    const W = sp.ref * k
    writeBasis(carr, al.carapace, bx, W * sp.carapace[0], by, W * sp.carapace[1], bz, W * sp.carapace[2], bp)

    // 脚
    const yaw = c.yaw
    const cy = Math.cos(yaw)
    const sy = Math.sin(yaw)
    // 体の局所の速さ（右・前）
    const vbx = c.vx * cy - c.vz * sy
    const vbz = c.vx * sy + c.vz * cy
    const sp2 = Math.hypot(vbx, vbz)
    const f = Math.min(9, Math.max(2, 2 + 5 * c.speed))
    const duty = 0.6 - 0.2 * Math.min(1, c.speed / 2)
    const Ls = (c.speed * duty) / f
    const ux = sp2 > 1e-4 ? vbx / sp2 : 0
    const uz = sp2 > 1e-4 ? vbz / sp2 : 0
    const act = Math.min(1, c.speed / 0.03)
    const sunk = c.sink > 0.01
    const airborne = c.air > 0.5
    let seg = al.seg
    let dac = al.dactyl
    let sh = al.shadow
    const segArr = m.segment.instanceMatrix.array as Float32Array
    const dacArr = m.dactyl.instanceMatrix.array as Float32Array
    for (let side = -1; side <= 1; side += 2) {
      for (let li = 0; li < sp.legs.length; li++) {
        const L = sp.legs[li]
        const group = (li + (side > 0 ? 1 : 0)) % 2
        const p = (c.gait + 0.5 * group + 0.03 * li) % 1
        let ox = 0
        let oz = 0
        let liftF = 0
        let stance = true
        if (p < duty) {
          const u = p / duty
          ox = ux * Ls * (0.5 - u)
          oz = uz * Ls * (0.5 - u)
        } else {
          const q = (p - duty) / (1 - duty)
          const e = q * q * (3 - 2 * q)
          ox = ux * Ls * (-0.5 + e)
          oz = uz * Ls * (-0.5 + e)
          liftF = sp.stepH * k * Math.sin(Math.PI * q) * act
          stance = liftF < 0.0015
        }
        // 速く走るときは後ろの脚を上げる
        const raised = sp.kind === 0 && ((c.speed > 1.0 && li === 3) || (c.speed > 1.5 && li === 2))
        this.poseLeg(field, c, L, side, ox, oz, liftF, raised || airborne || sunk, segArr, seg, dacArr, dac, sh)
        if (dac >= 0 && stance && !raised && !airborne && !sunk && this.probe) this.copyStance(dacArr, dac)
        seg += 2
        if (dac >= 0) dac++
        sh += 3
      }
    }
    this.poseChelae(c, al, seg, sh, segArr)
    if (al.eye >= 0) this.poseEyes(c, al.eye)
  }


  private copyStance(dacArr: Float32Array, dac: number): void {
    const st = this.meshes.stance
    if (this.stanceUsed >= st.instanceMatrix.count) return
    const dst = st.instanceMatrix.array as Float32Array
    dst.set(dacArr.subarray(dac * 16, dac * 16 + 16), this.stanceUsed * 16)
    this.stanceUsed++
  }

  /** 1 本の脚: 足先 T（地面）→ 足首 A → 膝 K → 付け根 H */
  private poseLeg(
    field: IslandField,
    c: Crab,
    L: LegDef,
    side: number,
    ox: number,
    oz: number,
    liftF: number,
    tucked: boolean,
    segArr: Float32Array,
    seg: number,
    dacArr: Float32Array,
    dac: number,
    sh: number,
  ): void {
    const k = c.k
    const sp = c.sp
    toWorld(tH, L.hip[0] * k * side, L.hip[1] * k, L.hip[2] * k)
    const L1 = L.L1 * k
    const L2 = L.L2 * k
    const L3 = L.L3 * k
    if (tucked) {
      // 畳んだ脚: 体の横の上へ（地面に触れない）
      toWorld(tQ, L.rest[0] * 0.72 * k * side, -sp.bodyH * 0.3 * k, L.rest[1] * 0.9 * k)
    } else {
      const cy = Math.cos(c.yaw)
      const sy = Math.sin(c.yaw)
      const lx = L.rest[0] * k * side + ox
      const lz = L.rest[1] * k + oz
      const wx = c.x + lx * cy + lz * sy
      const wz = c.z - lx * sy + lz * cy
      tQ.set(wx, field.meshHeightAt(wx, wz) + liftF, wz)
    }
    // 外向き（付け根 → 足先の水平）
    tOut.set(tQ.x - tH.x, 0, tQ.z - tH.z)
    if (tOut.lengthSq() < 1e-10) tOut.copy(bx).multiplyScalar(side)
    tOut.normalize()
    // 指節は下へ 25° 外へ開いて地面に刺す
    const s25 = 0.42
    const c25 = 0.906
    tA.set(tQ.x - tOut.x * L3 * s25, tQ.y + L3 * c25, tQ.z - tOut.z * L3 * s25)
    tPole.copy(by).addScaledVector(tOut, 0.25)
    ik(tH, tA, L1, L2, tPole, tK)
    // 届かずに足首を引き寄せたときは足先も同じだけ動かす
    tQ.set(tA.x + tOut.x * L3 * s25, tA.y - L3 * c25, tA.z + tOut.z * L3 * s25)
    const flat = sp.flat
    this.writeSeg(segArr, seg, tH, tK, L.w1 * k, L.w1 * k * flat, tPole)
    this.writeSeg(segArr, seg + 1, tK, tA, L.w2 * k, L.w2 * k * flat, tPole)
    if (dac >= 0) this.writeSeg(dacArr, dac, tA, tQ, L.w3 * k, L.w3 * k * 0.8, tPole)
    this.shadowQuad(sh, tH, tK, L.w1 * k * 1.6, 1)
    this.shadowQuad(sh + 1, tK, tA, L.w2 * k * 1.6, 1)
    this.shadowQuad(sh + 2, tA, tQ, L.w3 * k * 1.8, 1)
  }

  /** P → Q の節（+X に長さ、幅 wy・厚さ wz。幅の向きは pole の側） */
  private writeSeg(arr: Float32Array, i: number, P: Vector3, Q: Vector3, wy: number, wz: number, pole: Vector3): void {
    tX.subVectors(Q, P)
    const L = tX.length()
    if (L < 1e-6) {
      writeZero(arr, i, P.x, P.y, P.z)
      return
    }
    tX.multiplyScalar(1 / L)
    tY.copy(pole).addScaledVector(tX, -pole.dot(tX))
    if (tY.lengthSq() < 1e-10) tY.set(0, 1, 0).addScaledVector(tX, -tX.y)
    tY.normalize()
    tZ.crossVectors(tX, tY)
    writeBasis(arr, i, tX, L, tY, wy, tZ, wz, P)
  }

  private poseChelae(c: Crab, al: Alloc, seg: number, sh: number, segArr: Float32Array): void {
    const sp = c.sp
    const k = c.k
    const ch = sp.chela
    const m = this.meshes
    const clawArr = m.claw.instanceMatrix.array as Float32Array
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1
      const big = side === c.major ? sp.major : 1
      // 食べる: 左右交互に、地面をつまむ点と口元を往復（1.5 Hz）
      const ph = (c.feedPhase + (side > 0 ? 0 : 0.5)) % 1
      const w = 0.5 - 0.5 * Math.cos(ph * Math.PI * 2)
      const feed = c.feed
      const wxL = ch.wrist[0] + feed * ((ch.pick[0] + (ch.mouth[0] - ch.pick[0]) * w) - ch.wrist[0])
      const wyL = ch.wrist[1] + feed * ((ch.pick[1] + (ch.mouth[1] - ch.pick[1]) * w) - ch.wrist[1])
      const wzL = ch.wrist[2] + feed * ((ch.pick[2] + (ch.mouth[2] - ch.pick[2]) * w) - ch.wrist[2])
      const bigOff = (big - 1) * 0.35
      toWorld(tH, ch.shoulder[0] * k * side, ch.shoulder[1] * k, ch.shoulder[2] * k)
      toWorld(tA, wxL * k * side * (1 + bigOff * 0.5), wyL * k, wzL * k * (1 + bigOff * 0.3))
      dirWorld(tPole, side * 1, 0.35, 0.5)
      ik(tH, tA, ch.L1 * k * (1 + bigOff), ch.L2 * k * (1 + bigOff), tPole, tK)
      const wd = ch.w * k * (1 + bigOff * 0.6)
      this.writeSeg(segArr, seg + s * 2, tH, tK, wd, wd * 0.7, tPole)
      this.writeSeg(segArr, seg + s * 2 + 1, tK, tA, wd * 0.9, wd * 0.65, tPole)
      // はさみの向き: 休むときは内向き・前・少し下、つまむときは下、口元では内・上
      const inward = -side
      let dx = inward * 0.62
      let dy = -0.3
      let dz = 0.72
      if (feed > 0) {
        const pdx = inward * 0.15
        const pdy = -0.75
        const pdz = 0.64
        const mdx = inward * 0.8
        const mdy = 0.15
        const mdz = 0.55
        const ex = pdx + (mdx - pdx) * w
        const ey = pdy + (mdy - pdy) * w
        const ez = pdz + (mdz - pdz) * w
        dx += (ex - dx) * feed
        dy += (ey - dy) * feed
        dz += (ez - dz) * feed
      }
      dirWorld(tX, dx, dy, dz)
      tY.copy(by).addScaledVector(tX, -by.dot(tX)).normalize()
      tZ.crossVectors(tX, tY)
      const len = ch.len * k * big
      writeBasis(clawArr, al.claw + s, tX, len, tY, len, tZ, len, tA)
      this.shadowQuad(sh + s * 3, tH, tK, wd * 1.5, 1)
      this.shadowQuad(sh + s * 3 + 1, tK, tA, wd * 1.4, 1)
      tQ.copy(tA).addScaledVector(tX, len)
      this.shadowQuad(sh + s * 3 + 2, tA, tQ, len * 0.32, 1)
    }
  }

  private poseEyes(c: Crab, eyeBase: number): void {
    const sp = c.sp
    const k = c.k
    const arr = this.meshes.eye.instanceMatrix.array as Float32Array
    const e = sp.eye
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1
      toWorld(tP, e.base[0] * k * side, e.base[1] * k, e.base[2] * k)
      // 休むときは外へ 0.45 rad、警戒すると立てる
      const tilt = 0.45 * (1 - c.eyeUp) + 0.06
      dirWorld(tX, side * Math.sin(tilt), Math.cos(tilt), 0.12 + 0.1 * (1 - c.eyeUp))
      // 角膜（−Y の側）を前と外へ向ける
      tY.set(-bz.x + bx.x * side * 0.3, -bz.y + bx.y * side * 0.3, -bz.z + bx.z * side * 0.3)
      tY.addScaledVector(tX, -tY.dot(tX)).normalize()
      tZ.crossVectors(tX, tY)
      const len = e.len * k
      writeBasis(arr, eyeBase + s, tX, len, tY, len, tZ, len, tP)
    }
  }

  // ------------------------------------------------------------ オカヤドカリ

  private poseHermit(field: IslandField, c: Crab, al: Alloc): void {
    const m = this.meshes
    const k = c.k
    const H = c.shellH
    const gy = field.meshHeightAt(c.x, c.z)
    c.gy = gy
    field.meshNormalAt(c.x, c.z, tN)
    this.setPlane(c.x, c.z, gy)
    // 体の枠: 向き・地面の傾き・殻の揺れ（±5° の転がり、±3° の傾き）・倒れ
    const walk = Math.min(1, c.speed / 0.01)
    const roll = 0.087 * Math.sin(c.gait * Math.PI * 2) * walk + c.tip * c.tipSide
    const pitch = 0.052 * Math.sin(c.gait * Math.PI * 4 + 0.7) * walk
    by.set(tN.x * 0.8, tN.y * 0.8 + 0.2, tN.z * 0.8).normalize()
    tZ.set(Math.sin(c.yaw), 0, Math.cos(c.yaw))
    bx.crossVectors(by, tZ).normalize()
    bz.crossVectors(bx, by).normalize()
    // 転がり（前の軸まわり）と傾き（右の軸まわり）
    tmpM.makeRotationAxis(bz, roll)
    bx.applyMatrix4(tmpM)
    by.applyMatrix4(tmpM)
    tmpM.makeRotationAxis(bx, pitch)
    by.applyMatrix4(tmpM)
    bz.applyMatrix4(tmpM)
    // 殻（殻口 +Z、殻頂 +Y の形）を背負う向き: 殻頂を後ろ上 22°、殻口を下へ
    const a = Math.PI / 2 - 0.38
    const ca = Math.cos(a)
    const sa = Math.sin(a)
    // 殻の局所の軸（体の局所で）: X → −X、Y → (0, ca, −sa)、Z → (0, −sa, −ca)
    const sxL: V3 = [-1, 0, 0]
    const syL: V3 = [0, ca, -sa]
    const szL: V3 = [0, -sa, -ca]
    dirWorld(tX, sxL[0], sxL[1], sxL[2])
    dirWorld(tY, syL[0], syL[1], syL[2])
    dirWorld(tZ, szL[0], szL[1], szL[2])
    // 殻を楕円体（0.75, 0.5, 0.62 × H、中心は殻の局所 y = 0.45H）として、地面より下へ入らない高さ
    const sup = H * Math.sqrt((0.75 * tX.y) ** 2 + (0.5 * tY.y) ** 2 + (0.62 * tZ.y) ** 2)
    const clearance = 0.003 * (1 - c.retractLegs)
    // 殻の中心の世界の位置: 体の原点の後ろ 0.12H
    tP.set(c.x - bz.x * 0.12 * H, gy + sup + clearance, c.z - bz.z * 0.12 * H)
    // 殻の原点（殻底）= 中心 − 殻の Y × 0.45H
    tQ.copy(tP).addScaledVector(tY, -0.45 * H)
    writeBasis(m.shells[c.shell].instanceMatrix.array as Float32Array, al.shell, tX, H, tY, H, tZ, H, tQ)
    // 体（頭胸部）の原点: 殻口の前（殻の局所 (0, 0.2, 0.55)·H から体の前へ 0.25H）
    bp.copy(tQ).addScaledVector(tY, 0.2 * H).addScaledVector(tZ, 0.5 * H).addScaledVector(bz, 0.3 * H)
    // 殻口（引っ込む先）
    const ap = tAp.copy(tQ).addScaledVector(tY, 0.3 * H).addScaledVector(tZ, 0.3 * H)
    const rl = c.retractLegs
    const re = c.retractEyes
    // 頭胸部
    const W = c.sp.ref * k
    const carr = m.carapace.instanceMatrix.array as Float32Array
    const sBody = 1 - Math.max(rl, re)
    if (al.carapace < 0) {
      // 遠い: 頭胸部は省く
    } else if (sBody < 0.01) writeZero(carr, al.carapace, bp.x, bp.y, bp.z)
    else {
      tH.copy(bp).lerp(ap, 1 - sBody)
      writeBasis(carr, al.carapace, bx, W * c.sp.carapace[0] * sBody, by, W * c.sp.carapace[1] * sBody, bz, W * c.sp.carapace[2] * sBody, tH)
    }
    // 脚（歩容は前へ歩く。立脚の長さは同じ式）
    const sp = c.sp
    const segArr = m.segment.instanceMatrix.array as Float32Array
    const dacArr = m.dactyl.instanceMatrix.array as Float32Array
    const f = 1 + 10 * c.speed
    const duty = 0.6
    const Ls = (c.speed * duty) / Math.max(1, f)
    let seg = al.seg
    let dac = al.dactyl
    let sh = al.shadow
    for (let side = -1; side <= 1; side += 2) {
      for (let li = 0; li < sp.legs.length; li++) {
        const L = sp.legs[li]
        const group = (li + (side > 0 ? 1 : 0)) % 2
        const p = (c.gait + 0.5 * group) % 1
        let oz = 0
        let liftF = 0
        let stance = true
        if (p < duty) oz = Ls * (0.5 - p / duty)
        else {
          const q = (p - duty) / (1 - duty)
          oz = Ls * (-0.5 + q * q * (3 - 2 * q))
          liftF = sp.stepH * k * Math.sin(Math.PI * q) * walk
          stance = liftF < 0.0015
        }
        if (rl > 0.98) {
          for (let q = 0; q < 2; q++) writeZero(segArr, seg + q, ap.x, ap.y, ap.z)
          if (dac >= 0) writeZero(dacArr, dac, ap.x, ap.y, ap.z)
          for (let q = 0; q < 3; q++) this.shadowQuad(sh + q, null, null, 0, 0)
        } else {
          this.poseLeg(field, c, L, side, 0, oz, liftF, false, segArr, seg, dacArr, dac, sh)
          if (rl > 0.01) {
            this.shrinkToward(segArr, seg, ap, 1 - rl)
            this.shrinkToward(segArr, seg + 1, ap, 1 - rl)
            if (dac >= 0) this.shrinkToward(dacArr, dac, ap, 1 - rl)
          } else if (dac >= 0 && stance && this.probe) this.copyStance(dacArr, dac)
        }
        seg += 2
        if (dac >= 0) dac++
        sh += 3
      }
    }
    // はさみ（左が大きい）
    this.poseChelae(c, al, seg, sh, segArr)
    if (rl > 0.01) {
      for (let q = 0; q < 4; q++) this.shrinkToward(segArr, seg + q, ap, 1 - rl)
      const clawArr = m.claw.instanceMatrix.array as Float32Array
      this.shrinkToward(clawArr, al.claw, ap, 1 - rl)
      this.shrinkToward(clawArr, al.claw + 1, ap, 1 - rl)
    }
    // 目と触角（遠いときは省く）
    if (al.eye < 0) return
    this.poseEyes(c, al.eye)
    const eyeArr = m.eye.instanceMatrix.array as Float32Array
    if (re > 0.01) {
      this.shrinkToward(eyeArr, al.eye, ap, 1 - re)
      this.shrinkToward(eyeArr, al.eye + 1, ap, 1 - re)
    }
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1
      toWorld(tP, 0.002 * side * k, 0.003 * k, 0.012 * k)
      // 2〜4 Hz で振る触角（長さ 1.3 × 殻の高さ）
      const fl = Math.sin((c.ant + s * 0.37) * Math.PI * 2)
      dirWorld(tX, side * (0.45 + 0.2 * fl), 0.35 + 0.15 * Math.sin((c.ant * 2 + s) * Math.PI * 2), 0.8)
      tQ.copy(tP).addScaledVector(tX, 1.3 * H)
      this.writeSeg(segArr, seg + 4 + s, tP, tQ, 0.00045 * k, 0.00045 * k, by)
      if (re > 0.01) this.shrinkToward(segArr, seg + 4 + s, ap, 1 - re)
    }
  }

  /** 行列の位置を点 ap へ寄せて s 倍に縮める */
  private shrinkToward(arr: Float32Array, i: number, ap: Vector3, s: number): void {
    const o = i * 16
    for (let q = 0; q < 12; q++) if (q % 4 !== 3) arr[o + q] *= s
    arr[o + 12] = ap.x + (arr[o + 12] - ap.x) * s
    arr[o + 13] = ap.y + (arr[o + 13] - ap.y) * s
    arr[o + 14] = ap.z + (arr[o + 14] - ap.z) * s
  }

  // ------------------------------------------------------------ 脚の影

  /** 節 P → Q の影（太陽の向きに地面へ投げる）。P が null なら消す */
  private shadowQuad(q: number, P: Vector3 | null, Q: Vector3 | null, w: number, strength: number): void {
    const pos = this.shadowPos
    const sh = this.shadowShade
    const o = q * 12
    if (!P || !Q || strength <= 0) {
      for (let k = 0; k < 12; k++) {
        pos[o + k] = 0
        sh[o + k] = 0
      }
      return
    }
    const hp = Math.max(0, P.y - this.plane(P.x, P.z))
    const hq = Math.max(0, Q.y - this.plane(Q.x, Q.z))
    const kx = -SUN.x / SUN.y
    const kz = -SUN.z / SUN.y
    const px = P.x + kx * hp
    const pz = P.z + kz * hp
    const qx = Q.x + kx * hq
    const qz = Q.z + kz * hq
    let dx = qx - px
    let dz = qz - pz
    const l = Math.hypot(dx, dz)
    if (l < 1e-5) {
      dx = 1
      dz = 0
    } else {
      dx /= l
      dz /= l
    }
    const nx = -dz
    const nz = dx
    const softP = Math.min(1, hp / 0.03)
    const softQ = Math.min(1, hq / 0.03)
    const wp = w * (1 + softP * 1.5)
    const wq = w * (1 + softQ * 1.5)
    // 端を少し延ばす（丸い端の代わり）
    const ex = dx * w * 0.6
    const ez = dz * w * 0.6
    const yp = this.plane(px, pz) + 0.0025
    const yq = this.plane(qx, qz) + 0.0025
    const dp = 0.5 * (1 - 0.55 * softP)
    const dq = 0.5 * (1 - 0.55 * softQ)
    const set = (vi: number, x: number, y: number, z: number, s: number, d: number, soft: number) => {
      pos[o + vi * 3] = x
      pos[o + vi * 3 + 1] = y
      pos[o + vi * 3 + 2] = z
      sh[o + vi * 3] = s
      sh[o + vi * 3 + 1] = d
      sh[o + vi * 3 + 2] = soft
    }
    set(0, px - ex + nx * wp, yp, pz - ez + nz * wp, -1, dp, softP)
    set(1, px - ex - nx * wp, yp, pz - ez - nz * wp, 1, dp, softP)
    set(2, qx + ex - nx * wq, yq, qz + ez - nz * wq, 1, dq, softQ)
    set(3, qx + ex + nx * wq, yq, qz + ez + nz * wq, -1, dq, softQ)
  }
}

