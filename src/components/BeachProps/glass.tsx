/**
 * ガラスの物（Spec §5.G）: 浜の瓶・手紙入りの瓶・ガラスの浮き球・浮かぶ瓶。
 *
 * - 2 パスのガラス（両ティア）: 乗算（透過色 T = mix(tint, 0.75·pow(tint, 0.3), frost·0.5)、DoubleSide で前後の壁を
 *   2 回掛ける、premultipliedAlpha）→ 加算（鏡面と曇りの散乱。粗さは曇りの地図で 0.15〜0.5、凸の肩ほど曇る）。
 *   transmission は使わない。
 * - 中の砂（重力の向きに寝かせた、内側の円の弓形の塊）・コルク・巻いた紙・麻ひも・網は不透明（debris の材質）。
 * - 影: 中の物は影を落とし、ガラスは市松の穴の alphaMap を持つ深度の材質で半分だけ影を落とす。
 * - 浮かぶ瓶は waterLevelAt・waterNormalAt で毎フレーム置き、錨の周りを Lissajous で動く。
 */
import { useEffect, useMemo, useRef } from 'react'
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  DoubleSide,
  FrontSide,
  Group,
  Matrix4,
  MeshDepthMaterial,
  MeshStandardMaterial,
  MultiplyBlending,
  NearestFilter,
  Quaternion,
  RGBADepthPacking,
  RGBAFormat,
  RepeatWrapping,
  ShaderMaterial,
  UnsignedByteType,
  Vector3,
} from 'three'
import { phaseOf, quantizeOmega, worldTime } from '../../world/clock'
import { debugHooks } from '../../world/debug'
import { useIslandField, type IslandField } from '../../world/islandField'
import type { BottleKind, BottlePlacement, PlacedProps } from '../../world/layout/props'
import { useQuality, type QualityTier } from '../../world/quality'
import { mulberry32, randRange } from '../../world/rng'
import { useSafeFrame } from '../../world/safeFrame'
import { patchMaterial } from '../../world/shaderPatch'
import { waterLevelAt, waterNormalAt } from '../../world/waterSurface'
import type { ContactSpec, ProbeItem, SkirtSource } from './build'
import { makeDebrisMaterial } from './materials'
import { Merger, newPart, placementMatrix, tube, vert, type ItemAttrs, type Part } from './part'
import { SUB, sphere, srgbHex } from './shapes'

// ---------------------------------------------------------------- 形

/** 外の輪郭 (半径, 高さ)（m）。底の上げ底から口の内側まで */
const PROFILES: Readonly<Record<BottleKind | 'letter', ReadonlyArray<readonly [number, number]>>> = {
  bordeaux: [
    [0, 0.026], [0.012, 0.022], [0.022, 0.012], [0.03, 0.004], [0.0355, 0.0], [0.0375, 0.005], [0.0375, 0.188], [0.0362, 0.203],
    [0.031, 0.216], [0.023, 0.227], [0.017, 0.238], [0.0148, 0.252], [0.0145, 0.284], [0.0162, 0.286], [0.0162, 0.297],
    [0.0138, 0.3], [0.0105, 0.299], [0.0102, 0.27],
  ],
  beer: [
    [0, 0.007], [0.015, 0.005], [0.026, 0.002], [0.0295, 0.0], [0.031, 0.005], [0.031, 0.124], [0.029, 0.144], [0.022, 0.168],
    [0.016, 0.188], [0.0136, 0.2], [0.0134, 0.221], [0.0148, 0.223], [0.0148, 0.232], [0.0128, 0.235], [0.0094, 0.234], [0.0092, 0.212],
  ],
  rum: [
    [0, 0.02], [0.02, 0.014], [0.04, 0.006], [0.052, 0.002], [0.058, 0.009], [0.062, 0.03], [0.06, 0.055], [0.052, 0.075],
    [0.038, 0.094], [0.025, 0.108], [0.0175, 0.124], [0.0158, 0.158], [0.0192, 0.161], [0.0192, 0.167], [0.0162, 0.17],
    [0.0162, 0.185], [0.0178, 0.189], [0.0122, 0.19], [0.0112, 0.17],
  ],
  letter: [
    [0, 0.02], [0.012, 0.017], [0.024, 0.008], [0.03, 0.0015], [0.0335, 0.0], [0.035, 0.005], [0.035, 0.17], [0.033, 0.186],
    [0.026, 0.2], [0.019, 0.212], [0.0155, 0.226], [0.0148, 0.258], [0.0162, 0.26], [0.0162, 0.27], [0.0138, 0.272], [0.0106, 0.271],
    [0.0104, 0.25],
  ],
}

/** 本体（円筒の部分）の高さの範囲と半径 */
function bodyOf(kind: BottleKind | 'letter'): { y0: number; y1: number; r: number; neckR: number; top: number } {
  const p = PROFILES[kind]
  let r = 0
  for (const [pr] of p) r = Math.max(r, pr)
  const y0 = p.find(([pr]) => pr >= r * 0.92)?.[1] ?? 0
  let y1 = y0
  for (const [pr, py] of p) if (pr >= r * 0.92) y1 = Math.max(y1, py)
  const top = Math.max(...p.map(([, py]) => py))
  const neckR = Math.min(...p.filter(([, py]) => py > y1 + 0.02).map(([pr]) => pr))
  return { y0, y1, r, neckR, top }
}

/**
 * 旋盤の面（外の輪郭、nu 分割）。aPat = (周 0..1, 輪郭の長さ m)、aEdge = (曇りの強さ, 藻の膜)。
 * 曇りは輪郭の曲率（凸の肩・底の角・口）で強くする。
 */
function lathe(profile: ReadonlyArray<readonly [number, number]>, nu: number, frost: number, film: (x: number, y: number, z: number) => number): Part {
  const p = newPart()
  const n = profile.length
  // 輪郭を細かくする（曲がった所を 3 つに）
  const pts: Array<[number, number]> = []
  for (let i = 0; i < n - 1; i++) {
    const a = profile[i]
    const b = profile[i + 1]
    const steps = 3
    for (let k = 0; k < steps; k++) {
      const t = k / steps
      pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
    }
  }
  pts.push([profile[n - 1][0], profile[n - 1][1]])
  const m = pts.length
  // 輪郭の法線（外向き）と曲率
  const nrm2: Array<[number, number]> = []
  const curv: number[] = []
  let len = 0
  const L: number[] = []
  for (let i = 0; i < m; i++) {
    const a = pts[Math.max(0, i - 1)]
    const b = pts[Math.min(m - 1, i + 1)]
    const tr = b[0] - a[0]
    const ty = b[1] - a[1]
    const tl = Math.hypot(tr, ty) || 1
    nrm2.push([ty / tl, -tr / tl])
    if (i > 0) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
    L.push(len)
  }
  for (let i = 0; i < m; i++) {
    const a = nrm2[Math.max(0, i - 1)]
    const b = nrm2[Math.min(m - 1, i + 1)]
    curv.push(Math.min(1, Math.hypot(b[0] - a[0], b[1] - a[1]) * 2.2))
  }
  for (let i = 0; i < m; i++) {
    for (let k = 0; k <= nu; k++) {
      const a = ((k % nu) / nu) * Math.PI * 2
      const c = Math.cos(a)
      const s = Math.sin(a)
      const x = pts[i][0] * c
      const z = pts[i][0] * s
      const y = pts[i][1]
      const fr = Math.min(1, frost * (0.75 + 0.6 * curv[i]))
      // 中心（r = 0）の法線は軸の向き
      const nr = pts[i][0] < 1e-6 ? 0 : nrm2[i][0]
      vert(p, x, y, z, nr * c, nrm2[i][1], nr * s, k / nu, L[i], 0, [1, 1, 1], [fr, film(x, y, z)])
    }
  }
  for (let i = 0; i < m - 1; i++) {
    for (let k = 0; k < nu; k++) {
      const a = i * (nu + 1) + k
      const b = a + 1
      const c = a + nu + 1
      const d = c + 1
      p.idx.push(a, c, b, b, c, d)
    }
  }
  return p
}

/**
 * 中の砂: 寝かせた瓶の本体の内側で、水平な面より下の弓形の塊。up は瓶の局所の座標での上（世界の +Y）。
 * fill は本体の断面の割合。
 */
function sandInside(kind: BottleKind | 'letter', up: Vector3, fill: number, col: readonly number[]): Part {
  const p = newPart()
  const b = bodyOf(kind)
  const ri = b.r - 0.0032
  // 断面で、軸に垂直な上向き（局所）
  const upPerp = new Vector3(up.x, 0, up.z)
  const axial = up.y
  if (upPerp.lengthSq() < 1e-6) return p
  upPerp.normalize()
  const side = new Vector3(0, 1, 0).cross(upPerp).normalize()
  // 弓形の面積の割合 fill になる水位（軸の中央で）
  const area = (L: number) => (ri * ri * Math.acos(-L / ri) + L * Math.sqrt(Math.max(0, ri * ri - L * L))) / (Math.PI * ri * ri)
  let lo = -ri
  let hi = ri
  for (let k = 0; k < 30; k++) {
    const mid = (lo + hi) / 2
    if (area(mid) < fill) lo = mid
    else hi = mid
  }
  const Lmid = (lo + hi) / 2
  const yMid = (b.y0 + b.y1) / 2
  const ys: number[] = []
  const y0 = b.y0 + 0.006
  const y1 = b.y1 + (b.r - b.neckR) * 0.5
  const ns = 8
  for (let i = 0; i <= ns; i++) ys.push(y0 + ((y1 - y0) * i) / ns)
  const radiusAt = (y: number) => {
    const pr = PROFILES[kind]
    for (let i = 0; i < pr.length - 1; i++) {
      const a = pr[i]
      const c = pr[i + 1]
      if (a[1] <= y && c[1] >= y && c[1] > a[1] && a[0] > b.neckR * 0.9) return a[0] + ((c[0] - a[0]) * (y - a[1])) / (c[1] - a[1]) - 0.0032
    }
    return y < yMid ? ri : Math.max(0, ri * (1 - (y - b.y1) / Math.max(0.01, y1 - b.y1 + 0.02)))
  }
  const na = 10
  const rows: number[][] = []
  for (const y of ys) {
    const r = Math.max(0.001, radiusAt(y))
    // 水平な面: 局所の上向きの成分が L(y) より下
    const L = Math.min(r * 0.98, Math.max(-r * 0.98, Lmid - (y - yMid) * axial / Math.max(0.05, Math.hypot(up.x, up.z))))
    const alpha = Math.acos(Math.max(-1, Math.min(1, -L / r)))
    const row: number[] = []
    // 下の弧（下向き −upPerp を中心に ±alpha）
    for (let k = 0; k <= na; k++) {
      const t = -alpha + (2 * alpha * k) / na
      const dx = -upPerp.x * Math.cos(t) + side.x * Math.sin(t)
      const dz = -upPerp.z * Math.cos(t) + side.z * Math.sin(t)
      row.push(vert(p, dx * r, y, dz * r, dx, 0, dz, k / na, y, SUB.sand, col))
    }
    rows.push(row)
  }
  for (let i = 0; i < ns; i++) for (let k = 0; k < na; k++) p.idx.push(rows[i][k], rows[i + 1][k], rows[i][k + 1], rows[i][k + 1], rows[i + 1][k], rows[i + 1][k + 1])
  // 上の平らな面（弧の両端を結ぶ帯。少しの凹凸）
  const topRows: number[][] = []
  for (let i = 0; i <= ns; i++) {
    const a = rows[i][0]
    const c = rows[i][na]
    const row: number[] = []
    for (let k = 0; k <= 4; k++) {
      const t = k / 4
      const x = p.pos[a * 3] + (p.pos[c * 3] - p.pos[a * 3]) * t
      const y = p.pos[a * 3 + 1]
      const z = p.pos[a * 3 + 2] + (p.pos[c * 3 + 2] - p.pos[a * 3 + 2]) * t
      const bump = 0.0012 * Math.sin(t * Math.PI) * (0.6 + 0.4 * Math.sin(y * 90))
      row.push(vert(p, x + upPerp.x * bump, y, z + upPerp.z * bump, upPerp.x, 0, upPerp.z, t, y, SUB.sand, col))
    }
    topRows.push(row)
  }
  for (let i = 0; i < ns; i++) for (let k = 0; k < 4; k++) p.idx.push(topRows[i][k], topRows[i][k + 1], topRows[i + 1][k], topRows[i][k + 1], topRows[i + 1][k + 1], topRows[i + 1][k])
  // 両端の蓋
  for (const [i, dir] of [
    [0, -1],
    [ns, 1],
  ] as const) {
    const row = rows[i]
    const cIdx = vert(p, (p.pos[row[0] * 3] + p.pos[row[na] * 3]) / 2, ys[i], (p.pos[row[0] * 3 + 2] + p.pos[row[na] * 3 + 2]) / 2, 0, dir, 0, 0.5, ys[i], SUB.sand, col)
    for (let k = 0; k < na; k++) {
      if (dir < 0) p.idx.push(cIdx, row[k + 1], row[k])
      else p.idx.push(cIdx, row[k], row[k + 1])
    }
  }
  return p
}

/** コルク（口に詰めて 8 mm 出す） */
function cork(kind: BottleKind | 'letter'): Part {
  const p = newPart()
  const b = bodyOf(kind)
  const r = b.neckR - 0.0035
  const col = srgbHex(0xa07850)
  tube(
    p,
    [
      [0, b.top - 0.034, 0],
      [0, b.top + 0.009, 0],
    ],
    () => r,
    12,
    { sub: SUB.cork, col },
  )
  return p
}

/** 巻いた紙と麻ひも（本体の下の内壁に寝る） */
function letterRoll(kind: BottleKind | 'letter', up: Vector3): Part {
  const p = newPart()
  const b = bodyOf(kind)
  const rp = 0.0125
  const down = new Vector3(-up.x, 0, -up.z)
  if (down.lengthSq() < 1e-6) down.set(1, 0, 0)
  down.normalize().multiplyScalar(b.r - 0.0034 - rp)
  const paper = srgbHex(0xd8ccb0)
  tube(
    p,
    [
      [down.x, b.y0 + 0.02, down.z],
      [down.x, b.y1 - 0.005, down.z],
    ],
    (t, a) => rp * (1 + 0.04 * Math.max(0, Math.sin(a - 0.6))) + (t > 0.98 ? 0.0004 : 0),
    16,
    { sub: SUB.paper, col: paper },
  )
  // 麻ひも（紙の中ほどを 2 巻き）
  const twine = srgbHex(0x8a7450)
  for (const off of [-0.004, 0.004]) {
    const ring: Array<[number, number, number]> = []
    const yc = (b.y0 + b.y1) / 2 + off
    for (let k = 0; k <= 16; k++) {
      const a = (k / 16) * Math.PI * 2
      ring.push([down.x + Math.cos(a) * (rp + 0.0012), yc + Math.sin(a * 2) * 0.0006, down.z + Math.sin(a) * (rp + 0.0012)])
    }
    tube(p, ring, () => 0.0011, 4, { sub: SUB.twine, col: twine, caps: false })
  }
  return p
}

/** 浮き球の網の残り（経線 4 本と赤道、切れ目あり） */
function floatNet(R: number, seed: number): Part {
  const p = newPart()
  const r = mulberry32(seed)
  const col = srgbHex(0x3e342a)
  for (let m = 0; m < 4; m++) {
    const lon = (m / 4) * Math.PI * 2 + r() * 0.3
    const pts: Array<[number, number, number]> = []
    const from = r() * 0.4
    const to = 1 - r() * 0.3
    for (let k = 0; k <= 12; k++) {
      const t = from + ((to - from) * k) / 12
      const lat = -Math.PI / 2 + t * Math.PI
      const rr = R + 0.0025
      pts.push([Math.cos(lat) * Math.cos(lon) * rr, R + Math.sin(lat) * rr, Math.cos(lat) * Math.sin(lon) * rr])
    }
    tube(p, pts, () => 0.0018, 4, { sub: SUB.net, col })
  }
  const eq: Array<[number, number, number]> = []
  for (let k = 0; k <= 20; k++) {
    const a = (k / 20) * Math.PI * 1.6
    eq.push([Math.cos(a) * (R + 0.0025), R + 0.02 * Math.sin(a * 4) * 0.2, Math.sin(a) * (R + 0.0025)])
  }
  tube(p, eq, () => 0.002, 4, { sub: SUB.net, col })
  return p
}

/** エボシガイ（柄 2〜4 cm と殻板）を、水に沈んだ面（局所の下向き down の成分が sink より深い所）に n 本 */
function barnacles(glass: Part, down: Vector3, sink: number, n: number, seed: number): Part {
  const p = newPart()
  const r = mulberry32(seed)
  const cand: number[] = []
  for (let i = 0; i < glass.pos.length / 3; i++) {
    const v = new Vector3(glass.pos[i * 3], glass.pos[i * 3 + 1], glass.pos[i * 3 + 2])
    // 本体の側面だけ（上げ底と口を除く）
    if (v.dot(down) - sink > 0.01 && Math.hypot(v.x, v.z) > 0.02) cand.push(i)
  }
  const stalkCol = srgbHex(0x3a2a2a)
  const plateCol = srgbHex(0xd6d8d0)
  for (let b = 0; b < n && cand.length > 0; b++) {
    const i = cand[Math.floor(r() * cand.length)]
    const o = new Vector3(glass.pos[i * 3], glass.pos[i * 3 + 1], glass.pos[i * 3 + 2])
    const nn = new Vector3(glass.nrm[i * 3], glass.nrm[i * 3 + 1], glass.nrm[i * 3 + 2])
    const len = randRange(r, 0.02, 0.04)
    // 柄は面から出て下へ垂れる
    const dir = nn.clone().multiplyScalar(0.5).add(down.clone().multiplyScalar(0.8)).normalize()
    const mid = o.clone().addScaledVector(nn, len * 0.35).addScaledVector(dir, len * 0.4)
    const end = o.clone().addScaledVector(dir, len)
    tube(
      p,
      [
        [o.x, o.y, o.z],
        [mid.x, mid.y, mid.z],
        [end.x, end.y, end.z],
      ],
      (t) => 0.0032 * (1 - 0.3 * t),
      5,
      { sub: SUB.barnacleStalk, col: stalkCol },
    )
    const cap = newPart()
    sphere(cap, 0, 0, 0, 0.0075, 0.012, 0.004, 8, 5, SUB.barnaclePlate, plateCol)
    // 殻板の向き: 長い軸を柄の向きへ
    const q = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), dir)
    const m = new Matrix4().compose(end.clone().addScaledVector(dir, 0.011), q, new Vector3(1, 1, 1))
    const base = p.pos.length / 3
    const v = new Vector3()
    for (let k = 0; k < cap.pos.length / 3; k++) {
      v.set(cap.pos[k * 3], cap.pos[k * 3 + 1], cap.pos[k * 3 + 2]).applyMatrix4(m)
      const nv = new Vector3(cap.nrm[k * 3], cap.nrm[k * 3 + 1], cap.nrm[k * 3 + 2]).applyQuaternion(q)
      p.pos.push(v.x, v.y, v.z)
      p.nrm.push(nv.x, nv.y, nv.z)
      p.pat.push(cap.pat[k * 2], cap.pat[k * 2 + 1])
      p.edge.push(0, 0)
      // 殻板の縁は橙
      const edge = Math.abs(cap.pat[k * 2 + 1] - 0.5) > 0.42 ? 1 : 0
      p.col.push(edge ? 0.55 : plateCol[0], edge ? 0.2 : plateCol[1], edge ? 0.06 : plateCol[2])
      p.sub.push(SUB.barnaclePlate)
    }
    for (const k of cap.idx) p.idx.push(k + base)
  }
  return p
}

// ---------------------------------------------------------------- 材質

const GLASS_V = /* glsl */ `
attribute vec2 aEdge;
attribute vec4 aItem;
varying vec2 vGl;
varying vec3 vTint;
varying vec3 vWp;
varying vec3 vNw;
`

const GLASS_MUL_VERT = /* glsl */ `
#include <common>
${GLASS_V}
void main(){
  vGl = aEdge;
  vTint = aItem.xyz;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWp = wp.xyz;
  vNw = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`

/** 乗算のパス: 透過色（表示の色空間へ 1/2.2 乗）。藻の膜は緑褐色 */
const GLASS_MUL_FRAG = /* glsl */ `
varying vec2 vGl;
varying vec3 vTint;
varying vec3 vWp;
varying vec3 vNw;
void main(){
  vec3 tint = vTint;
  float frost = vGl.x;
  vec3 T = mix(tint, 0.75 * pow(tint, vec3(0.3)), frost * 0.5);
  vec3 V = normalize(cameraPosition - vWp);
  float ndv = abs(dot(normalize(vNw), V));
  float F = 0.04 + 0.96 * pow(1.0 - ndv, 5.0);
  T *= 1.0 - F;
  T = mix(T, vec3(0.12, 0.13, 0.05), vGl.y * 0.85);
  gl_FragColor = vec4(pow(max(T, vec3(0.0)), vec3(1.0 / 2.2)), 1.0);
}
`

function makeGlassMultiply(): ShaderMaterial {
  const m = new ShaderMaterial({
    vertexShader: GLASS_MUL_VERT,
    fragmentShader: GLASS_MUL_FRAG,
    blending: MultiplyBlending,
    premultipliedAlpha: true,
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    toneMapped: false,
  })
  m.name = 'props/glass/multiply'
  return m
}

const GLASS_ADD_V = /* glsl */ `
attribute vec2 aEdge;
attribute vec4 aItem;
varying vec2 vGl;
varying vec3 vTint;
varying vec2 vGlPat;
attribute vec2 aPat;
`
const GLASS_ADD_V_PASS = /* glsl */ `
vGl = aEdge;
vTint = aItem.xyz;
vGlPat = aPat;
`
const GLASS_ADD_F = /* glsl */ `
varying vec2 vGl;
varying vec3 vTint;
varying vec2 vGlPat;
`
/** 加算のパス: 曇りの散乱（白っぽい拡散）と鏡面。粗さは曇りの地図 0.15〜0.5 */
const GLASS_ADD_COLOR = /* glsl */ `
{
  float speck = islVnoise(vGlPat * vec2(90.0, 420.0)) * 0.6 + islVnoise(vGlPat * vec2(18.0, 70.0)) * 0.4;
  float frost = clamp(vGl.x * (0.75 + 0.5 * speck), 0.0, 1.0);
  vec3 scatter = mix(vec3(0.7), pow(vTint, vec3(0.3)), 0.5) * frost * 0.085;
  scatter = mix(scatter, vec3(0.06, 0.07, 0.03), vGl.y);
  diffuseColor.rgb = scatter;
  roughnessFactor = mix(0.15, 0.5, frost);
}
`

function makeGlassAdditive(tier: QualityTier): MeshStandardMaterial {
  const key = 'props/glass/additive'
  const m = new MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.3,
    metalness: 0,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: FrontSide,
  })
  m.name = key
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'worldPos', 'cloudShadow', 'lightHook'],
    inject: [
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: GLASS_ADD_V, label: `${key}/v` },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: GLASS_ADD_F, label: `${key}/f` },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: GLASS_ADD_V_PASS, label: `${key}/pass` },
      { stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: GLASS_ADD_COLOR, label: `${key}/color` },
    ],
  })
}

/** ガラスの影: 市松の穴（8×8 の 50 %）を alphaMap にした深度の材質 */
function makeGlassDepth(): { mat: MeshDepthMaterial; tex: DataTexture } {
  const n = 8
  // alphaMap は G を読むので、4 チャンネルに同じ値を入れる
  const data = new Uint8Array(n * n * 4)
  const r = mulberry32(777)
  for (let i = 0; i < n * n; i++) data.fill(r() < 0.55 ? 255 : 0, i * 4, i * 4 + 4)
  const tex = new DataTexture(data, n, n, RGBAFormat, UnsignedByteType)
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.magFilter = NearestFilter
  tex.minFilter = NearestFilter
  tex.repeat.set(4, 40)
  tex.needsUpdate = true
  const mat = new MeshDepthMaterial({ depthPacking: RGBADepthPacking, alphaMap: tex, alphaTest: 0.5 })
  return { mat, tex }
}

// ---------------------------------------------------------------- 置く

interface BuiltGlass {
  glass: BufferGeometry
  inner: BufferGeometry
  floatGlass: BufferGeometry
  floatInner: BufferGeometry
  floatRest: Quaternion
  floatSink: number
  probes: ProbeItem[]
  contacts: ContactSpec[]
}

const UPV = new Vector3(0, 1, 0)

function glassAttrs(c: { H: number }, tint: readonly number[]): () => ItemAttrs {
  return () => ({ ground: [c.H, 0, 0, c.H], item: [tint[0], tint[1], tint[2], 0] })
}

/** 寝かせた瓶の安静の姿勢: 軸（局所 +Y）を水平から tiltDeg だけ首を上げ、軸のまわりに roll */
function lyingRest(tiltDeg: number, roll: number): Quaternion {
  const q = new Quaternion().setFromAxisAngle(UPV, roll)
  const lay = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -(Math.PI / 2 - (tiltDeg * Math.PI) / 180))
  return q.premultiply(lay)
}

function buildGlass(field: IslandField, placed: PlacedProps, _tier: QualityTier, probe: boolean): BuiltGlass {
  const nu = 32
  const glassM = new Merger()
  const innerM = new Merger()
  const probes: ProbeItem[] = []
  const contacts: ContactSpec[] = []
  const mat = new Matrix4()
  const inv = new Matrix4()
  const sandCol = srgbHex(0xa8977c)
  const groundOf = (x: number, z: number) => ({ H: field.meshHeightAt(x, z) })

  const place = (kind: BottleKind | 'letter', b: Pick<BottlePlacement, 'x' | 'z' | 'yaw' | 'tint' | 'frost' | 'sand' | 'bury' | 'tiltDeg' | 'roll' | 'seed'>, label: string, extras: (up: Vector3) => Part[]) => {
    const glass = lathe(PROFILES[kind], nu, b.frost, () => 0)
    const rest = lyingRest(b.tiltDeg, b.roll)
    const body = bodyOf(kind)
    placementMatrix(field, b.x, b.z, b.yaw, 1, rest, 0.6, mat)
    // 瓶の長さの中央を (x, z) に置く（スカートと接触の影の中心）
    mat.multiply(new Matrix4().makeTranslation(0, -body.top / 2, 0))
    // 埋める深さは直径の割合（置いた姿勢の高さ ≈ 直径）
    const dy = Merger.settleDy(field, glass, mat, b.bury)
    const c = groundOf(b.x, b.z)
    const rec = glassM.addFixed(field, glass, mat, dy, glassAttrs(c, b.tint), label, b.x, b.z, body.top * 0.5)
    // 局所の座標での世界の上向き
    inv.copy(mat).invert()
    const up = UPV.clone().transformDirection(inv)
    const parts = [sandInside(kind, up, b.sand, sandCol), ...extras(up)]
    for (const part of parts) innerM.addFixed(field, part, mat, dy, () => ({ ground: [c.H, 0, 0, c.H], item: [(b.seed % 997) / 997, 1, 0, 0] }), `${label}/inner`, b.x, b.z, 0.05)
    if (probe) probes.push({ label: `glass:${label}`, positions: glassM.probePositions(field, rec) })
    contacts.push({ x: b.x, y: c.H, z: b.z, r: body.r * 1.3, h: body.r * 2 * (1 - b.bury), directional: false })
  }

  for (const b of placed.bottles) place(b.kind, b, `bottle/${b.kind}`, () => [])
  // 手紙入りの瓶: 淡い水色のガラス、80° 傾けて（首を 10° 上げて）直径の 35 % 埋める
  const lb = placed.letterBottle
  place(
    'letter',
    { x: lb.x, z: lb.z, yaw: lb.yaw, tint: [0.72, 0.84, 0.76], frost: 0.32, sand: 0.12, bury: 0.35, tiltDeg: 10, roll: 0.4, seed: 91 },
    'letterBottle',
    (up) => [cork('letter'), letterRoll('letter', up)],
  )
  // ガラスの浮き球（直径 22 cm、曇った青緑、網の残り、半分埋める）
  {
    const gf = placed.glassFloat
    const R = 0.11
    const prof: Array<[number, number]> = []
    for (let k = 0; k <= 16; k++) {
      const a = -Math.PI / 2 + (k / 16) * Math.PI
      prof.push([Math.cos(a) * R, R + Math.sin(a) * R])
    }
    const glass = lathe(prof, nu, 0.62, () => 0)
    // 吹き口のボタン
    const net = floatNet(R, 5)
    const rest = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.5)
    placementMatrix(field, gf.x, gf.z, gf.yaw, 1, rest, 0, mat)
    mat.multiply(new Matrix4().makeTranslation(0, -R, 0))
    const dy = Merger.settleDy(field, glass, mat, 0.42)
    const c = groundOf(gf.x, gf.z)
    const tint = [0.42, 0.66, 0.62]
    const rec = glassM.addFixed(field, glass, mat, dy, glassAttrs(c, tint), 'glassFloat', gf.x, gf.z, R)
    innerM.addFixed(field, net, mat, dy, () => ({ ground: [c.H, 0, 0, c.H], item: [0.3, 1, 0, 0] }), 'glassFloat/net', gf.x, gf.z, R)
    if (probe) probes.push({ label: 'glass:glassFloat', positions: glassM.probePositions(field, rec) })
    contacts.push({ x: gf.x, y: c.H, z: gf.z, r: R * 1.15, h: R * 2 * 0.58, directional: false })
  }
  // 浮かぶ瓶（局所の形。毎フレーム置く）
  const fb = buildFloatingBottle(nu)
  const glassGeo = glassM.build({ edge: true })
  // 影の市松の穴（alphaMap）は uv を読む: 周 0..1・輪郭の長さ（m）
  glassGeo.setAttribute('uv', glassGeo.getAttribute('aPat'))
  return {
    glass: glassGeo,
    inner: innerM.build({ edge: true, col: true, sub: true }),
    floatGlass: fb.glass,
    floatInner: fb.inner,
    floatRest: fb.rest,
    floatSink: fb.sink,
    probes,
    contacts,
  }
}

/** 浮かぶ瓶: 首を 25° 上げ、体積の 53 % が沈む（本体の軸が水面の 0.047·r 下）。沈んだ側に藻の膜とエボシガイ */
function buildFloatingBottle(nu: number): { glass: BufferGeometry; inner: BufferGeometry; rest: Quaternion; sink: number } {
  const kind: BottleKind = 'bordeaux'
  const body = bodyOf(kind)
  const rest = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -(Math.PI / 2 - (25 * Math.PI) / 180))
  // 局所（瓶の座標）での世界の下向き
  const down = new Vector3(0, -1, 0).applyQuaternion(rest.clone().invert())
  // 本体の中央が水面の 0.047·r 下（弓形の 53 % が沈む）。局所の点 p の水面からの深さ = dot(p, down) − sink、
  // 局所の原点（底の中心）の世界の高さ = 水面 + sink
  const cMid = new Vector3(0, (body.y0 + body.y1) / 2, 0)
  const sink = cMid.dot(down) - 0.047 * body.r
  const film = (x: number, y: number, z: number) => {
    const d = new Vector3(x, y, z).dot(down) - sink
    const n = 0.5 + 0.5 * Math.sin(x * 210 + y * 130) * Math.cos(z * 170 - y * 60)
    return Math.min(1, Math.max(0, (d + 0.006 - 0.012 * n) / 0.012))
  }
  const glass = lathe(PROFILES[kind], nu, 0.5, film)
  const g = new Merger()
  const tint = [0.2, 0.4, 0.15]
  g.pos.push(...glass.pos)
  g.nrm.push(...glass.nrm)
  g.pat.push(...glass.pat)
  g.edge.push(...glass.edge)
  g.col.push(...glass.col)
  g.sub.push(...glass.sub)
  g.idx.push(...glass.idx)
  for (let i = 0; i < glass.pos.length / 3; i++) {
    g.ground.push(0, 0, 0, 0)
    g.item.push(tint[0], tint[1], tint[2], 0)
    g.hole.push(0, 0, 0, 0)
  }
  const bar = barnacles(glass, down, sink, 9, 1234)
  const inner = new Merger()
  inner.pos.push(...bar.pos)
  inner.nrm.push(...bar.nrm)
  inner.pat.push(...bar.pat)
  inner.edge.push(...bar.edge)
  inner.col.push(...bar.col)
  inner.sub.push(...bar.sub)
  inner.idx.push(...bar.idx)
  for (let i = 0; i < bar.pos.length / 3; i++) {
    inner.ground.push(0, 0, 0, 0)
    inner.item.push(0.5, 1, 1, 0)
    inner.hole.push(0, 0, 0, 0)
  }
  return { glass: g.build({ edge: true }), inner: inner.build({ edge: true, col: true, sub: true }), rest, sink }
}

export function glassSkirts(placed: PlacedProps): SkirtSource[] {
  const out: SkirtSource[] = []
  for (const b of placed.bottles) {
    const body = bodyOf(b.kind)
    out.push({ x: b.x, z: b.z, rx: body.top * 0.5, rz: body.r * 1.4, yaw: b.yaw, h: 0.012 })
  }
  const lb = placed.letterBottle
  out.push({ x: lb.x, z: lb.z, rx: 0.15, rz: 0.05, yaw: lb.yaw, h: 0.012 })
  const gf = placed.glassFloat
  out.push({ x: gf.x, z: gf.z, rx: 0.115, rz: 0.115, yaw: 0, h: 0.015 })
  return out
}

const cache = new Map<string, BuiltGlass>()

function getGlass(field: IslandField, placed: PlacedProps, tier: QualityTier, probe: boolean): BuiltGlass {
  const key = `${tier}|${probe ? 1 : 0}`
  let g = cache.get(key)
  if (!g) {
    g = buildGlass(field, placed, tier, probe)
    cache.set(key, g)
  }
  return g
}

/** ガラスの接触の影（index の ContactShadows へまとめる） */
export function glassContacts(field: IslandField, placed: PlacedProps, tier: QualityTier, probe: boolean): ContactSpec[] {
  return getGlass(field, placed, tier, probe).contacts
}

export function GlassProps({ placed }: { placed: PlacedProps }) {
  const field = useIslandField()
  const { tier } = useQuality()
  const probe = debugHooks.probe === 'grounding'
  const built = useMemo(() => getGlass(field, placed, tier, probe), [field, placed, tier, probe])
  const mats = useMemo(() => {
    const depth = makeGlassDepth()
    return { mul: makeGlassMultiply(), add: makeGlassAdditive(tier), inner: makeDebrisMaterial(tier, 'props/glassInner'), depth: depth.mat, depthTex: depth.tex }
  }, [tier])
  useEffect(
    () => () => {
      mats.mul.dispose()
      mats.add.dispose()
      mats.inner.dispose()
      mats.depth.dispose()
      mats.depthTex.dispose()
    },
    [mats],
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
    <group name="props/glass">
      <mesh name="props/glass/inner" geometry={built.inner} material={mats.inner} castShadow receiveShadow />
      <mesh name="props/glass/mul" geometry={built.glass} material={mats.mul} renderOrder={1} castShadow customDepthMaterial={mats.depth} />
      <mesh name="props/glass/add" geometry={built.glass} material={mats.add} renderOrder={2} />
      <FloatingBottle built={built} mats={mats} anchor={placed.floatingBottle} />
      {probeMeshes?.map((p, i) => (
        <mesh key={`${p.label}#${i}`} name={p.label} geometry={p.g} visible={false} userData={{ grounding: { label: p.label } }} />
      ))}
    </group>
  )
}

function FloatingBottle({ built, mats, anchor }: { built: BuiltGlass; mats: { mul: ShaderMaterial; add: MeshStandardMaterial; inner: MeshStandardMaterial }; anchor: { x: number; z: number } }) {
  const ref = useRef<Group>(null)
  const state = useRef({ q: new Quaternion(), init: false })
  const tmp = useMemo(() => ({ n: new Vector3(), qn: new Quaternion(), qy: new Quaternion(), q: new Quaternion() }), [])
  // Lissajous の周期（40〜70 s）は quantizeOmega で時刻の周期に合わせる
  const om = useMemo(() => ({ x: quantizeOmega((2 * Math.PI) / 47), z: quantizeOmega((2 * Math.PI) / 63), yaw: quantizeOmega((2 * Math.PI) / 53) }), [])
  useSafeFrame('BeachProps/floatingBottle', () => {
    const g = ref.current
    if (!g) return
    const t = worldTime.abs
    const x = anchor.x + 0.3 * Math.sin(phaseOf(om.x, 0.7, t))
    const z = anchor.z + 0.3 * Math.sin(phaseOf(om.z, 2.1, t))
    const y = waterLevelAt(x, z, t)
    waterNormalAt(x, z, t, tmp.n)
    tmp.qn.setFromUnitVectors(UPV, tmp.n)
    tmp.qy.setFromAxisAngle(UPV, 0.4 + 0.5 * Math.sin(phaseOf(om.yaw, 0.3, t)))
    tmp.q.copy(built.floatRest).premultiply(tmp.qy).premultiply(tmp.qn)
    const s = state.current
    const dt = worldTime.dt
    if (!s.init || dt <= 0) {
      s.q.copy(tmp.q)
      s.init = true
    } else {
      s.q.slerp(tmp.q, 1 - Math.exp(-dt / 0.6))
    }
    g.quaternion.copy(s.q)
    g.position.set(x, y + built.floatSink, z)
  }, -1)
  return (
    <group ref={ref} name="props/floatingBottle">
      <mesh geometry={built.floatInner} material={mats.inner} />
      <mesh geometry={built.floatGlass} material={mats.mul} renderOrder={1} />
      <mesh geometry={built.floatGlass} material={mats.add} renderOrder={2} />
    </group>
  )
}
