/**
 * 流木・小枝・クモガイ（Spec §5.G）。
 *
 * - 流木: models/driftwood.glb を白化（c = mix(c, luma·(1, .97, .9)·2.1, .85)、粗さ 0.75〜0.85）。当たりは幹の中心線に
 *   沿ったカプセル（GLB の量子化した頂点から自動で作らない）。遠くの影の代理としてレイヤー 20 にも置く。
 * - 小枝: 先細りの管に wood の 512 のテクスチャ（白化を弱く）。
 * - クモガイ: models/conch.glb（high は LOD0、low は LOD1 の形に LOD0 の材質）。
 */
import { useGLTF } from '@react-three/drei'
import { CapsuleCollider, RigidBody } from '@react-three/rapier'
import { useThree } from '@react-three/fiber'
import { use, useEffect, useMemo } from 'react'
import {
  BufferAttribute,
  BufferGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  TextureLoader,
  Vector3,
  type Texture,
} from 'three'
import { configureTexture, useAssetUrl } from '../../world/assets'
import { LAYER_FAR_SHADOW } from '../../world/constants'
import { debugHooks } from '../../world/debug'
import { useIslandField, type IslandField } from '../../world/islandField'
import type { PlacedProps } from '../../world/layout/props'
import { useQuality, type QualityTier } from '../../world/quality'
import { mulberry32 } from '../../world/rng'
import { patchMaterial } from '../../world/shaderPatch'
import type { ContactSpec, ProbeItem, SkirtSource } from './build'
import { Merger, newPart, placementMatrix, tube, type Part } from './part'

// ---------------------------------------------------------------- GLB の頂点

/** GLB のメッシュの、ノードの変換を掛けた（量子化を戻した）位置・法線・uv と三角形 */
export interface PlainMesh {
  pos: Float32Array
  nrm: Float32Array
  uv: Float32Array
  idx: Uint32Array
  material: MeshStandardMaterial
}

export function plainMeshOf(scene: { traverse: (f: (o: unknown) => void) => void }): PlainMesh {
  let found: Mesh | null = null
  scene.traverse((o) => {
    const m = o as Mesh
    if (!found && m.isMesh) found = m
  })
  if (!found) throw new Error('GLB has no mesh')
  const mesh = found as Mesh
  mesh.updateWorldMatrix(true, false)
  const g = mesh.geometry
  const P = g.getAttribute('position')
  const N = g.getAttribute('normal')
  const U = g.getAttribute('uv')
  const n = P.count
  const pos = new Float32Array(n * 3)
  const nrm = new Float32Array(n * 3)
  const uv = new Float32Array(n * 2)
  const v = new Vector3()
  const nm = new Matrix4().copy(mesh.matrixWorld)
  const nmat = new Matrix4().copy(nm).invert().transpose()
  for (let i = 0; i < n; i++) {
    // getX は正規化した整数を [-1, 1] へ戻す
    v.set(P.getX(i), P.getY(i), P.getZ(i)).applyMatrix4(nm)
    pos[i * 3] = v.x
    pos[i * 3 + 1] = v.y
    pos[i * 3 + 2] = v.z
    if (N) {
      v.set(N.getX(i), N.getY(i), N.getZ(i)).transformDirection(nmat)
      nrm[i * 3] = v.x
      nrm[i * 3 + 1] = v.y
      nrm[i * 3 + 2] = v.z
    }
    if (U) {
      uv[i * 2] = U.getX(i)
      uv[i * 2 + 1] = U.getY(i)
    }
  }
  const index = g.getIndex()
  const idx = new Uint32Array(index ? index.count : n)
  for (let i = 0; i < idx.length; i++) idx[i] = index ? index.getX(i) : i
  return { pos, nrm, uv, idx, material: mesh.material as MeshStandardMaterial }
}

/** 変換 m を掛けた BufferGeometry（法線は逆転置で移す） */
export function transformedGeometry(src: PlainMesh, m: Matrix4, dy = 0): BufferGeometry {
  const n = src.pos.length / 3
  const pos = new Float32Array(n * 3)
  const nrm = new Float32Array(n * 3)
  const v = new Vector3()
  const nmat = new Matrix4().copy(m).invert().transpose()
  for (let i = 0; i < n; i++) {
    v.set(src.pos[i * 3], src.pos[i * 3 + 1], src.pos[i * 3 + 2]).applyMatrix4(m)
    pos[i * 3] = v.x
    pos[i * 3 + 1] = v.y + dy
    pos[i * 3 + 2] = v.z
    v.set(src.nrm[i * 3], src.nrm[i * 3 + 1], src.nrm[i * 3 + 2]).transformDirection(nmat)
    nrm[i * 3] = v.x
    nrm[i * 3 + 1] = v.y
    nrm[i * 3 + 2] = v.z
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(pos, 3))
  g.setAttribute('normal', new BufferAttribute(nrm, 3))
  g.setAttribute('uv', new BufferAttribute(src.uv.slice(), 2))
  g.setIndex(new BufferAttribute(src.idx.slice(), 1))
  g.computeBoundingBox()
  g.computeBoundingSphere()
  return g
}

/** 変換した頂点の最も低い点を地面から −bury m にする y の移動量 */
export function settleDy(field: IslandField, src: PlainMesh, m: Matrix4, bury: number): number {
  const v = new Vector3()
  let minGap = Infinity
  for (let i = 0; i < src.pos.length / 3; i++) {
    v.set(src.pos[i * 3], src.pos[i * 3 + 1], src.pos[i * 3 + 2]).applyMatrix4(m)
    minGap = Math.min(minGap, v.y - field.meshHeightAt(v.x, v.z))
  }
  return -minGap - bury
}

/**
 * 長い物（流木）を幹ごと砂に寝かせる y の移動量。局所の x（長い軸）を 8 区間に分け、区間ごとの最も低い点の
 * 地面からの差の 3 番目に小さい値を −bury にする（下へ伸びた枝の切り株 1 本で幹が浮かないよう、切り株は砂に埋める）。
 */
function settleAlongLength(field: IslandField, src: PlainMesh, m: Matrix4, bury: number): number {
  const nBin = 8
  let xmin = Infinity
  let xmax = -Infinity
  for (let i = 0; i < src.pos.length / 3; i++) {
    xmin = Math.min(xmin, src.pos[i * 3])
    xmax = Math.max(xmax, src.pos[i * 3])
  }
  const mins = new Array<number>(nBin).fill(Infinity)
  const v = new Vector3()
  for (let i = 0; i < src.pos.length / 3; i++) {
    const b = Math.min(nBin - 1, Math.floor(((src.pos[i * 3] - xmin) / Math.max(1e-6, xmax - xmin)) * nBin))
    v.set(src.pos[i * 3], src.pos[i * 3 + 1], src.pos[i * 3 + 2]).applyMatrix4(m)
    mins[b] = Math.min(mins[b], v.y - field.meshHeightAt(v.x, v.z))
  }
  const sorted = mins.filter((g) => Number.isFinite(g)).sort((a, b) => a - b)
  const ref = sorted[Math.min(2, sorted.length - 1)]
  return -ref - bury
}

/** 接地の検査用: 位置を地面からの差の小さい順に並べる */
export function sortedProbe(field: IslandField, pos: ArrayLike<number>): Float32Array {
  const n = pos.length / 3
  const order: Array<[number, number]> = []
  for (let i = 0; i < n; i++) order.push([pos[i * 3 + 1] - field.meshHeightAt(pos[i * 3], pos[i * 3 + 2]), i])
  order.sort((a, b) => a[0] - b[0])
  const out = new Float32Array(n * 3)
  for (let k = 0; k < n; k++) {
    const i = order[k][1]
    out[k * 3] = pos[i * 3]
    out[k * 3 + 1] = pos[i * 3 + 1]
    out[k * 3 + 2] = pos[i * 3 + 2]
  }
  return out
}

// ---------------------------------------------------------------- 材質

const BLEACH = /* glsl */ `
{
  // c = mix(c, luma·(1, .97, .9)·2.1, uBleach) を表示の値（sRGB）で行う（線形の輝度に 2.1 を掛けると暗すぎる）
  float l = pow(max(dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722)), 1e-4), 1.0 / 2.2);
  vec3 cs = pow(diffuseColor.rgb, vec3(1.0 / 2.2));
  cs = mix(cs, min(vec3(l * 2.1) * vec3(1.0, 0.97, 0.9), vec3(0.82)), uBleach);
  diffuseColor.rgb = pow(cs, vec3(2.2));
  // 割れ目（暗い所）は少し残す
  roughnessFactor = mix(0.75, 0.85, islVnoise(vIslWorldPos.xz * 7.0 + vIslWorldPos.y * 3.0));
}
`

function makeWoodMaterial(tier: QualityTier, key: string, map: Texture | null, normalMap: Texture | null, bleach: number): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ map, normalMap, roughness: 0.8, metalness: 0 })
  m.name = key
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'worldPos', 'cloudShadow', 'lightHook', 'skyVis'],
    uniforms: { uBleach: { value: bleach } },
    inject: [{ stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: BLEACH, label: `${key}/bleach` }],
  })
}

const CONCH_COLOR = /* glsl */ `
{
  // 浜で日に焼けた殻: 少し白っぽく、粗く
  float l = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(l) * vec3(1.05, 1.0, 0.92), 0.25) * 1.08;
  roughnessFactor = clamp(roughnessFactor * 1.1, 0.35, 0.9);
}
`

function makeConchMaterial(tier: QualityTier, src: MeshStandardMaterial): MeshStandardMaterial {
  const key = 'props/conch'
  const m = new MeshStandardMaterial({ map: src.map, normalMap: src.normalMap, roughnessMap: src.roughnessMap, roughness: 1, metalness: 0, side: src.side })
  m.name = key
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'worldPos', 'cloudShadow', 'lightHook'],
    inject: [{ stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: CONCH_COLOR, label: `${key}/color` }],
  })
}

// ---------------------------------------------------------------- 置く

interface BuiltWood {
  driftwood: BufferGeometry
  capsules: Array<{ pos: [number, number, number]; quat: [number, number, number, number]; half: number; r: number }>
  sticks: BufferGeometry
  conchMatrices: Matrix4[]
  probes: ProbeItem[]
  contacts: ContactSpec[]
}

const UP = new Vector3(0, 1, 0)

function buildWood(field: IslandField, placed: PlacedProps, drift: PlainMesh, conch: PlainMesh, probe: boolean): BuiltWood {
  const probes: ProbeItem[] = []
  const contacts: ContactSpec[] = []
  // 流木: 長い軸（GLB の x）を yaw へ、地面の法線へ 70 % 傾け、高さの 8 % 埋める
  const dw = placed.driftwood
  const m = new Matrix4()
  placementMatrix(field, dw.x, dw.z, dw.yaw, 1, null, 0.7, m)
  let minY = Infinity
  let maxY = -Infinity
  {
    const v = new Vector3()
    for (let i = 0; i < drift.pos.length / 3; i++) {
      v.set(drift.pos[i * 3], drift.pos[i * 3 + 1], drift.pos[i * 3 + 2]).applyMatrix4(m)
      minY = Math.min(minY, v.y)
      maxY = Math.max(maxY, v.y)
    }
  }
  const dy = settleAlongLength(field, drift, m, 0.08 * (maxY - minY))
  const driftwood = transformedGeometry(drift, m, dy)
  if (probe) probes.push({ label: 'wood:driftwood', positions: sortedProbe(field, driftwood.getAttribute('position').array) })
  // 当たり: 幹を x に沿って 6 区間に切り、区間ごとの中心と半径でカプセル
  const capsules: BuiltWood['capsules'] = []
  {
    const pos = driftwood.getAttribute('position').array as Float32Array
    // 局所の x（GLB の長い軸）で区間に分ける
    const inv = new Matrix4().copy(m).invert()
    const v = new Vector3()
    const nSeg = 6
    let xmin = Infinity
    let xmax = -Infinity
    for (let i = 0; i < drift.pos.length / 3; i++) {
      xmin = Math.min(xmin, drift.pos[i * 3])
      xmax = Math.max(xmax, drift.pos[i * 3])
    }
    const cent: Vector3[] = []
    const rad: number[] = []
    for (let s = 0; s < nSeg; s++) {
      const a = xmin + ((xmax - xmin) * s) / nSeg
      const b = xmin + ((xmax - xmin) * (s + 1)) / nSeg
      const c = new Vector3()
      let cnt = 0
      for (let i = 0; i < pos.length / 3; i++) {
        v.set(pos[i * 3], pos[i * 3 + 1] - dy, pos[i * 3 + 2]).applyMatrix4(inv)
        if (v.x < a || v.x >= b) continue
        c.add(new Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]))
        cnt++
      }
      if (cnt < 8) continue
      c.multiplyScalar(1 / cnt)
      let rr = 0
      for (let i = 0; i < pos.length / 3; i++) {
        v.set(pos[i * 3], pos[i * 3 + 1] - dy, pos[i * 3 + 2]).applyMatrix4(inv)
        if (v.x < a || v.x >= b) continue
        rr += Math.hypot(pos[i * 3 + 1] - c.y, (pos[i * 3] - c.x) * 0.3 + (pos[i * 3 + 2] - c.z) * 0.3)
      }
      cent.push(c)
      rad.push(Math.min(0.45, Math.max(0.08, (rr / cnt) * 0.85)))
    }
    for (let s = 0; s < cent.length - 1; s++) {
      const a = cent[s]
      const b = cent[s + 1]
      const d = new Vector3().subVectors(b, a)
      const len = d.length()
      const q = new Quaternion().setFromUnitVectors(UP, d.normalize())
      const mid = new Vector3().addVectors(a, b).multiplyScalar(0.5)
      const r = (rad[s] + rad[s + 1]) / 2
      capsules.push({ pos: [mid.x, mid.y, mid.z], quat: [q.x, q.y, q.z, q.w], half: Math.max(0.01, len / 2), r })
    }
    for (let s = 0; s < cent.length; s++) contacts.push({ x: cent[s].x, y: field.meshHeightAt(cent[s].x, cent[s].z), z: cent[s].z, r: rad[s] * 1.3, h: rad[s] * 1.6, directional: false })
  }
  // 小枝
  const sm = new Merger()
  for (const s of placed.sticks) {
    const part = stickPart(s.seed, s.length, s.radius)
    const mm = new Matrix4()
    placementMatrix(field, s.x, s.z, s.yaw, 1, null, 1, mm)
    const rec = sm.add(field, part, mm, 0.25, () => ({ ground: [0, 0, 0, 0], item: [0, 0, 0, 0] }), 'stick', s.x, s.z, s.length * 0.5)
    if (probe) probes.push({ label: 'wood:stick', positions: sm.probePositions(field, rec) })
    contacts.push({ x: s.x, y: field.meshHeightAt(s.x, s.z), z: s.z, r: s.radius * 3, h: s.radius * 2, directional: false })
  }
  const sticks = sm.build({})
  // 模様の座標を uv へ（周 0.25 m、長さ 1 m で 1 回）
  {
    const pat = sticks.getAttribute('aPat').array as Float32Array
    const uv = new Float32Array(pat.length)
    for (let i = 0; i < pat.length; i += 2) {
      uv[i] = pat[i] / 0.25
      uv[i + 1] = pat[i + 1] / 1.0
    }
    sticks.setAttribute('uv', new BufferAttribute(uv, 2))
  }
  // クモガイ（GLB は 14 cm、寝た姿勢）
  const conchMatrices: Matrix4[] = []
  for (const c of placed.conchs) {
    const r = mulberry32(c.seed)
    const mm = new Matrix4()
    const rest = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), r() < 0.3 ? Math.PI : 0)
    placementMatrix(field, c.x, c.z, c.yaw, c.size / 0.14, rest, 1, mm)
    let lo = Infinity
    let hi = -Infinity
    const v = new Vector3()
    for (let i = 0; i < conch.pos.length / 3; i++) {
      v.set(conch.pos[i * 3], conch.pos[i * 3 + 1], conch.pos[i * 3 + 2]).applyMatrix4(mm)
      lo = Math.min(lo, v.y)
      hi = Math.max(hi, v.y)
    }
    const d = settleDy(field, conch, mm, c.bury * (hi - lo))
    mm.premultiply(new Matrix4().makeTranslation(0, d, 0))
    conchMatrices.push(mm)
    if (probe) {
      const g = transformedGeometry(conch, mm)
      probes.push({ label: 'wood:conch', positions: sortedProbe(field, g.getAttribute('position').array) })
      g.dispose()
    }
    contacts.push({ x: c.x, y: field.meshHeightAt(c.x, c.z), z: c.z, r: c.size * 0.45, h: c.size * 0.35, directional: false })
  }
  return { driftwood, capsules, sticks, conchMatrices, probes, contacts }
}

/** 小枝（先細り、少し曲がる、節） */
function stickPart(seed: number, length: number, radius: number): Part {
  const r = mulberry32(seed)
  const p = newPart()
  const segs = 8
  const pts: Array<[number, number, number]> = []
  const bend = (r() * 2 - 1) * 0.08
  for (let i = 0; i <= segs; i++) {
    const t = i / segs
    pts.push([(t - 0.5) * length, Math.sin(t * Math.PI) * bend * length * 0.2, Math.sin(t * 3 + seed) * bend * length])
  }
  tube(p, pts, (t, a) => radius * (1 - 0.45 * t) * (1 + 0.06 * Math.sin(a * 2 + t * 30)), 7, {})
  // 小さな枝の付け根
  const i = 2 + Math.floor(r() * 4)
  const o = pts[i]
  const a = r() * Math.PI * 2
  const bl = length * (0.12 + 0.15 * r())
  tube(
    p,
    [
      [o[0], o[1], o[2]],
      [o[0] + bl * 0.7, o[1] + Math.sin(a) * bl * 0.5, o[2] + Math.cos(a) * bl * 0.7],
    ],
    (t) => radius * 0.45 * (1 - 0.5 * t),
    5,
    {},
  )
  return p
}

export function woodSkirts(placed: PlacedProps): SkirtSource[] {
  const dw = placed.driftwood
  const out: SkirtSource[] = [{ x: dw.x, z: dw.z, rx: 1.9, rz: 0.42, yaw: dw.yaw, h: 0.02 }]
  for (const c of placed.conchs) out.push({ x: c.x, z: c.z, rx: c.size * 0.55, rz: c.size * 0.4, yaw: c.yaw, h: 0.012 })
  return out
}

const cache = new Map<string, BuiltWood>()

function useWoodAssets(tier: QualityTier) {
  const url = useAssetUrl()
  const drift = useGLTF(url('models/driftwood.glb'), false, false)
  const conch0 = useGLTF(url('models/conch.glb'), false, false)
  const conch1 = useGLTF(url('models/conch_lod1.glb'), false, false)
  const gl = useThree((s) => s.gl)
  const wood = use(loadWoodTextures(url('tex/512/wood_color.jpg'), url('tex/512/wood_normal.jpg')))
  const textures = useMemo(() => {
    configureTexture(wood.color, 'color', gl, tier)
    configureTexture(wood.normal, 'data', gl, tier)
    return wood
  }, [wood, gl, tier])
  return { drift, conch0, conch1, textures }
}

const texCache = new Map<string, Promise<{ color: Texture; normal: Texture }>>()

function loadWoodTextures(colorUrl: string, normalUrl: string): Promise<{ color: Texture; normal: Texture }> {
  const key = `${colorUrl}|${normalUrl}`
  let p = texCache.get(key)
  if (!p) {
    const loader = new TextureLoader()
    p = Promise.all([loader.loadAsync(colorUrl), loader.loadAsync(normalUrl)]).then(([color, normal]) => ({ color, normal }))
    texCache.set(key, p)
  }
  return p
}

export interface WoodData {
  built: BuiltWood
  driftPlain: PlainMesh
  conchPlain: PlainMesh
  /** 遠くのクモガイの形（LOD1） */
  conchFar: PlainMesh
  conchSrc: MeshStandardMaterial
  textures: { color: Texture; normal: Texture }
}

/** 流木・小枝・クモガイの素材を読み、置き方を作る（index が接触の影をまとめるため、親で呼ぶ） */
export function useWoodData(placed: PlacedProps): WoodData {
  const field = useIslandField()
  const { tier } = useQuality()
  const probe = debugHooks.probe === 'grounding'
  const { drift, conch0, conch1, textures } = useWoodAssets(tier)
  const driftPlain = useMemo(() => plainMeshOf(drift.scene), [drift])
  const conchPlain = useMemo(() => plainMeshOf((tier === 'high' ? conch0 : conch1).scene), [conch0, conch1, tier])
  const conchFar = useMemo(() => plainMeshOf(conch1.scene), [conch1])
  const conchSrc = useMemo(() => plainMeshOf(conch0.scene).material, [conch0])
  const built = useMemo(() => {
    const key = `${tier}|${probe ? 1 : 0}`
    let b = cache.get(key)
    if (!b) {
      b = buildWood(field, placed, driftPlain, conchPlain, probe)
      cache.set(key, b)
    }
    return b
  }, [field, placed, driftPlain, conchPlain, tier, probe])
  return { built, driftPlain, conchPlain, conchFar, conchSrc, textures }
}

export function WoodProps({ data }: { data: WoodData }) {
  const { tier } = useQuality()
  const probe = debugHooks.probe === 'grounding'
  const { built, driftPlain, conchPlain, conchSrc, textures } = data
  const mats = useMemo(
    () => ({
      drift: makeWoodMaterial(tier, 'props/driftwood', driftPlain.material.map, driftPlain.material.normalMap, 0.85),
      stick: makeWoodMaterial(tier, 'props/stick', textures.color, textures.normal, 0.6),
      conch: makeConchMaterial(tier, conchSrc),
    }),
    [tier, driftPlain, textures, conchSrc],
  )
  useEffect(
    () => () => {
      for (const m of Object.values(mats)) m.dispose()
    },
    [mats],
  )
  // クモガイ: high は V07 から 6 m 以内だけ LOD0、ほかは LOD1（材質は LOD0 のものを使い回す）
  const conchMeshes = useMemo(() => {
    const near: Matrix4[] = []
    const far: Matrix4[] = []
    const p = new Vector3()
    for (const m of built.conchMatrices) {
      p.setFromMatrixPosition(m)
      ;(tier === 'high' && Math.hypot(p.x + 7.2, p.z + 24.8) < 6 ? near : far).push(m)
    }
    const out: Array<InstancedMesh<BufferGeometry, MeshStandardMaterial>> = []
    const make = (plain: PlainMesh, list: Matrix4[], name: string) => {
      if (list.length === 0) return
      const g = new BufferGeometry()
      g.setAttribute('position', new BufferAttribute(plain.pos, 3))
      g.setAttribute('normal', new BufferAttribute(plain.nrm, 3))
      g.setAttribute('uv', new BufferAttribute(plain.uv, 2))
      g.setIndex(new BufferAttribute(plain.idx, 1))
      const im = new InstancedMesh(g, mats.conch, list.length)
      list.forEach((m, i) => im.setMatrixAt(i, m))
      im.instanceMatrix.needsUpdate = true
      im.computeBoundingSphere()
      im.castShadow = true
      im.receiveShadow = true
      im.name = name
      out.push(im)
    }
    make(conchPlain, near, 'props/conch/lod0')
    make(data.conchFar, far, 'props/conch/lod1')
    return out
  }, [conchPlain, data.conchFar, mats, built, tier])
  useEffect(
    () => () => {
      for (const m of conchMeshes) {
        m.geometry.dispose()
        m.dispose()
      }
    },
    [conchMeshes],
  )
  const probeMeshes = useMemo(() => {
    if (!probe) return null
    return built.probes.map((p) => {
      const g = new BufferGeometry()
      g.setAttribute('position', new BufferAttribute(p.positions, 3))
      g.computeBoundingBox()
      return { label: p.label, g }
    })
  }, [built, probe])
  return (
    <group name="props/wood">
      <mesh
        name="props/driftwood"
        geometry={built.driftwood}
        material={mats.drift}
        castShadow
        receiveShadow
        onUpdate={(o) => o.layers.enable(LAYER_FAR_SHADOW)}
      />
      <RigidBody type="fixed" colliders={false} name="driftwoodCollider">
        {built.capsules.map((c, i) => (
          <CapsuleCollider key={i} args={[c.half, c.r]} position={c.pos} quaternion={c.quat} friction={0.9} />
        ))}
      </RigidBody>
      <mesh name="props/sticks" geometry={built.sticks} material={mats.stick} castShadow receiveShadow />
      {conchMeshes.map((m) => (
        <primitive key={m.name} object={m} />
      ))}
      {probeMeshes?.map((p, i) => (
        <mesh key={`${p.label}${i}`} name={p.label} geometry={p.g} visible={false} userData={{ grounding: { label: p.label } }} />
      ))}
    </group>
  )
}
