/**
 * 岬の岩・ビーチロック・潮だまり（Spec §5.G）。
 *
 * - 岩: models/rock_a・b・c.glb の量子化を戻した頂点を、岩ごとに core.ts の大きさへ軸ごとに拡大して世界の座標で焼き、
 *   モデルごとに 1 つのメッシュにまとめる（描画 3）。向きは yaw と、ゆがみの少ない方の 90° 回り。上面の塊の重心を
 *   岩の中心に置き、最も高い点を top にする。地形の台（heightCoast、上面 − 0.2 m）の上では上向きの面を台の 5 cm 上まで
 *   持ち上げ、台が岩を突き抜けないようにする。
 * - 材質: islRockAlbedo（GLB の色の輝度の濃淡 × 石灰岩の基準、高さの帯）、GLB の法線と AO、配列の coral の法線を
 *   0.6 m の三方向投影で重ね（穴）、足元 15 cm の上向きの面は砂、水の下は islUnderwater。
 * - 当たり: 岩ごとの凸包（世界の座標の頂点から作る。GLB の属性から自動で作らない）。
 * - ビーチロック: 縁を欠いた板（1 枚 500 三角形以下）、海側へ tiltDeg 傾け、厚さの 40 % 埋める。
 * - 潮だまり: 縁の最も低い所より 8 cm 下の静かな水面。
 */
import { useGLTF } from '@react-three/drei'
import { ConvexHullCollider, RigidBody } from '@react-three/rapier'
import { useEffect, useMemo } from 'react'
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Euler,
  Matrix4,
  MeshStandardMaterial,
  Quaternion,
  Vector3,
  type DataArrayTexture,
  type Texture,
} from 'three'
import { useAssetUrl } from '../../world/assets'
import { ASSET_STATS } from '../../world/assetStats'
import { LAYER_FAR_SHADOW } from '../../world/constants'
import { debugHooks } from '../../world/debug'
import { useIslandField, type IslandField } from '../../world/islandField'
import { BEACH_ROCKS, ROCKS, TIDE_POOL, type BeachRockSpec, type RockModel, type RockSpec } from '../../world/layout/core'
import { useQuality, type QualityTier } from '../../world/quality'
import { mulberry32 } from '../../world/rng'
import { patchMaterial } from '../../world/shaderPatch'
import { useMaterialArrays, type MaterialArrays } from '../../world/textureArrays'
import { plainMeshOf, sortedProbe, type PlainMesh } from './wood'

const MODELS: readonly RockModel[] = ['rock_a', 'rock_b', 'rock_c']
const UPV = new Vector3(0, 1, 0)

// ---------------------------------------------------------------- 材質

const RK_V = /* glsl */ `
attribute vec4 aRk;
varying vec4 vRk;
varying vec3 vRkN;
varying float vRkZW;
`
const RK_V_MAIN = /* glsl */ `
vRk = aRk;
vRkN = normalize(mat3(modelMatrix) * objectNormal);
{
  vec4 cA = islCoastA(vIslWorldPos.xz);
  float cE = max(islCoastB(vIslWorldPos.xz).r, 0.3);
  float cu; int ck;
  float cR = swRunup(cA.a, cE, vIslWorldPos.xz, cu, ck);
  vRkZW = islWaterLevel(cR, cA.g) - vIslWorldPos.y;
}
`
const RK_F = /* glsl */ `
varying vec4 vRk;
varying vec3 vRkN;
varying float vRkZW;
float islRkSand = 0.0;
`
/** 色と粗さ（diffuseColor は GLB の色テクスチャを掛けた後。ビーチロックは配列の rock の色） */
const RK_COLOR = /* glsl */ `
{
  vec3 nG = normalize(vRkN);
#ifdef ISL_RK_BEACH
  vec3 tc = islTriSample(uRkCol, ISL_RK_LR, vIslWorldPos, nG, 1.2).rgb;
  float lumT = dot(tc, vec3(0.2126, 0.7152, 0.0722)) / ISL_RK_LUM;
#else
  float lumT = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722)) / ISL_RK_LUM;
#endif
  float rr;
  vec3 alb = islRockAlbedo(vIslWorldPos, nG, lumT, rr);
#ifdef ISL_RK_BEACH
  // 板の割れ目（暗い細い線）
  float cr = abs(islVnoise(vIslWorldPos.xz * 1.6 + vRk.y * 13.0) - 0.5);
  alb *= mix(0.55, 1.0, smoothstep(0.0, 0.03, cr));
#endif
  // 足元 15 cm の上向きの面は砂（遡上の水位より下は濡れた砂）
  float gap = vRk.x + 0.05 * (islVnoise(vIslWorldPos.xz * 9.0) - 0.5);
  float sc = (1.0 - smoothstep(0.06, 0.15, gap)) * smoothstep(0.55, 0.8, nG.y);
  vec3 sand = vec3(0.56, 0.52, 0.46) * mix(1.0, 0.62, smoothstep(-0.15, 0.05, vRkZW));
  alb = mix(alb, sand, sc);
  rr = mix(rr, 0.9, sc);
  diffuseColor.rgb = alb;
  roughnessFactor = rr;
  islRkSand = sc;
}
`
/** 穴: 配列の coral の法線を GLB の法線へ重ねる（世界の座標で、幾何の法線からのずれを足す） */
const RK_NORMAL = /* glsl */ `
{
  vec3 nG = normalize(vRkN);
  vec3 nM = islViewToWorldN(normal);
  vec3 cn = islTriNormal(uRkNrm, ISL_RK_LC, vIslWorldPos, nG, 0.6, 1.0);
  normal = islWorldToViewN(normalize(nM + (cn - nG) * (1.0 - islRkSand)));
}
`
/** 水の下: islUnderwater は色について一次なので、倍率 M と足す分 A に分けて光へ掛ける */
const RK_WATER = /* glsl */ `
if (vRkZW > 0.0) {
  vec3 nW = islViewToWorldN(normal);
  vec2 sl = islWaterSlope(vIslWorldPos.xz);
  vec3 A0 = islUnderwater(vec3(0.0), vIslWorldPos, nW, vRkZW, sl);
  vec3 M = islUnderwater(vec3(1.0), vIslWorldPos, nW, vRkZW, sl) - A0;
  reflectedLight.directDiffuse *= M;
  reflectedLight.directSpecular *= M;
  material.diffuseColor *= M;
  reflectedLight.indirectDiffuse += A0;
}
`

function fl(v: number): string {
  const s = String(v)
  return /[.e]/.test(s) ? s : `${s}.0`
}

function makeRockMaterial(tier: QualityTier, key: string, arrays: MaterialArrays, glb: MeshStandardMaterial | null, lum: number): MeshStandardMaterial {
  const m = new MeshStandardMaterial({
    map: glb?.map ?? null,
    normalMap: glb?.normalMap ?? null,
    // ARM の R が AO（three の aoMap は R を読む）。粗さは islRockAlbedo が決める
    aoMap: (glb?.roughnessMap as Texture | null) ?? null,
    aoMapIntensity: 1,
    roughness: 0.8,
    metalness: 0,
    side: glb ? DoubleSide : DoubleSide,
  })
  if (glb?.normalScale) m.normalScale.copy(glb.normalScale)
  m.name = key
  const uniforms: Record<string, { value: DataArrayTexture }> = {
    uRkNrm: {
      get value() {
        return arrays.normal
      },
      set value(_v: DataArrayTexture) {
        // 配列は textureArrays が持つ
      },
    },
  }
  if (!glb)
    uniforms.uRkCol = {
      get value() {
        return arrays.color
      },
      set value(_v: DataArrayTexture) {
        // 同上
      },
    }
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'worldPos', 'cloudShadow', 'lightHook', 'coast', 'swash', 'underwater', 'triplanar', 'rock'],
    defines: {
      ISL_RK_LUM: fl(lum),
      ISL_RK_LC: fl(arrays.layer.coral),
      ISL_RK_LR: fl(arrays.layer.rock),
      ...(glb ? {} : { ISL_RK_BEACH: '' }),
    },
    uniforms,
    inject: [
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: RK_V, label: `${key}/v` },
      { stage: 'vertex', anchor: '#include <project_vertex>', where: 'after', code: RK_V_MAIN, label: `${key}/vmain` },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: RK_F, label: `${key}/f` },
      { stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: RK_COLOR, label: `${key}/color` },
      { stage: 'fragment', anchor: '#include <normal_fragment_maps>', where: 'after', code: RK_NORMAL, label: `${key}/normal` },
      { stage: 'fragment', anchor: '#include <lights_fragment_maps>', where: 'after', code: RK_WATER, label: `${key}/water` },
    ],
  })
}

// ---------------------------------------------------------------- 岩を焼く

interface RockBake {
  /** モデルごとのまとめた形 */
  geo: Partial<Record<RockModel, BufferGeometry>>
  /** 当たりの凸包（岩ごと） */
  hulls: Float32Array[]
  probes: Array<{ label: string; positions: Float32Array }>
  /** 台が岩を突き抜ける量の検査（岩ごとの、台の上の点のうち岩より上にある割合と最大の差） */
  poke: Array<{ id: string; lifted: number; maxLift: number }>
}

/** モデルの境界（量子化を戻した後） */
function boundsOf(src: PlainMesh): { min: Vector3; max: Vector3 } {
  const min = new Vector3(Infinity, Infinity, Infinity)
  const max = new Vector3(-Infinity, -Infinity, -Infinity)
  const v = new Vector3()
  for (let i = 0; i < src.pos.length / 3; i++) {
    v.set(src.pos[i * 3], src.pos[i * 3 + 1], src.pos[i * 3 + 2])
    min.min(v)
    max.max(v)
  }
  return { min, max }
}

/** 上面の塊（上 30 % の高さの頂点）の xz の重心 */
function topCentroid(src: PlainMesh, b: { min: Vector3; max: Vector3 }): [number, number] {
  const cut = b.max.y - 0.3 * (b.max.y - b.min.y)
  let sx = 0
  let sz = 0
  let n = 0
  for (let i = 0; i < src.pos.length / 3; i++) {
    if (src.pos[i * 3 + 1] < cut) continue
    sx += src.pos[i * 3]
    sz += src.pos[i * 3 + 2]
    n++
  }
  return n > 0 ? [sx / n, sz / n] : [(b.min.x + b.max.x) / 2, (b.min.z + b.max.z) / 2]
}

function bakeRock(field: IslandField, spec: RockSpec, src: PlainMesh): { pos: Float32Array; nrm: Float32Array; uv: Float32Array; idx: Uint32Array; rk: Float32Array; lifted: number; maxLift: number } {
  const b = boundsOf(src)
  const ext = new Vector3().subVectors(b.max, b.min)
  // 90° 回すと x と z の大きさが入れ替わる。軸ごとの拡大の比のばらつきが小さい方を選ぶ
  const spread = (sx: number, sy: number, sz: number) => {
    const l = [Math.log(sx), Math.log(sy), Math.log(sz)]
    return Math.max(...l) - Math.min(...l)
  }
  const s0 = [spec.size[0] / ext.x, spec.size[1] / ext.y, spec.size[2] / ext.z]
  const s1 = [spec.size[0] / ext.z, spec.size[1] / ext.y, spec.size[2] / ext.x]
  const turn = spread(s1[0], s1[1], s1[2]) < spread(s0[0], s0[1], s0[2])
  const [cx, cz] = topCentroid(src, b)
  // モデルの局所: 重心を原点へ、最も高い点を 0 へ → (turn なら 90° 回して) 軸ごとに拡大 → yaw → 世界の位置
  const m = new Matrix4().makeTranslation(-cx, -b.max.y, -cz)
  if (turn) m.premultiply(new Matrix4().makeRotationY(Math.PI / 2))
  // 軸ごとの拡大は幾何平均の 0.8〜1.25 倍に抑える（Spec §5.G の 0.7〜1.4 の内側。core.ts の大きさは GLB の形より背が高く、そのまま合わせると
  // 縦に 2〜3 倍伸びて筋が立つ）
  const raw = turn ? s1 : s0
  const gm = Math.cbrt(raw[0] * raw[1] * raw[2])
  const sc = raw.map((v) => gm * Math.min(1.25, Math.max(0.8, v / gm)))
  m.premultiply(new Matrix4().makeScale(sc[0], sc[1], sc[2]))
  const height = ext.y * sc[1]
  m.premultiply(new Matrix4().makeRotationY((-spec.yawDeg * Math.PI) / 180))
  m.premultiply(new Matrix4().makeTranslation(spec.x, spec.top, spec.z))
  const nmat = new Matrix4().copy(m).invert().transpose()
  const n = src.pos.length / 3
  const pos = new Float32Array(n * 3)
  const nrm = new Float32Array(n * 3)
  const rk = new Float32Array(n * 4)
  const v = new Vector3()
  const r = mulberry32(spec.id.charCodeAt(1) * 97)
  const seed = r()
  let lifted = 0
  let maxLift = 0
  for (let i = 0; i < n; i++) {
    v.set(src.pos[i * 3], src.pos[i * 3 + 1], src.pos[i * 3 + 2]).applyMatrix4(m)
    const nv = new Vector3(src.nrm[i * 3], src.nrm[i * 3 + 1], src.nrm[i * 3 + 2]).transformDirection(nmat)
    const ground = field.meshHeightAt(v.x, v.z)
    const natural = field.height(v.x, v.z)
    // 台（地形を上面 − 0.2 m まで持ち上げた所）の中で台より低い点は、台の 5 cm 上まで持ち上げる（台が岩を突き抜けない）。
    // 持ち上げた点の法線は上へ寄せる
    if (ground - natural > 0.03 && v.y < ground + 0.05 && v.y > ground - 0.8) {
      const d = ground + 0.05 - v.y
      lifted++
      maxLift = Math.max(maxLift, d)
      v.y = ground + 0.05
      nv.lerp(UPV, 0.7).normalize()
    }
    // 下の半分で地面より上に出た点は、地面の 8 cm 下へ引き下ろす（斜面で岩の裾が浮かない）
    const hf = (v.y - (spec.top - height)) / height
    if (hf < 0.5 && v.y > ground - 0.08) {
      const w = 1 - hf / 0.5
      v.y += w * Math.min(0, ground - 0.08 - v.y)
    }
    // 地面の深くに埋まった部分（見えない）は地面の 0.25 × 高さ 下で平らにする（接地の検査の最も低い点）
    v.y = Math.max(v.y, ground - 0.25 * height)
    pos[i * 3] = v.x
    pos[i * 3 + 1] = v.y
    pos[i * 3 + 2] = v.z
    nrm[i * 3] = nv.x
    nrm[i * 3 + 1] = nv.y
    nrm[i * 3 + 2] = nv.z
    rk[i * 4] = v.y - natural
    rk[i * 4 + 1] = seed
  }
  return { pos, nrm, uv: src.uv, idx: src.idx, rk, lifted, maxLift }
}

function mergeInto(list: Array<{ pos: Float32Array; nrm: Float32Array; uv: Float32Array; idx: Uint32Array; rk: Float32Array }>): BufferGeometry {
  let nv = 0
  let ni = 0
  for (const p of list) {
    nv += p.pos.length / 3
    ni += p.idx.length
  }
  const pos = new Float32Array(nv * 3)
  const nrm = new Float32Array(nv * 3)
  const uv = new Float32Array(nv * 2)
  const rk = new Float32Array(nv * 4)
  const idx = new Uint32Array(ni)
  let ov = 0
  let oi = 0
  for (const p of list) {
    pos.set(p.pos, ov * 3)
    nrm.set(p.nrm, ov * 3)
    uv.set(p.uv, ov * 2)
    rk.set(p.rk, ov * 4)
    for (let k = 0; k < p.idx.length; k++) idx[oi + k] = p.idx[k] + ov
    ov += p.pos.length / 3
    oi += p.idx.length
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(pos, 3))
  g.setAttribute('normal', new BufferAttribute(nrm, 3))
  g.setAttribute('uv', new BufferAttribute(uv, 2))
  g.setAttribute('aRk', new BufferAttribute(rk, 4))
  g.setIndex(new BufferAttribute(idx, 1))
  g.computeBoundingBox()
  g.computeBoundingSphere()
  return g
}

function bakeRocks(field: IslandField, tier: QualityTier, src: Record<RockModel, PlainMesh>, probe: boolean): RockBake {
  const per: Partial<Record<RockModel, Array<ReturnType<typeof bakeRock>>>> = {}
  const hulls: Float32Array[] = []
  const probes: RockBake['probes'] = []
  const poke: RockBake['poke'] = []
  for (const spec of ROCKS) {
    if (tier === 'low' && !spec.low) continue
    const r = bakeRock(field, spec, src[spec.model])
    ;(per[spec.model] ??= []).push(r)
    // 凸包は頂点を間引いて（最大 600 点）
    const step = Math.max(1, Math.floor(r.pos.length / 3 / 600))
    const h: number[] = []
    for (let i = 0; i < r.pos.length / 3; i += step) h.push(r.pos[i * 3], r.pos[i * 3 + 1], r.pos[i * 3 + 2])
    hulls.push(new Float32Array(h))
    if (probe) probes.push({ label: `rock:${spec.id}`, positions: sortedProbe(field, r.pos) })
    poke.push({ id: spec.id, lifted: r.lifted, maxLift: Math.round(r.maxLift * 1000) / 1000 })
  }
  const geo: RockBake['geo'] = {}
  for (const k of MODELS) if (per[k]) geo[k] = mergeInto(per[k])
  return { geo, hulls, probes, poke }
}

// ---------------------------------------------------------------- ビーチロック

/** 縁を欠いた板（上面の扇 5 輪 × 24、側面、底）。局所: 長さ x・幅 z、上面 y = 0 */
function beachRockPart(spec: BeachRockSpec): { pos: number[]; nrm: number[]; idx: number[] } {
  const r = mulberry32(Math.round(spec.x * 131 + spec.z * 17))
  const na = 24
  const nr = 5
  const a = spec.length / 2
  const b = spec.width / 2
  const t = spec.thickness
  // 縁の半径の倍率（欠け: ランダムな凹み）
  const chip: number[] = []
  const phase = r() * 6.28
  for (let k = 0; k < na; k++) {
    const ang = (k / na) * Math.PI * 2
    let s = 1 + 0.06 * Math.sin(ang * 3 + phase) + 0.05 * Math.sin(ang * 7 + phase * 2)
    if (r() < 0.25) s -= 0.08 + 0.1 * r()
    chip.push(s)
  }
  const pos: number[] = []
  const nrm: number[] = []
  const idx: number[] = []
  const top = (x: number, z: number) => 0.012 * Math.sin(x * 5.1 + phase) * Math.cos(z * 6.3) + 0.008 * Math.sin(x * 13 + z * 11)
  // 上面
  pos.push(0, top(0, 0), 0)
  nrm.push(0, 1, 0)
  for (let i = 1; i <= nr; i++) {
    const f = i / nr
    for (let k = 0; k < na; k++) {
      const ang = (k / na) * Math.PI * 2
      const x = Math.cos(ang) * a * chip[k] * f
      const z = Math.sin(ang) * b * chip[k] * f
      // 縁へ丸める
      const y = top(x, z) - (f > 0.8 ? ((f - 0.8) / 0.2) ** 2 * 0.35 * t : 0)
      pos.push(x, y, z)
      nrm.push(0, 1, 0)
    }
  }
  for (let k = 0; k < na; k++) idx.push(0, 1 + ((k + 1) % na), 1 + k)
  for (let i = 1; i < nr; i++) {
    const o0 = 1 + (i - 1) * na
    const o1 = 1 + i * na
    for (let k = 0; k < na; k++) {
      const k1 = (k + 1) % na
      idx.push(o0 + k, o0 + k1, o1 + k, o0 + k1, o1 + k1, o1 + k)
    }
  }
  // 側面（縁から下へ）と底
  const rimO = 1 + (nr - 1) * na
  const botO = pos.length / 3
  for (let k = 0; k < na; k++) {
    const ang = (k / na) * Math.PI * 2
    const x = Math.cos(ang) * a * chip[k] * 0.97
    const z = Math.sin(ang) * b * chip[k] * 0.97
    pos.push(x, -t, z)
    nrm.push(Math.cos(ang), -0.3, Math.sin(ang))
  }
  for (let k = 0; k < na; k++) {
    const k1 = (k + 1) % na
    idx.push(rimO + k, rimO + k1, botO + k, rimO + k1, botO + k1, botO + k)
  }
  const cB = pos.length / 3
  pos.push(0, -t, 0)
  nrm.push(0, -1, 0)
  for (let k = 0; k < na; k++) idx.push(cB, botO + k, botO + ((k + 1) % na))
  return { pos, nrm, idx }
}

function bakeBeachRocks(field: IslandField, tier: QualityTier, probe: boolean): { geo: BufferGeometry; hulls: Float32Array[]; probes: RockBake['probes'] } {
  const list: Array<{ pos: Float32Array; nrm: Float32Array; uv: Float32Array; idx: Uint32Array; rk: Float32Array }> = []
  const hulls: Float32Array[] = []
  const probes: RockBake['probes'] = []
  const v = new Vector3()
  for (const spec of BEACH_ROCKS) {
    if (tier === 'low' && !spec.low) continue
    const part = beachRockPart(spec)
    // 海側（島の中心から外向き）を、板の幅の向きへ射影して、その側を下げる
    const yaw = (spec.yawDeg * Math.PI) / 180
    const out = new Vector3(spec.x, 0, spec.z).normalize()
    // 局所の +z を世界へ回した向き
    const zw = new Vector3(0, 0, 1).applyAxisAngle(new Vector3(0, 1, 0), -yaw)
    const sgn = Math.sign(zw.dot(out)) || 1
    // +z 側を下げる = x 軸まわりに +tilt（sgn で向きを決める）
    const tilt = (sgn * spec.tiltDeg * Math.PI) / 180
    const q = new Quaternion().setFromEuler(new Euler(tilt, -yaw, 0, 'YXZ'))
    const g0 = field.meshHeightAt(spec.x, spec.z)
    const m = new Matrix4().compose(new Vector3(spec.x, g0 + spec.thickness * 0.6, spec.z), q, new Vector3(1, 1, 1))
    const n = part.pos.length / 3
    const pos = new Float32Array(n * 3)
    const nrm = new Float32Array(n * 3)
    const rk = new Float32Array(n * 4)
    let minGap = Infinity
    for (let i = 0; i < n; i++) {
      v.set(part.pos[i * 3], part.pos[i * 3 + 1], part.pos[i * 3 + 2]).applyMatrix4(m)
      pos[i * 3] = v.x
      pos[i * 3 + 1] = v.y
      pos[i * 3 + 2] = v.z
      minGap = Math.min(minGap, v.y - field.meshHeightAt(v.x, v.z))
    }
    // 厚さの 40 % 埋める
    const dy = -minGap - 0.4 * spec.thickness
    for (let i = 0; i < n; i++) {
      pos[i * 3 + 1] += dy
      rk[i * 4] = pos[i * 3 + 1] - field.height(pos[i * 3], pos[i * 3 + 2])
      rk[i * 4 + 1] = (spec.x * 0.37) % 1
      rk[i * 4 + 2] = 1
    }
    // 法線は面から作り直す
    const geo = new BufferGeometry()
    geo.setAttribute('position', new BufferAttribute(pos, 3))
    geo.setIndex(part.idx)
    geo.computeVertexNormals()
    nrm.set(geo.getAttribute('normal').array as Float32Array)
    geo.dispose()
    list.push({ pos, nrm, uv: new Float32Array(n * 2), idx: new Uint32Array(part.idx), rk })
    hulls.push(pos.slice())
    if (probe) probes.push({ label: `beachrock:${spec.id}`, positions: sortedProbe(field, pos) })
  }
  return { geo: mergeInto(list), hulls, probes }
}

// ---------------------------------------------------------------- 潮だまり

function tidePoolGeometry(field: IslandField): BufferGeometry | null {
  const tp = TIDE_POOL
  const na = 40
  let rim = Infinity
  for (let k = 0; k < na; k++) {
    const a = (k / na) * Math.PI * 2
    rim = Math.min(rim, field.meshHeightAt(tp.x + Math.cos(a) * tp.r, tp.z + Math.sin(a) * tp.r))
  }
  const level = rim - 0.08
  if (field.meshHeightAt(tp.x, tp.z) > level) return null
  // 水面の縁: 中心から外へ、地面が水面より上になる所 + 10 cm（地形が縁を隠す）
  const pos: number[] = [tp.x, level, tp.z]
  const idx: number[] = []
  const nr = 6
  for (let k = 0; k < na; k++) {
    const a = (k / na) * Math.PI * 2
    let R = tp.r * 1.3
    for (let s = 0.05; s < tp.r * 1.3; s += 0.03) {
      if (field.meshHeightAt(tp.x + Math.cos(a) * s, tp.z + Math.sin(a) * s) > level + 0.005) {
        R = s + 0.1
        break
      }
    }
    for (let i = 1; i <= nr; i++) pos.push(tp.x + Math.cos(a) * R * (i / nr), level, tp.z + Math.sin(a) * R * (i / nr))
  }
  for (let k = 0; k < na; k++) {
    const k1 = (k + 1) % na
    const o0 = 1 + k * nr
    const o1 = 1 + k1 * nr
    idx.push(0, o1, o0)
    for (let i = 0; i < nr - 1; i++) idx.push(o0 + i, o1 + i, o0 + i + 1, o1 + i, o1 + i + 1, o0 + i + 1)
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

const POOL_COLOR = /* glsl */ `
{
  // 浅い澄んだ水: 縁ほど薄く、中央はわずかに青緑
  diffuseColor.rgb = vec3(0.02, 0.05, 0.05);
  roughnessFactor = 0.03 + 0.03 * islVnoise(vIslWorldPos.xz * 3.0);
}
`

function makePoolMaterial(tier: QualityTier): MeshStandardMaterial {
  const key = 'props/tidepool'
  const m = new MeshStandardMaterial({ color: new Color(0.02, 0.05, 0.05), roughness: 0.04, metalness: 0, transparent: true, opacity: 0.42, depthWrite: false })
  m.name = key
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'worldPos', 'cloudShadow', 'lightHook'],
    inject: [{ stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: POOL_COLOR, label: `${key}/color` }],
  })
}

// ---------------------------------------------------------------- 部品

const bakeCache = new Map<string, { rocks: RockBake; beach: ReturnType<typeof bakeBeachRocks>; pool: BufferGeometry | null }>()

export function Rocks() {
  const field = useIslandField()
  const { tier } = useQuality()
  const probe = debugHooks.probe === 'grounding'
  const url = useAssetUrl()
  const a = useGLTF(url('models/rock_a.glb'), false, false)
  const b = useGLTF(url('models/rock_b.glb'), false, false)
  const c = useGLTF(url('models/rock_c.glb'), false, false)
  const arrays = useMaterialArrays()
  const src = useMemo(() => ({ rock_a: plainMeshOf(a.scene), rock_b: plainMeshOf(b.scene), rock_c: plainMeshOf(c.scene) }), [a, b, c])
  const baked = useMemo(() => {
    const key = `${tier}|${probe ? 1 : 0}`
    let v = bakeCache.get(key)
    if (!v) {
      v = { rocks: bakeRocks(field, tier, src, probe), beach: bakeBeachRocks(field, tier, probe), pool: tidePoolGeometry(field) }
      bakeCache.set(key, v)
      if (probe) console.info(`[probe] rockplateau ${JSON.stringify(v.rocks.poke)}`)
    }
    return v
  }, [field, tier, src, probe])
  const mats = useMemo(() => {
    const out: Partial<Record<RockModel | 'beach', MeshStandardMaterial>> = {}
    for (const k of MODELS) out[k] = makeRockMaterial(tier, `props/rock/${k}`, arrays, src[k].material, ASSET_STATS.models[k].lumLinear)
    out.beach = makeRockMaterial(tier, 'props/beachrock', arrays, null, ASSET_STATS.rock.lumLinear)
    return { rock: out, pool: makePoolMaterial(tier) }
  }, [tier, arrays, src])
  useEffect(
    () => () => {
      for (const m of Object.values(mats.rock)) m?.dispose()
      mats.pool.dispose()
    },
    [mats],
  )
  const probeMeshes = useMemo(() => {
    if (!probe) return null
    return [...baked.rocks.probes, ...baked.beach.probes].map((p) => {
      const g = new BufferGeometry()
      g.setAttribute('position', new BufferAttribute(p.positions, 3))
      g.computeBoundingBox()
      return { label: p.label, g }
    })
  }, [baked, probe])
  const far = (o: { layers: { enable: (n: number) => void } }) => o.layers.enable(LAYER_FAR_SHADOW)
  return (
    <group name="props/rocks">
      {MODELS.map((k) =>
        baked.rocks.geo[k] ? (
          <mesh key={k} name={`props/rock/${k}`} geometry={baked.rocks.geo[k]} material={mats.rock[k]} castShadow receiveShadow onUpdate={far} />
        ) : null,
      )}
      <mesh name="props/beachrock" geometry={baked.beach.geo} material={mats.rock.beach} castShadow receiveShadow onUpdate={far} />
      {baked.pool ? <mesh name="props/tidepool" geometry={baked.pool} material={mats.pool} renderOrder={1} /> : null}
      <RigidBody type="fixed" colliders={false} name="rockColliders">
        {[...baked.rocks.hulls, ...baked.beach.hulls].map((h, i) => (
          <ConvexHullCollider key={i} args={[h]} friction={0.9} />
        ))}
      </RigidBody>
      {probeMeshes?.map((p) => (
        <mesh key={p.label} name={p.label} geometry={p.g} visible={false} userData={{ grounding: { label: p.label } }} />
      ))}
    </group>
  )
}
