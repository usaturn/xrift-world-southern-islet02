/**
 * クロサギの表示（Spec §5.F）。ふるまいと骨は heronSim.ts、形は heron.ts。
 *
 * - 1 回の描画（骨の行列を uniform で渡す剛体のスキン）＋影。high 12 m・low 8 m より遠いときは粗い形（約 0.6k 三角形）に差し替える。
 */
import { useUsers } from '@xrift/world-components'
import { useEffect, useMemo, useRef } from 'react'
import { DoubleSide, Matrix4, Mesh, MeshStandardMaterial, Vector3 } from 'three'
import { worldTime } from '../../world/clock'
import { debugHooks } from '../../world/debug'
import { useIslandField } from '../../world/islandField'
import type { FaunaPlan } from '../../world/layout/fauna'
import { useQuality } from '../../world/quality'
import { useSafeFrame } from '../../world/safeFrame'
import { makeDepthMaterial, patchMaterial } from '../../world/shaderPatch'
import { getViewer, useLocalPlayerPosition } from '../../world/viewer'
import { HERON_BONES, makeHeronGeometry } from './heron'
import { type HeronState, poseBones, stepHeron, type Threat, warmHeron } from './heronSim'

const V_COMMON = /* glsl */ `
attribute float aBone;
attribute vec4 aPart;
uniform mat4 uHeronBones[${HERON_BONES}];
varying vec4 vPart;
varying vec3 vObj;
`
const V_NORMAL = /* glsl */ `
objectNormal = mat3(uHeronBones[int(aBone + 0.5)]) * objectNormal;
`
const V_BEGIN = /* glsl */ `
vPart = aPart; vObj = position;
transformed = (uHeronBones[int(aBone + 0.5)] * vec4(transformed, 1.0)).xyz;
`
const F_COMMON = /* glsl */ `
varying vec4 vPart;
varying vec3 vObj;
`
const F_PATTERN = /* glsl */ `
{
  float code = floor(vPart.z + 0.001);
  vec3 c = diffuseColor.rgb;
  float rough = vPart.x;
  if (code < 20.5) {
    // 羽: 細かい羽の重なりと筋
    float n = islVnoise(vObj.xz * 140.0 + vObj.y * 60.0);
    float n2 = islVnoise(vec2(vObj.z * 40.0, vObj.y * 90.0));
    c *= 0.86 + 0.22 * n;
    c *= 0.92 + 0.12 * n2;
    rough = 0.68 + 0.1 * n;
  } else if (code < 21.5) {
    c *= 0.92 + 0.12 * islVnoise(vObj.zy * 300.0);
  } else if (code < 22.5) {
    // 跗蹠の鱗
    c *= 0.85 + 0.2 * step(0.5, fract(vObj.y * 260.0));
  } else if (code < 23.5) {
    // 瞳
    float d = length(vec2(vObj.y, vObj.z - 0.006));
    c = mix(vec3(0.01), c, smoothstep(0.0011, 0.0016, d));
  } else {
    // 風切羽: 羽軸の筋と縁
    float shaft = smoothstep(0.35, 0.5, abs(fract(vObj.x * 38.0) - 0.5));
    c *= 0.84 + 0.2 * shaft;
    c *= 0.9 + 0.15 * islVnoise(vObj.xz * 90.0);
  }
  diffuseColor.rgb = c;
  roughnessFactor = rough;
}
`

function makeHeronMaterial(tier: 'high' | 'low', bones: { value: Matrix4[] }): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0, side: DoubleSide })
  m.name = 'crabs/heron'
  return patchMaterial(m, {
    key: 'crabs/heron',
    tier,
    features: ['noise', 'worldPos', 'srgbVertexColor', 'cloudShadow', 'lightHook'],
    uniforms: { uHeronBones: bones },
    inject: [
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: V_COMMON, label: 'heron/vcommon' },
      { stage: 'vertex', anchor: '#include <beginnormal_vertex>', where: 'after', code: V_NORMAL, label: 'heron/normal' },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: V_BEGIN, label: 'heron/begin' },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: F_COMMON, label: 'heron/fcommon' },
      { stage: 'fragment', anchor: '#include <normal_fragment_maps>', where: 'after', code: F_PATTERN, label: 'heron/pattern' },
    ],
  })
}

const D_COMMON = /* glsl */ `
attribute float aBone;
uniform mat4 uHeronBones[${HERON_BONES}];
`
const D_BEGIN = /* glsl */ `
transformed = (uHeronBones[int(aBone + 0.5)] * vec4(transformed, 1.0)).xyz;
`

// ---------------------------------------------------------------- 表示

export function HeronView({ plan }: { plan: FaunaPlan }) {
  const field = useIslandField()
  const { tier } = useQuality()
  const bones = useMemo(() => ({ value: Array.from({ length: HERON_BONES }, () => new Matrix4().makeScale(0, 0, 0)) }), [])
  const material = useMemo(() => makeHeronMaterial(tier, bones), [tier, bones])
  const depth = useMemo(
    () =>
      makeDepthMaterial('crabs/heron', {
        features: [],
        uniforms: { uHeronBones: bones },
        inject: [
          { stage: 'vertex', anchor: '#include <common>', where: 'after', code: D_COMMON, label: 'heron/dcommon' },
          { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: D_BEGIN, label: 'heron/dbegin' },
        ],
      }),
    [bones],
  )
  const geometry = useMemo(() => makeHeronGeometry(0), [])
  const geometryFar = useMemo(() => makeHeronGeometry(1), [])
  const mesh = useMemo(() => {
    const m = new Mesh(geometry, material)
    m.name = 'crabs/heron'
    m.frustumCulled = false
    m.castShadow = true
    m.receiveShadow = true
    m.customDepthMaterial = depth
    m.matrixAutoUpdate = false
    return m
  }, [geometry, material, depth])
  useEffect(() => () => geometry.dispose(), [geometry])
  useEffect(() => () => geometryFar.dispose(), [geometryFar])
  useEffect(() => () => material.dispose(), [material])
  useEffect(() => () => depth.dispose(), [depth])

  const localPos = useLocalPlayerPosition()
  const { remoteUsers, getMovement } = useUsers()
  const usersRef = useRef({ remoteUsers, getMovement })
  usersRef.current = { remoteUsers, getMovement }
  const run = useRef<{ s: HeronState | null; tmp: Vector3; viewer: Vector3; fwd: Vector3; threats: Threat[]; logged: number }>({
    s: null,
    tmp: new Vector3(),
    viewer: new Vector3(),
    fwd: new Vector3(),
    threats: [],
    logged: -1,
  })

  useSafeFrame('Crabs/heron', (state) => {
    const r = run.current
    r.threats.length = 0
    localPos(r.tmp)
    // 位置がまだ無いとき（既定の原点）は脅威にしない
    if (Number.isFinite(r.tmp.x) && Number.isFinite(r.tmp.z) && (r.tmp.x !== 0 || r.tmp.z !== 0)) r.threats.push({ x: r.tmp.x, z: r.tmp.z })
    for (const u of usersRef.current.remoteUsers) {
      const mv = usersRef.current.getMovement(u.id)
      if (mv) r.threats.push({ x: mv.position.x, z: mv.position.z })
    }
    if (debugHooks.threat) r.threats.push({ x: debugHooks.threat[0], z: debugHooks.threat[1] })
    const t = worldTime.abs
    if (!r.s) {
      // 初期状態は脅威の無い浜（居合わせた人への反応は最初のフレームから見えるように進める）
      r.s = warmHeron(plan, field, t, [])
    } else if (worldTime.dt > 0) stepHeron(r.s, worldTime.dt, field, t, r.threats)
    poseBones(r.s, field, bones.value)
    // 12 m より遠いときは粗い形
    getViewer(state, r.viewer, r.fwd)
    const farD = tier === 'high' ? 12 : 8
    const far = Math.hypot(r.s.x - r.viewer.x, r.s.z - r.viewer.z) > farD + (mesh.geometry === geometryFar ? -0.5 : 0.5)
    const g = far ? geometryFar : geometry
    if (mesh.geometry !== g) mesh.geometry = g
    if (debugHooks.probe === 'grounding' || debugHooks.probe === 'crabs') {
      const sec = Math.floor(t)
      if (sec !== r.logged && (r.logged < 0 || sec % (debugHooks.probe === 'crabs' ? 10 : 2) === 0)) {
        r.logged = sec
        const s = r.s
        const gaps = s.feet.map((f) => +(f.y - field.meshHeightAt(f.x, f.z)).toFixed(4))
        console.info(
          `[probe] heron ${JSON.stringify({ t: +t.toFixed(2), st: s.st, x: +s.x.toFixed(2), z: +s.z.toFixed(2), air: +s.airY.toFixed(2), footGap: gaps, swing: s.feet.map((f) => f.swing >= 0) })}`,
        )
      }
    }
  })

  return <primitive object={mesh} />
}

/** 検証用（node のスクリプトから呼ぶ。描画には使わない） */
