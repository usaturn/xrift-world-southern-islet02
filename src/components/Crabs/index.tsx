/**
 * カニとクロサギ（Spec §5.F）。World の Slot "Crabs" の中に置く（FieldGate の中なので useIslandField() はすぐ返る）。
 *
 * - 配置は layout/fauna.ts（純粋関数）。ふるまいは sim.ts、姿勢と行列は rig.ts、痕跡は traces.ts、クロサギは heron.ts。
 * - 部品の InstancedMesh 6 つ（甲・脚の節・指節・はさみ・目・ヤドカリの殻）は 1 つの材質。影マップには入れない
 *   （castShadow false、受ける）。体の影は ContactShadows（動く、directional）、脚の影は乗算の帯。
 * - 痕跡と巣穴の図版は jobs で作り、use(promise) で待つ。
 * - 脅威: ローカルの利用者（useLocalPlayerPosition）、ほかの利用者（getMovement）、debugHooks.threat。
 *   camera.position は使わない。
 */
import { useUsers } from '@xrift/world-components'
import { use, useEffect, useMemo, useRef } from 'react'
import {
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  DynamicDrawUsage,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Mesh,
  type Material,
  Vector3,
} from 'three'
import { worldTime } from '../../world/clock'
import { ContactShadows, type ContactItem, type ContactShadowHandle } from '../../world/contactShadow'
import { debugHooks, type GroundingTag } from '../../world/debug'
import { type CoastSample, type IslandField, useIslandField } from '../../world/islandField'
import { enqueue } from '../../world/jobs'
import { placeFauna } from '../../world/layout/fauna'
import { useQuality } from '../../world/quality'
import { useSafeFrame } from '../../world/safeFrame'
import { waterlineAt } from '../../world/swash'
import { getViewer, useLocalPlayerPosition } from '../../world/viewer'
import { makeCarapace, makeClaw, makeDactyl, makeEye, makeHermitShell, makeSegment } from './geometry'
import { HeronView } from './heronView'
import { makeCrabMaterial, makeLegShadowMaterial, makeTraceMaterial } from './material'
import { type ContactSink, countParts, CrabRig, type CrabMeshes, CULL } from './rig'
import { type CrabSet, makeCrabs, type SimEnv, stepCrab, type Threat, warmStart, warmUp } from './sim'
import { buildAtlasJob, buildTraceGeometry } from './traces'

let atlasPromise: Promise<DataTexture> | null = null

/** 痕跡の図版（jobs で 1 回だけ作る。unmount では GPU の資源だけを返す） */
function loadAtlas(): Promise<DataTexture> {
  if (!atlasPromise) {
    const job = buildAtlasJob()
    atlasPromise = enqueue('crabs/traceAtlas', job.gen).then(() => job.out.tex as DataTexture)
  }
  return atlasPromise
}

function instanced(geometry: BufferGeometry, material: Material, count: number, name: string): InstancedMesh {
  const n = Math.max(1, count)
  geometry.setAttribute('aInst', new InstancedBufferAttribute(new Float32Array(n * 4), 4))
  const m = new InstancedMesh(geometry, material, n)
  m.name = name
  m.instanceColor = new InstancedBufferAttribute(new Float32Array(n * 3).fill(1), 3)
  m.instanceMatrix.setUsage(DynamicDrawUsage)
  m.instanceMatrix.array.fill(0)
  for (let i = 0; i < n; i++) m.instanceMatrix.array[i * 16 + 15] = 1
  m.count = count
  m.frustumCulled = false
  m.castShadow = false
  m.receiveShadow = true
  return m
}

/** 脅威の速さを位置の差から求める */
class ThreatTracker {
  readonly list: Threat[] = []
  private prev = new Map<string, { x: number; z: number; vx: number; vz: number }>()

  update(entries: Array<{ id: string; x: number; z: number }>, dt: number): Threat[] {
    this.list.length = 0
    const seen = new Set<string>()
    for (const e of entries) {
      seen.add(e.id)
      const p = this.prev.get(e.id)
      let vx = 0
      let vz = 0
      if (p && dt > 0) {
        const a = Math.min(1, dt * 6)
        vx = p.vx + ((e.x - p.x) / dt - p.vx) * a
        vz = p.vz + ((e.z - p.z) / dt - p.vz) * a
        // 瞬間移動（復帰・テレポート）は速さにしない
        if (Math.hypot(vx, vz) > 12) {
          vx = 0
          vz = 0
        }
      }
      this.prev.set(e.id, { x: e.x, z: e.z, vx, vz })
      this.list.push({ x: e.x, z: e.z, vx, vz })
    }
    for (const id of [...this.prev.keys()]) if (!seen.has(id)) this.prev.delete(id)
    return this.list
  }
}

/**
 * probe=crabs: スナガニ・イワガニ（巣穴の外）が遡上の水の下に入ったかを毎フレーム数え、5 s ごとに状態と一緒に出す
 * （受け入れの「数周期のあいだ水の下に入らない」の確かめ）
 */
function probeLog(p: { checks: number; viol: number; minMargin: number; logged: number }, set: CrabSet, field: IslandField, t: number): void {
  for (const c of set.all) {
    if (c.sp.kind === 1 || c.sink > 0.5) continue
    const w = waterlineAt(field, c.x, c.z, t)
    p.checks++
    if (w.covered) p.viol++
    const s = field.coastAt(c.x, c.z, PROBE_SAMPLE)
    p.minMargin = Math.min(p.minMargin, s.H - w.R)
  }
  const sec = Math.floor(t)
  if (sec === p.logged || (p.logged >= 0 && sec % 5 !== 0)) return
  p.logged = sec
  const states: Record<string, number> = {}
  for (const c of set.all) states[`${c.sp.kind}:${c.st}`] = (states[`${c.sp.kind}:${c.st}`] ?? 0) + 1
  const show = set.ghosts.slice(0, 3).map((c) => [c.st, +c.x.toFixed(2), +c.z.toFixed(2), +c.speed.toFixed(2), +c.sink.toFixed(2)])
  console.info(
    `[probe] crabs ${JSON.stringify({ t: +t.toFixed(2), checks: p.checks, underWater: p.viol, minMarginH: +p.minMargin.toFixed(3), states, showcase: show })}`,
  )
}
const PROBE_SAMPLE: CoastSample = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }

export function Crabs() {
  const field = useIslandField()
  const { tier, caps } = useQuality()
  const atlas = use(loadAtlas())
  const plan = useMemo(() => placeFauna(field, tier), [field, tier])

  const material = useMemo(() => makeCrabMaterial(tier), [tier])
  const traceMaterial = useMemo(() => {
    atlas.anisotropy = Math.max(1, Math.min(4, caps.maxAnisotropy))
    return makeTraceMaterial(tier, atlas)
  }, [tier, atlas, caps.maxAnisotropy])
  const legMaterial = useMemo(() => makeLegShadowMaterial(tier), [tier])
  const traceGeometry = useMemo(() => buildTraceGeometry(field, plan), [field, plan])

  const built = useMemo(() => {
    // 状態は最初のフレームで作り直す（時刻が確かなとき）。ここでは部品の数と仮の位置だけ
    const set = makeCrabs(plan, 0)
    const counts = countParts(set)
    const dactylGeo = makeDactyl()
    const meshes: CrabMeshes = {
      carapace: instanced(makeCarapace(), material, counts.carapace, 'crabs/carapace'),
      segment: instanced(makeSegment(), material, counts.seg, 'crabs/segments'),
      dactyl: instanced(dactylGeo, material, counts.dactyl, 'crabs/dactyls'),
      claw: instanced(makeClaw(), material, counts.claw, 'crabs/claws'),
      eye: instanced(makeEye(), material, counts.eye, 'crabs/eyes'),
      shells: [0, 1, 2].map((k) =>
        instanced(makeHermitShell(k as 0 | 1 | 2, tier === 'high' ? 1 : 2), material, counts.shells[k], `crabs/hermitShell${k}`),
      ) as CrabMeshes['shells'],
      stance: new InstancedMesh(dactylGeo, material, Math.max(1, counts.dactyl)),
    }
    // 接地の検査（N11）: 立脚の指節の写し（見えない）。振り出す脚は持ち上がるのが正しいので入れない
    meshes.stance.name = 'crabs/stanceDactyls'
    meshes.stance.visible = false
    meshes.stance.count = 0
    meshes.stance.frustumCulled = false
    meshes.stance.userData.grounding = { label: 'crab-dactyl' } satisfies GroundingTag
    const rig = new CrabRig(set, meshes, counts, CULL[tier])
    // 脚の影の帯
    const sg = new BufferGeometry()
    const pos = new BufferAttribute(rig.shadowPos, 3)
    pos.setUsage(DynamicDrawUsage)
    const shade = new BufferAttribute(rig.shadowShade, 3)
    shade.setUsage(DynamicDrawUsage)
    sg.setAttribute('position', pos)
    sg.setAttribute('aShade', shade)
    const idx: number[] = []
    for (let q = 0; q < counts.shadowQuads; q++) idx.push(q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3)
    sg.setIndex(idx)
    const legShadows = new Mesh(sg, legMaterial)
    legShadows.name = 'crabs/legShadows'
    legShadows.renderOrder = -2
    legShadows.frustumCulled = false
    const group = new Group()
    group.name = 'crabs'
    group.add(meshes.carapace, meshes.segment, meshes.dactyl, meshes.claw, meshes.eye, ...meshes.shells, meshes.stance, legShadows)
    for (let k = 0; k < 3; k++) if (counts.shells[k] === 0) meshes.shells[k].visible = false
    const items: ContactItem[] = set.all.map((c) => ({
      x: c.x,
      y: field.meshHeightAt(c.x, c.z),
      z: c.z,
      r: c.sp.kind === 1 ? 0.42 * c.shellH : 0.5 * c.sp.ref * c.k,
      h: c.sp.kind === 1 ? 0.8 * c.shellH : c.sp.kind === 0 ? 0.032 * c.k : 0.02 * c.k,
      directional: true,
    }))
    return { set, meshes, rig, legShadows, group, items, counts }
  }, [plan, tier, material, legMaterial, field])

  useEffect(
    () => () => {
      const m = built.meshes
      for (const mesh of [m.carapace, m.segment, m.dactyl, m.claw, m.eye, ...m.shells]) {
        mesh.geometry.dispose()
        mesh.dispose()
      }
      built.legShadows.geometry.dispose()
    },
    [built],
  )
  useEffect(() => () => material.dispose(), [material])
  useEffect(() => () => traceMaterial.dispose(), [traceMaterial])
  useEffect(() => () => legMaterial.dispose(), [legMaterial])
  useEffect(() => () => traceGeometry.dispose(), [traceGeometry])
  useEffect(() => () => atlas.dispose(), [atlas])

  const contactRef = useRef<ContactShadowHandle>(null)
  const localPos = useLocalPlayerPosition()
  const { remoteUsers, getMovement } = useUsers()
  const usersRef = useRef({ remoteUsers, getMovement })
  usersRef.current = { remoteUsers, getMovement }
  const run = useRef({
    inited: false,
    tracker: new ThreatTracker(),
    tmp: new Vector3(),
    viewer: new Vector3(),
    fwd: new Vector3(),
    entries: [] as Array<{ id: string; x: number; z: number }>,
    probe: { checks: 0, viol: 0, minMargin: Infinity, logged: -1 },
    t0: 0,
    handle: null as ContactShadowHandle | null,
    sink: null as unknown as ContactSink,
  })
  const builtRef = useRef(built)
  builtRef.current = built
  // 接触の影へ書く口（毎フレーム作らない）
  if (!run.current.sink) {
    const r = run.current
    r.sink = {
      set: (i, x, y, z, rad) => {
        const items = builtRef.current.items
        items[i].r = rad
        r.handle?.set(i, x, y, z)
      },
      commit: () => r.handle?.commit(),
    }
  }

  useSafeFrame('Crabs', (state) => {
    const r = run.current
    const { legShadows } = built
    if (!r.inited) {
      // 決定的な初期状態: 30 s の格子の時刻 T0 から今まで進める
      const t0 = warmStart(worldTime.abs)
      built.set = makeCrabs(plan, t0)
      built.rig = new CrabRig(built.set, built.meshes, built.counts, CULL[tier])
      r.t0 = t0
    }
    const { set, rig } = built
    // 脅威
    r.entries.length = 0
    localPos(r.tmp)
    // 位置がまだ無いとき（既定の原点）は脅威にしない
    if (Number.isFinite(r.tmp.x) && Number.isFinite(r.tmp.z) && (r.tmp.x !== 0 || r.tmp.z !== 0)) {
      r.entries.push({ id: '__local', x: r.tmp.x, z: r.tmp.z })
    }
    const u = usersRef.current
    for (const user of u.remoteUsers) {
      const mv = u.getMovement(user.id)
      if (mv) r.entries.push({ id: user.id, x: mv.position.x, z: mv.position.z })
    }
    if (debugHooks.threat) r.entries.push({ id: '__debug', x: debugHooks.threat[0], z: debugHooks.threat[1] })
    const threats = r.tracker.update(r.entries, worldTime.dt)
    const env: SimEnv = { field, t: worldTime.abs, threats, burrows: plan.burrows }
    if (!r.inited) {
      r.inited = true
      // 初期状態は脅威の無い浜（読み込んだ時に居合わせた人への反応は、最初のフレームから見えるように進める）
      warmUp(set, { ...env, threats: [] }, r.t0, worldTime.abs)
      env.t = worldTime.abs
    } else if (worldTime.dt > 0) {
      for (const c of set.all) stepCrab(c, worldTime.dt, env)
    }
    getViewer(state, r.viewer, r.fwd)
    r.handle = contactRef.current
    rig.update(r.viewer, r.fwd, r.handle ? r.sink : null, debugHooks.probe === 'grounding', field)
    const g = legShadows.geometry
    g.setDrawRange(0, rig.shadowUsed * 6)
    g.getAttribute('position').needsUpdate = true
    g.getAttribute('aShade').needsUpdate = true
    if (debugHooks.probe === 'crabs') probeLog(r.probe, set, field, worldTime.abs)
  })

  return (
    <>
      <primitive object={built.group} />
      <mesh name="crabs/traces" geometry={traceGeometry} material={traceMaterial} renderOrder={-2} frustumCulled={false} />
      <ContactShadows items={built.items} dynamic handle={contactRef} />
      <HeronView plan={plan} />
    </>
  )
}

export default Crabs
