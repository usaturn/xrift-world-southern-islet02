/**
 * 海の検査（プレビュー専用。debugHooks.probe が null の本番では描かない）。
 *
 * - probe=1: CPU の waterLevelAt とシェーダーの頂点の高さの差を確かめる。海の頂点と同じ GLSL（ocShore + Gerstner）を
 *   点の描画で浮動小数点の描画先に書いて読み戻し、同じ静止位置の CPU の値（surfaceAtRest）と比べる。結果は
 *   console.info と document.documentElement.dataset.oceanProbe。水面の目印（赤い小球、中心が CPU の水位）も置く。
 * - probe=wader: V12 の前を 0.5 m/s で行き来する仮の人（uWaders の最後の枠に入る）。
 */
import { useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  FloatType,
  type Group,
  type IUniform,
  MeshStandardMaterial,
  NearestFilter,
  OrthographicCamera,
  Points,
  PointsMaterial,
  RGBAFormat,
  Scene,
  SphereGeometry,
  CapsuleGeometry,
  Vector3,
  WebGLRenderTarget,
} from 'three'
import { worldTime } from '../../world/clock'
import { debugHooks } from '../../world/debug'
import { gridParams } from '../../world/ocean/grid'
import { makeOceanUniforms, updateOceanUniforms } from '../../world/ocean/material'
import { oceanDefines, VERTEX_BEGIN, VERTEX_MAIN, VERTEX_PRELUDE } from '../../world/ocean/oceanGlsl'
import { getOceanTextures } from '../../world/ocean/textures'
import type { QualityTier } from '../../world/quality'
import { useSafeFrame } from '../../world/safeFrame'
import { patchMaterial } from '../../world/shaderPatch'
import { getViewer } from '../../world/viewer'
import { gridSpacingAt, surfaceAtRest, waterLevelAt } from '../../world/waterSurface'
import { getIslandField } from '../../world/islandField'

/** ?probe=wader の仮の人（Ocean が uWaders に入れる） */
export const waderProbeState = { active: false, x: 0, z: 0, speed: 0 }

function WaderProbe() {
  const ref = useRef<Group>(null)
  const geo = useMemo(() => new CapsuleGeometry(0.13, 1.25, 4, 12), [])
  const mat = useMemo(() => new MeshStandardMaterial({ color: new Color(0.35, 0.3, 0.28), roughness: 0.8 }), [])
  useEffect(() => {
    waderProbeState.active = true
    return () => {
      waderProbeState.active = false
      geo.dispose()
      mat.dispose()
    }
  }, [geo, mat])
  useSafeFrame('Ocean/waderProbe', () => {
    // (−12, −38.5) と (−8, −38.5) のあいだを 0.5 m/s で行き来する（周期 16 s）
    const t = worldTime.abs
    const ph = ((t % 16) + 16) % 16
    const s = ph < 8 ? ph / 8 : 2 - ph / 8
    const x = -12 + 4 * s
    const z = -38.5
    waderProbeState.x = x
    waderProbeState.z = z
    waderProbeState.speed = 0.5
    const f = getIslandField()
    const g = f ? f.heightAt(x, z) : -0.6
    ref.current?.position.set(x, g + 0.75, z)
  })
  return (
    <group ref={ref}>
      <mesh geometry={geo} material={mat} castShadow />
    </group>
  )
}

/** 検査する静止位置（カメラの周り・浜から礁へ・礁嶺） */
function probePoints(cx: number, cz: number): Array<[number, number]> {
  const pts: Array<[number, number]> = []
  for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) pts.push([cx - 28 + i * 8, cz - 28 + j * 8])
  // V01 の視線（浜 → 礁 → 外海）
  for (let k = 0; k < 32; k++) {
    const s = k / 31
    pts.push([1 + s * 30, -21 - s * 160])
  }
  // 遡上面の近く
  for (let k = 0; k < 32; k++) pts.push([-1.5 + (k % 8) * 0.25, -27 - Math.floor(k / 8) * 1.5])
  return pts
}

function HeightProbe({ tier }: { tier: QualityTier }) {
  const gl = useThree((s) => s.gl)
  const frames = useRef(0)
  const done = useRef(false)
  const tmp = useMemo(() => ({ pos: new Vector3(), fwd: new Vector3() }), [])
  const objs = useMemo(() => {
    const tex = getOceanTextures()
    const grid = gridParams(tier)
    if (!tex) return null
    const { u, waves } = makeOceanUniforms(tier, grid, tex.slope)
    const W = 16
    const H = 8
    const geo = new BufferGeometry()
    geo.setAttribute('position', new BufferAttribute(new Float32Array(W * H * 3), 3))
    const idx = new Float32Array(W * H)
    for (let i = 0; i < W * H; i++) idx[i] = i
    geo.setAttribute('aIdx', new BufferAttribute(idx, 1))
    const mat = new PointsMaterial({ size: 1, sizeAttenuation: false, toneMapped: false })
    mat.name = 'ocean/heightProbe'
    patchMaterial(mat, {
      key: mat.name,
      tier,
      features: ['noise', 'coast', 'swash'],
      defines: oceanDefines({ waves: waves.length, high: tier === 'high', env: true }),
      uniforms: u as unknown as Record<string, IUniform>,
      inject: [
        { stage: 'vertex', anchor: '#include <common>', where: 'after', code: `${VERTEX_PRELUDE}\nattribute float aIdx;\nvarying vec3 vPrb;\n`, label: 'prb/v' },
        { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'before', code: VERTEX_MAIN, label: 'prb/main' },
        { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'replace', code: VERTEX_BEGIN, label: 'prb/begin' },
        {
          stage: 'vertex',
          anchor: '#include <clipping_planes_vertex>',
          where: 'after',
          code: `vPrb = ocDisp; { float px = mod(aIdx, ${W}.0), py = floor(aIdx / ${W}.0); gl_Position = vec4((px + 0.5) / ${W}.0 * 2.0 - 1.0, (py + 0.5) / ${H}.0 * 2.0 - 1.0, 0.0, 1.0); gl_PointSize = 1.0; }`,
          label: 'prb/pos',
        },
        { stage: 'fragment', anchor: '#include <common>', where: 'after', code: 'varying vec3 vPrb;', label: 'prb/f' },
        { stage: 'fragment', anchor: '#include <opaque_fragment>', where: 'replace', code: 'gl_FragColor = vec4(vPrb, 1.0);', label: 'prb/out' },
      ],
    })
    const pts = new Points(geo, mat)
    pts.frustumCulled = false
    const scene = new Scene()
    scene.add(pts)
    const rt = new WebGLRenderTarget(W, H, { type: FloatType, format: RGBAFormat, minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false })
    const cam = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
    return { u, waves, grid, geo, mat, pts, scene, rt, cam, W, H }
  }, [tier])
  useEffect(
    () => () => {
      if (!objs) return
      objs.geo.dispose()
      objs.mat.dispose()
      objs.rt.dispose()
    },
    [objs],
  )
  useSafeFrame('Ocean/heightProbe', (s) => {
    if (!objs || done.current) return
    frames.current++
    if (frames.current < 20) return
    done.current = true
    getViewer(s, tmp.pos, tmp.fwd)
    const cx = Math.round(tmp.pos.x / 0.25) * 0.25
    const cz = Math.round(tmp.pos.z / 0.25) * 0.25
    const tAbs = worldTime.abs
    updateOceanUniforms(objs.u, objs.waves, tAbs)
    const P = probePoints(cx, cz)
    const pos = objs.geo.getAttribute('position') as BufferAttribute
    const n = Math.min(P.length, objs.W * objs.H)
    for (let i = 0; i < objs.W * objs.H; i++) {
      const p = P[Math.min(i, n - 1)]
      pos.setXYZ(i, p[0] - cx, 0, p[1] - cz)
    }
    pos.needsUpdate = true
    objs.pts.position.set(cx, 0, cz)
    objs.pts.updateMatrixWorld()
    const prev = gl.getRenderTarget()
    const xr = gl.xr.enabled
    gl.xr.enabled = false
    gl.setRenderTarget(objs.rt)
    gl.setClearColor(0x000000, 0)
    gl.clear()
    gl.render(objs.scene, objs.cam)
    const buf = new Float32Array(objs.W * objs.H * 4)
    gl.readRenderTargetPixels(objs.rt, 0, 0, objs.W, objs.H, buf)
    gl.setRenderTarget(prev)
    gl.xr.enabled = xr
    const out = { x: 0, y: 0, z: 0 }
    let maxErr = 0
    let sumErr = 0
    let worst: unknown = null
    let maxInv = 0
    const rows: unknown[] = []
    for (let i = 0; i < n; i++) {
      const [x0, z0] = P[i]
      const sp = gridSpacingAt(x0, z0)
      surfaceAtRest(x0, z0, tAbs, sp, out)
      const gy = buf[i * 4]
      const e = Math.abs(gy - out.y)
      // waterLevelAt（水平の変位を戻す版）が同じ高さを返すか
      const inv = Math.abs(waterLevelAt(out.x, out.z, tAbs) - out.y)
      maxInv = Math.max(maxInv, inv)
      sumErr += e
      if (e > maxErr) {
        maxErr = e
        worst = { x0: +x0.toFixed(2), z0: +z0.toFixed(2), gpu: +gy.toFixed(4), cpu: +out.y.toFixed(4) }
      }
      if (i % 16 === 0) rows.push([+x0.toFixed(1), +z0.toFixed(1), +gy.toFixed(3), +out.y.toFixed(3)])
    }
    const res = { n, maxErr: +maxErr.toFixed(4), meanErr: +(sumErr / n).toFixed(4), maxInverseErr: +maxInv.toFixed(4), worst, rows, t: tAbs }
    document.documentElement.dataset.oceanProbe = JSON.stringify(res)
    console.info(`[ocean] probe ${JSON.stringify(res)}`)
  })
  return null
}

/** 水面の目印: 中心が CPU の水位の赤い小球（半径 2 cm）。シェーダーの面が中心を通れば半分だけ見える */
function LevelMarkers() {
  const ref = useRef<Group>(null)
  const geo = useMemo(() => new SphereGeometry(0.02, 12, 8), [])
  const mat = useMemo(() => new MeshStandardMaterial({ color: new Color(1, 0.05, 0.05), roughness: 0.5 }), [])
  const spots = useMemo(() => {
    const out: Array<[number, number]> = []
    for (let k = 0; k < 9; k++) out.push([-3 + k * 0.6, -28.5 - k * 0.35])
    return out
  }, [])
  useEffect(
    () => () => {
      geo.dispose()
      mat.dispose()
    },
    [geo, mat],
  )
  useSafeFrame('Ocean/levelMarkers', () => {
    const g = ref.current
    if (!g) return
    const t = worldTime.abs
    g.children.forEach((c, i) => {
      const [x, z] = spots[i]
      c.position.set(x, waterLevelAt(x, z, t), z)
    })
  })
  return (
    <group ref={ref}>
      {spots.map((s, i) => (
        <mesh key={i} geometry={geo} material={mat} position={[s[0], 0, s[1]]} />
      ))}
    </group>
  )
}

export function OceanProbes({ tier }: { tier: QualityTier; halfFloat: boolean }) {
  const p = debugHooks.probe
  if (p === '1') {
    return (
      <>
        <HeightProbe tier={tier} />
        <LevelMarkers />
      </>
    )
  }
  if (p === 'wader') return <WaderProbe />
  return null
}
