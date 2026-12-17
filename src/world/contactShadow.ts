/**
 * 接触の影（Spec §4.2・§5.A）。F と G が使う。
 *
 * 1 パッケージ 1 回の描画（InstancedMesh、板 1 枚に 2 インスタンス）:
 * - AO の円: 半径 1.15·r、濃さ ×0.35。
 * - directional のとき、太陽と反対へ −SUN_DIR.xz/SUN_DIR.y·0.5·h ずらし、太陽と反対の向きの長さを
 *   r·(1 + 0.67·h/r) にした楕円（幅は r、濃さ ×0.55）。影マップに影を落とす物は directional: false。
 * - 板は地面（meshHeightAt + 2 mm、向きは meshNormalAt）に沿わせる。項目の y が地面より 5 cm 以上高い
 *   （岩の上など）ときは y に置く。
 * - MultiplyBlending、premultipliedAlpha true（偽だと three が console.error を出して効かない）、depthWrite false、
 *   renderOrder −2、polygonOffset。光と雲の影は受けない（乗算で地面を暗くするだけ）。
 *
 * dynamic のとき、handle.set(i, x, y, z) で i 番目の項目の位置を動かし、handle.commit() で 1 回だけ GPU へ送る。
 */
import { createElement, useEffect, useImperativeHandle, useMemo, type JSX, type Ref } from 'react'
import {
  DoubleSide,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MultiplyBlending,
  PlaneGeometry,
  ShaderMaterial,
  Vector3,
} from 'three'
import { getIslandField, height } from './islandField'
import { GLOBAL_UNIFORMS } from './uniforms'

export interface ContactItem {
  x: number
  y: number
  z: number
  /** 物の半径（m） */
  r: number
  /** 物の高さ（m） */
  h: number
  /** 太陽と反対へずれた楕円も描く（影マップに影を落とさない小物） */
  directional: boolean
}

export interface ContactShadowHandle {
  /** i 番目の項目の位置を動かす（dynamic のとき） */
  set(i: number, x: number, y: number, z: number): void
  /** 動かした位置を 1 回で GPU へ送る */
  commit(): void
}

const VERT = /* glsl */ `
attribute float aStrength;
varying vec2 vUv;
varying float vStrength;
void main(){
  vUv = uv;
  vStrength = aStrength;
  gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
}
`

const FRAG = /* glsl */ `
varying vec2 vUv;
varying float vStrength;
void main(){
  float d2 = dot(vUv * 2.0 - 1.0, vUv * 2.0 - 1.0);
  float f = d2 < 1.0 ? pow(1.0 - d2, 1.6) : 0.0;
  gl_FragColor = vec4(vec3(1.0 - vStrength * f), 1.0);
}
`

const AO_SCALE = 1.15
const AO_STRENGTH = 0.35
const DIR_STRENGTH = 0.55

function makeMaterial(): ShaderMaterial {
  const m = new ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    blending: MultiplyBlending,
    premultipliedAlpha: true,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: false,
    fog: false,
  })
  m.name = 'contactShadow'
  return m
}

const tmp = {
  n: new Vector3(),
  t: new Vector3(),
  b: new Vector3(),
  m: new Matrix4(),
}

/** 地面の高さと法線（場が無ければ解析関数と上向き） */
function ground(x: number, z: number, n: Vector3): number {
  const f = getIslandField()
  if (!f) {
    n.set(0, 1, 0)
    return height(x, z)
  }
  f.meshNormalAt(x, z, n)
  return f.meshHeightAt(x, z)
}

/** 板の行列: 中心 (x, y, z)、法線 n、長い軸の水平の向き (dx, dz)、長さ 2·a、幅 2·b */
function plate(out: Matrix4, x: number, y: number, z: number, n: Vector3, dx: number, dz: number, a: number, b: number): Matrix4 {
  const { t, b: bt } = tmp
  // 長い軸を地面の接平面へ射影する
  t.set(dx, 0, dz).addScaledVector(n, -(dx * n.x + dz * n.z)).normalize()
  bt.crossVectors(n, t).normalize()
  const e = out.elements
  e[0] = t.x * 2 * a
  e[1] = t.y * 2 * a
  e[2] = t.z * 2 * a
  e[3] = 0
  e[4] = bt.x * 2 * b
  e[5] = bt.y * 2 * b
  e[6] = bt.z * 2 * b
  e[7] = 0
  e[8] = n.x
  e[9] = n.y
  e[10] = n.z
  e[11] = 0
  e[12] = x
  e[13] = y
  e[14] = z
  e[15] = 1
  return out
}

function writeItem(mesh: InstancedMesh, i: number, it: ContactItem): void {
  const { n, m } = tmp
  const g = ground(it.x, it.z, n)
  const y = it.y - g > 0.05 ? it.y : g
  const ao = AO_SCALE * it.r
  plate(m, it.x, y + 0.002, it.z, n, 1, 0, ao, ao)
  mesh.setMatrixAt(2 * i, m)
  const sun = GLOBAL_UNIFORMS.uSunDir.value
  if (it.directional && sun.y > 0.05) {
    const sx = (-sun.x / sun.y) * 0.5 * it.h
    const sz = (-sun.z / sun.y) * 0.5 * it.h
    const len = Math.hypot(sx, sz)
    const dx = len > 1e-6 ? sx / len : 1
    const dz = len > 1e-6 ? sz / len : 0
    const cx = it.x + sx
    const cz = it.z + sz
    const g2 = ground(cx, cz, n)
    const y2 = it.y - g > 0.05 ? it.y : g2
    plate(m, cx, y2 + 0.002, cz, n, dx, dz, it.r * (1 + (0.67 * it.h) / Math.max(it.r, 1e-3)), it.r)
  } else {
    m.makeScale(0, 0, 0)
  }
  mesh.setMatrixAt(2 * i + 1, m)
}

export function ContactShadows(p: { items: ContactItem[]; dynamic?: boolean; handle?: Ref<ContactShadowHandle> }): JSX.Element {
  const { items, handle, dynamic } = p
  const material = useMemo(makeMaterial, [])
  const mesh = useMemo(() => {
    const count = Math.max(1, items.length * 2)
    const strength = new Float32Array(count)
    for (let i = 0; i < items.length; i++) {
      strength[2 * i] = AO_STRENGTH
      strength[2 * i + 1] = DIR_STRENGTH
    }
    // 板ごとの濃さは InstancedBufferAttribute
    const g = new PlaneGeometry(1, 1)
    g.setAttribute('aStrength', new InstancedBufferAttribute(strength, 1))
    const im = new InstancedMesh(g, material, count)
    im.name = 'contactShadows'
    im.renderOrder = -2
    im.frustumCulled = false
    im.castShadow = false
    im.receiveShadow = false
    if (dynamic) im.instanceMatrix.setUsage(DynamicDrawUsage)
    for (let i = 0; i < items.length; i++) writeItem(im, i, items[i])
    if (items.length === 0) im.count = 0
    im.instanceMatrix.needsUpdate = true
    return im
  }, [items, material, dynamic])

  useEffect(
    () => () => {
      mesh.geometry.dispose()
      mesh.dispose()
    },
    [mesh],
  )
  useEffect(() => () => material.dispose(), [material])

  useImperativeHandle(
    handle,
    () => ({
      set(i: number, x: number, y: number, z: number) {
        const it = items[i]
        if (!it) return
        it.x = x
        it.y = y
        it.z = z
        writeItem(mesh, i, it)
      },
      commit() {
        mesh.instanceMatrix.needsUpdate = true
      },
    }),
    [items, mesh],
  )
  return createElement('primitive', { object: mesh })
}
