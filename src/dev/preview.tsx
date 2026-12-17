/// <reference types="vite/client" />
/**
 * 撮影用のプレビュー（Spec §9.1）。開発サーバが /preview.html で配る。本番のビルドには入らない。
 *
 * 引数:
 *   vp=V01                    §9.3 の視点（カメラ・注視点・fov・時刻）。cam・look・fov・t で個別に上書きできる
 *   cam=x,y,z look=x,y,z fov=50
 *   t=1000 | t=live           時刻を止める（useServerClock().now() = t·1000、Physics を止める、debugHooks.frozen）
 *   q=high | q=low            ティアの上書き
 *   caps=mobile               実機の上限（sampler 16、fragment の uniform 224、varying 15、
 *                             OES_texture_float_linear・EXT_float_blend 無し）
 *   xr=sim                    VR 中の設定を強制する
 *   sun=az,el                 太陽の方位と仰角（度）
 *   only=Ocean,Terrain        指定した Slot 以外を unmount（時計・場・光・当たりは常に動く）
 *   hide=Palms,Crabs          指定した Slot を unmount
 *   stats=1                   準備の後、data-preview-stats に JSON を書き、console.info にも出す
 *   threat=x,z                カニとクロサギの脅威の点
 *   probe=1|colliders|grounding|swashacf|wader   検査（各担当が debugHooks.probe を読む）
 *   probe=shaders             共有の GLSL の全関数を呼ぶ材質をコンパイルする（A1 の自己確認）
 *   probe=farshadow           レイヤー 20 だけの箱を置き、遠くの影の焼き込みを確かめる
 *   probe=triplanar           三方向投影の向きの確かめ（triplanarProbe.tsx。?sun=az,el と真上の cam・look で撮る）
 *   audioDebug=1              音の予定を console.info に出す
 *   remount=1                 準備の後に World を一度外して戻す（Review Focus 2）。mount の前・外した直後・戻した後の
 *                             scene.environment・environmentIntensity・background・toneMapping・露出と GPU の資源の数を
 *                             console.info に出し、戻した後の準備が済んでから previewReady を立てる
 *
 * 準備ができたら document.documentElement.dataset.previewReady = '1'。条件: Suspense が解けた、jobs.pending === 0、
 * envState.ready、envState.cloudsFilled、全 Slot の compileAsync と WarmUp が終わった、の全部がそろってから 10 フレーム後
 * （かつ、その後に Lighting が遠くの影の代理のメッシュを 2 回調べた後）。
 * 準備の後、全モードで各 program の fragment の sampler を数え、MAX_SAMPLERS（14）を超えたら console.error を出す。
 * 準備の後、data-preview-diag に { shaderErrors, failed, samplerOver, maxSamplers } の JSON を書き（vp-shot が読む）、
 * 時計の値（abs・uTime・uSwTime）を console.info に出す。
 */
import { Canvas, useThree } from '@react-three/fiber'
import { Physics } from '@react-three/rapier'
import { XRiftProvider } from '@xrift/world-components'
import type { CameraConfig, PhysicsConfig } from '@xrift/world-components'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MeshPhysicalMaterial, MeshStandardMaterial, PCFShadowMap, SphereGeometry, type PerspectiveCamera, type WebGLRenderer } from 'three'
import xriftConfig from '../../xrift.json'
import { boundaryStats } from '../components/Boundary'
import { colliderStats } from '../components/Terrain/collider'
import { terrainMeshStats } from '../components/Terrain/mesh'
import { lightingDebug } from '../components/Lighting'
import { World } from '../World'
import { worldTime } from '../world/clock'
import { dirFromAzEl, MAX_SAMPLERS } from '../world/constants'
import { debugHooks } from '../world/debug'
import { getIslandField, height, loadIslandField, shoreDistanceBuildMs, shoreDistanceFullMs } from '../world/islandField'
import { jobs } from '../world/jobs'
import { getQualityTier, refreshXr, setQualityOverride, type QualityTier } from '../world/quality'
import { useSafeFrame } from '../world/safeFrame'
import { makeDepthMaterial, patchMaterial, type Feature, type Injection } from '../world/shaderPatch'
import { SLOT_NAMES, slotsSettled, warmState } from '../world/slot'
import { useMaterialArrays } from '../world/textureArrays'
import { envState, GLOBAL_UNIFORMS } from '../world/uniforms'
import { ColliderProbe, FarShadowProbe, groundingProbe, sceneSnapshot, swashAcfProbe } from './probes'
import { TriplanarProbe } from './triplanarProbe'
import { findViewpoint, needsField, resolveViewpoint, type Vec3 } from './viewpoints'

const query = new URLSearchParams(window.location.search)

function readNums(name: string, n: number): number[] | null {
  const raw = query.get(name)
  if (raw === null) return null
  const parts = raw.split(',').map(Number)
  return parts.length === n && parts.every(Number.isFinite) ? parts : null
}

function readList(name: string): string[] {
  return (query.get(name) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

const worldConfig = xriftConfig.world as { camera?: CameraConfig; physics?: PhysicsConfig }

// ---- 起動前の設定（renderer を作る前に行う） ----

const caps = query.get('caps')
if (caps === 'mobile') {
  const proto = WebGL2RenderingContext.prototype
  const getParameter = proto.getParameter
  proto.getParameter = function (this: WebGL2RenderingContext, pname: number) {
    if (pname === 0x8872) return 16 // MAX_TEXTURE_IMAGE_UNITS
    if (pname === 0x8dfd) return 224 // MAX_FRAGMENT_UNIFORM_VECTORS
    if (pname === 0x8dfc) return 15 // MAX_VARYING_VECTORS
    return getParameter.call(this, pname)
  }
  const blocked = new Set(['OES_texture_float_linear', 'EXT_float_blend'])
  const getSupported = proto.getSupportedExtensions
  proto.getSupportedExtensions = function (this: WebGL2RenderingContext) {
    return (getSupported.call(this) ?? []).filter((e) => !blocked.has(e))
  }
  const getExtension = proto.getExtension as (this: WebGL2RenderingContext, name: string) => unknown
  proto.getExtension = function (this: WebGL2RenderingContext, name: string) {
    return blocked.has(name) ? null : getExtension.call(this, name)
  } as typeof proto.getExtension
}

debugHooks.fastJobs = true

const q = query.get('q')
if (q === 'high' || q === 'low') setQualityOverride(q as QualityTier)

if (query.get('xr') === 'sim') {
  debugHooks.xrSim = true
  refreshXr()
}

const sun = readNums('sun', 2)
if (sun) {
  debugHooks.sunOverride = [sun[0], sun[1]]
  GLOBAL_UNIFORMS.uSunDir.value.set(...dirFromAzEl(sun[0], sun[1])).normalize()
}

const only = readList('only')
if (only.length > 0) for (const n of SLOT_NAMES) if (!only.includes(n)) debugHooks.hidden.add(n)
for (const n of readList('hide')) debugHooks.hidden.add(n)

const threat = readNums('threat', 2)
if (threat) debugHooks.threat = [threat[0], threat[1]]
debugHooks.probe = query.get('probe')
debugHooks.audioDebug = query.get('audioDebug') === '1'
debugHooks.stats = query.get('stats') === '1'
const remount = query.get('remount') === '1'

const vpDef = findViewpoint(query.get('vp') ?? '')
if (query.get('vp') && !vpDef) console.error(`[preview] unknown viewpoint '${query.get('vp')}'`)

interface Setup {
  cam: Vec3
  look: Vec3
  fov: number
  frozenSeconds: number | null
}

async function resolveSetup(): Promise<Setup> {
  // 視点の時刻が場に依る（遡上の位相）ときは、描画の前に場のベイクを待つ
  const field = vpDef && needsField(vpDef) ? await loadIslandField() : getIslandField()
  const vp = vpDef ? resolveViewpoint(vpDef, field) : null
  const tRaw = query.get('t')
  const frozenSeconds = tRaw === 'live' ? null : tRaw !== null && Number.isFinite(Number(tRaw)) ? Number(tRaw) : vp ? vp.t : null
  const cam = (readNums('cam', 3) as Vec3 | null) ?? vp?.cam ?? [1, 2.5, -18]
  const look = (readNums('look', 3) as Vec3 | null) ?? vp?.look ?? [9.55, 0.3, -43.7]
  const fovQ = Number(query.get('fov'))
  const fov = Number.isFinite(fovQ) && fovQ > 0 ? fovQ : (vp?.fov ?? 50)
  const ground = height(cam[0], cam[2])
  console.info(
    `[preview] setup ${JSON.stringify({ vp: vp?.id ?? null, cam: cam.map((v) => +v.toFixed(3)), look, fov, t: frozenSeconds, groundClearance: +(cam[1] - ground).toFixed(3) })}`,
  )
  return { cam, look, fov, frozenSeconds }
}

// ---- Canvas の中の部品 ----

function FixedCamera({ setup }: { setup: Setup }) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera
  useLayoutEffect(() => {
    camera.fov = setup.fov
    camera.position.set(...setup.cam)
    camera.lookAt(...setup.look)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
  }, [camera, setup])
  return null
}

const SAMPLER_TYPES = new Set([
  0x8b5e, 0x8b5f, 0x8b60, 0x8b62, 0x8dc1, 0x8dc4, 0x8dc5, 0x8dca, 0x8dcb, 0x8dcc, 0x8dcf, 0x8dd2, 0x8dd3, 0x8dd4, 0x8dd7,
])

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** program ごとの fragment の sampler の数（宣言だけで使われない物は数えない） */
function countFragmentSamplers(gl: WebGLRenderer): { max: number; worst: string; over: string[] } {
  const ctx = gl.getContext() as WebGL2RenderingContext
  let max = 0
  let worst = ''
  const over: string[] = []
  const programs = gl.info.programs ?? []
  for (let pi = 0; pi < programs.length; pi++) {
    const prog = programs[pi]
    const p = (prog as unknown as { program: WebGLProgram }).program
    if (!p) continue
    let fsrc = ''
    for (const sh of ctx.getAttachedShaders(p) ?? []) {
      if (ctx.getShaderParameter(sh, ctx.SHADER_TYPE) === ctx.FRAGMENT_SHADER) fsrc = ctx.getShaderSource(sh) ?? ''
    }
    const n = ctx.getProgramParameter(p, ctx.ACTIVE_UNIFORMS) as number
    let count = 0
    for (let i = 0; i < n; i++) {
      const info = ctx.getActiveUniform(p, i)
      if (!info || !SAMPLER_TYPES.has(info.type)) continue
      const base = info.name.replace(/\[0\]$/, '').replace(/\[\d+\].*$/, '')
      const hits = fsrc.match(new RegExp(`\\b${escapeRe(base)}\\b`, 'g'))?.length ?? 0
      if (hits >= 2) count += info.size
    }
    const label = (prog as unknown as { name?: string }).name || `program#${pi}`
    if (count > max) {
      max = count
      worst = label
    }
    if (count > MAX_SAMPLERS) over.push(`${label}=${count}`)
  }
  return { max, worst, over }
}

/**
 * `probe=shaders`: 共有の GLSL のすべての関数を呼ぶ材質（MeshPhysical の high・MeshStandard の low・影の深度）を
 * スポーンの前に小さく置き、コンパイルとリンクを確かめる（失敗は three が console.error に出す）。
 */
function ShaderSelfTest() {
  const tier = getQualityTier()
  const arr = useMaterialArrays()
  const objs = useMemo(() => {
    const frag: Injection = {
      stage: 'fragment',
      anchor: '#include <normal_fragment_maps>',
      where: 'after',
      label: 'selftest',
      code: /* glsl */ `
{
  float r0; float film; float r1; float u; int k;
  vec3 nW = islViewToWorldN(normal);
  vec3 c = islSandAlbedo(vIslWorldPos.xz, vIslWorldPos.y, vec3(0.0, 1.0, 1.0), r0, film);
  c += islRockAlbedo(vIslWorldPos, nW, 0.5, r1);
  vec4 ta = islTriSample(uTestArr, 0.0, vIslWorldPos, nW, 2.0);
  vec3 tn = islTriNormal(uTestArr, 1.0, vIslWorldPos, nW, 2.0, 1.0);
  vec4 cb = islCoastB(vIslWorldPos.xz);
  float wh = islWrackH(vIslWorldPos.xz) + islWrackH2(vIslWorldPos.xz) + islWrackMask(vIslWorldPos.xz) + islHeightHi(vIslWorldPos.xz);
  float R = swRunup(0.0, 1.0, vIslWorldPos.xz, u, k);
  float dry = swDry(0.0, 1.0, vIslWorldPos.xz, 0.2) + swBaseline(0.5) + (swColliding(0.0) ? 1.0 : 0.0);
  float g = islGust(vIslWorldPos.xz) + islFoam(vIslWorldPos.xz, 0.5);
  vec3 uw = islUnderwater(c, vIslWorldPos, nW, 0.5, vec2(0.0));
  vec3 air = islAerial(c, vIslWorldPos, cameraPosition) + islFarSea(vec3(0.0, -0.1, 1.0), 1.5) + islAirlight(vec3(1.0, 0.0, 0.0));
  float sv = islSkyVis(vIslWorldPos, 1.0) + uDetail + uTime + uSwTime;
  diffuseColor.rgb = mix(diffuseColor.rgb, uw + air + ta.rgb + tn + cb.rgb + vec3(wh + R + dry + g + float(k) + u + film + r0 + r1 + sv), 1e-4);
}
`,
    }
    const vert: Injection = {
      stage: 'vertex',
      anchor: '#include <begin_vertex>',
      where: 'after',
      label: 'selftest',
      code: /* glsl */ `
{
  vec4 ca = islCoastA(position.xz);
  transformed.y += 1e-4 * (ca.x + islGust(position.xz) + islHeightHi(position.xz));
}
`,
    }
    const all: Feature[] = ['noise', 'coast', 'swash', 'wind', 'triplanar', 'underwater', 'foam', 'aerial', 'cloudShadow', 'lightHook', 'foliage', 'skyVis', 'sand', 'rock', 'worldPos', 'srgbVertexColor']
    const uniforms = { uTestArr: { value: arr.color } }
    const phys = patchMaterial(new MeshPhysicalMaterial({ color: '#ffffff', clearcoat: 1, vertexColors: false }), {
      key: 'selftest/physical',
      tier,
      features: all,
      defines: { ISL_SKYVIS_HEIGHT: '' },
      uniforms,
      inject: [frag, vert],
    })
    const std = patchMaterial(new MeshStandardMaterial({ color: '#ffffff' }), {
      key: 'selftest/standard',
      tier: 'low',
      features: all,
      uniforms,
      inject: [frag, vert],
    })
    const depth = makeDepthMaterial('selftest', {
      features: ['wind', 'coast'],
      inject: [{ stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', label: 'selftest-depth', code: 'transformed.x += 1e-4 * islGust(position.xz);' }],
    })
    const geo = new SphereGeometry(0.05, 8, 6)
    return { phys, std, depth, geo }
  }, [tier, arr])
  useEffect(
    () => () => {
      objs.phys.dispose()
      objs.std.dispose()
      objs.depth.dispose()
      objs.geo.dispose()
    },
    [objs],
  )
  return (
    <group name="shaderSelfTest" position={[1, 1.2, -19.5]}>
      <mesh geometry={objs.geo} material={objs.phys} castShadow customDepthMaterial={objs.depth} />
      <mesh geometry={objs.geo} material={objs.std} position={[0.15, 0, 0]} />
    </group>
  )
}

const t0 = performance.now()

/** 準備の判定・統計・sampler の検査。準備ができたら onReady を 1 回呼ぶ（呼ぶ側が previewReady を立てる） */
function Readiness({ onReady }: { onReady: () => void }) {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const frames = useRef(-1)
  const done = useRef(false)
  const swashDone = useRef(false)
  const farAt = useRef(-1)
  const last = useRef({ calls: 0, triangles: 0 })

  // ClockDriver（priority −10）が stats=1 のとき gl.info を手で reset するので、その前に前のフレームの値を読む
  useSafeFrame(
    'preview/statsRead',
    () => {
      if (!debugHooks.stats) return
      last.current = { calls: gl.info.render.calls, triangles: gl.info.render.triangles }
    },
    -11,
  )

  useSafeFrame('preview/ready', () => {
    const spawn = scene.getObjectByName('__spawn')
    if (spawn && spawn.visible) spawn.visible = false
    const field = getIslandField()
    if (field && debugHooks.probe === 'swashacf' && !swashDone.current) {
      swashDone.current = true
      swashAcfProbe(field)
    }
    if (done.current) return
    const skyOk = debugHooks.hidden.has('Sky') || debugHooks.failed.has('Slot:Sky') || (envState.ready && envState.cloudsFilled)
    const ok = field !== null && jobs.pending === 0 && skyOk && slotsSettled() && warmState.done
    if (!ok) {
      frames.current = -1
      farAt.current = -1
      return
    }
    frames.current++
    // 全部がそろった後に、遠くの影の代理のメッシュを 1 回以上調べてから（Lighting は 15 フレームおき）
    if (farAt.current < 0) farAt.current = lightingDebug.farChecks
    if (frames.current < 10 || lightingDebug.farChecks <= farAt.current + 1) return
    done.current = true
    const s = countFragmentSamplers(gl)
    if (s.over.length > 0) console.error(`[preview] fragment samplers exceed ${MAX_SAMPLERS}: ${s.over.join(', ')}`)
    if (debugHooks.shaderErrors.length > 0) console.error(`[preview] shader patch errors: ${debugHooks.shaderErrors.join(', ')}`)
    if (debugHooks.failed.size > 0) console.error(`[preview] failed: ${[...debugHooks.failed].join(', ')}`)
    if (debugHooks.probe === 'grounding' && field) groundingProbe(scene, field)
    document.documentElement.dataset.previewDiag = JSON.stringify({
      shaderErrors: debugHooks.shaderErrors.length,
      failed: [...debugHooks.failed],
      samplerOver: s.over,
      maxSamplers: s.max,
    })
    console.info(
      `[preview] clock ${JSON.stringify({ abs: worldTime.abs, uTime: GLOBAL_UNIFORMS.uTime.value, uSwTime: GLOBAL_UNIFORMS.uSwTime.value, frozen: debugHooks.frozen })}`,
    )
    if (debugHooks.stats) {
      const mesh = terrainMeshStats()
      const stats = {
        calls: last.current.calls,
        triangles: last.current.triangles,
        geometries: gl.info.memory.geometries,
        textures: gl.info.memory.textures,
        programs: gl.info.programs?.length ?? 0,
        maxSamplers: s.max,
        maxSamplersProgram: s.worst,
        bakeMs: Math.round(field?.bakeMs ?? 0),
        bakeStages: field?.bakeStages ?? null,
        shoreDistanceMs: Math.round(shoreDistanceBuildMs()),
        shoreDistanceFullMs: Math.round(shoreDistanceFullMs()),
        terrainMesh: mesh,
        collider: colliderStats.value,
        boundary: boundaryStats,
        shadowBox: lightingDebug.shadowBox
          ? {
              center: lightingDebug.shadowBox.center.map((v) => +v.toFixed(3)),
              half: lightingDebug.shadowBox.half,
              mapSize: lightingDebug.shadowBox.mapSize,
            }
          : null,
        farShadow: lightingDebug.farShadow,
        loadMs: Math.round(performance.now() - t0),
      }
      const json = JSON.stringify(stats)
      document.documentElement.dataset.previewStats = json
      console.info(`[preview] stats ${json}`)
    }
    onReady()
  })
  return null
}

type Phase = 'pre' | 'mount' | 'unmounted' | 'remount' | 'done'

/** remount=1 の段階を進め、各段階の scene の値を console.info に出す */
function RemountLogger({ phase, setPhase }: { phase: Phase; setPhase: (p: Phase) => void }) {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const frames = useRef(0)
  const lastPhase = useRef<Phase | null>(null)
  useSafeFrame('preview/remount', () => {
    if (lastPhase.current !== phase) {
      lastPhase.current = phase
      frames.current = 0
    }
    frames.current++
    if (phase === 'pre' && frames.current === 3) {
      console.info(`[preview] remount before-mount ${JSON.stringify(sceneSnapshot(gl, scene))}`)
      setPhase('mount')
    } else if (phase === 'unmounted' && frames.current === 5) {
      console.info(`[preview] remount after-unmount ${JSON.stringify(sceneSnapshot(gl, scene))}`)
      setPhase('remount')
    }
  })
  return null
}

function Preview({ setup }: { setup: Setup }) {
  const serverClock = useMemo(
    () =>
      setup.frozenSeconds === null
        ? undefined
        : {
            now: () => (setup.frozenSeconds as number) * 1000,
            uncertainty: 0,
            synced: true,
            timeJumpCount: 0,
            lastTimeJumpMs: 0,
          },
    [setup],
  )
  const physics = worldConfig.physics
  const [phase, setPhase] = useState<Phase>(remount ? 'pre' : 'mount')
  const worldOn = phase === 'mount' || phase === 'remount' || phase === 'done'
  const onReady = () => {
    if (phase === 'mount' && remount) {
      setPhase('unmounted')
      return
    }
    document.documentElement.dataset.previewReady = '1'
    if (phase === 'remount') setPhase('done')
  }
  return (
    <XRiftProvider baseUrl="/" serverClockImplementation={serverClock}>
      <Canvas
        shadows={{ type: PCFShadowMap }}
        gl={{ preserveDrawingBuffer: true, stencil: true }}
        camera={{ position: setup.cam, fov: setup.fov, near: worldConfig.camera?.near ?? 0.1, far: worldConfig.camera?.far ?? 2500 }}
        onCreated={({ gl }) => {
          if (debugHooks.stats) gl.info.autoReset = false
        }}
      >
        <FixedCamera setup={setup} />
        <Physics paused={setup.frozenSeconds !== null} gravity={[0, -(physics?.gravity ?? 9.81), 0]}>
          {worldOn ? <World /> : null}
          {debugHooks.probe === 'colliders' && worldOn ? <ColliderProbe key={phase} /> : null}
        </Physics>
        {debugHooks.probe === 'shaders' ? <ShaderSelfTest /> : null}
        {debugHooks.probe === 'triplanar' ? <TriplanarProbe /> : null}
        {debugHooks.probe === 'farshadow' ? <FarShadowProbe /> : null}
        {remount ? <RemountLogger phase={phase} setPhase={setPhase} /> : null}
        {worldOn && phase !== 'done' ? <Readiness key={phase} onReady={onReady} /> : null}
        {remount && phase === 'done' ? <RemountAfter /> : null}
      </Canvas>
    </XRiftProvider>
  )
}

/** remount=1: 戻した後の準備が済んだときの値 */
function RemountAfter() {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const logged = useRef(false)
  useSafeFrame('preview/remountAfter', () => {
    if (logged.current) return
    logged.current = true
    console.info(`[preview] remount after-remount ${JSON.stringify(sceneSnapshot(gl, scene))}`)
  })
  return null
}

debugHooks.frozen = query.get('t') !== 'live' && (query.get('t') !== null || vpDef !== null)

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Root element not found')
// HMR でこのモジュールが再実行されても、同じ要素に createRoot を 2 回呼ばない（React がエラーを出すため）
const rootHolder = rootElement as HTMLElement & { islPreviewRoot?: ReturnType<typeof createRoot> }
const root = rootHolder.islPreviewRoot ?? createRoot(rootElement)
rootHolder.islPreviewRoot = root
resolveSetup().then(
  (setup) => {
    debugHooks.frozen = setup.frozenSeconds !== null
    root.render(<Preview setup={setup} />)
  },
  (error: unknown) => console.error('[preview] setup failed', error),
)
