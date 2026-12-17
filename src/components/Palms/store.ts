/**
 * ヤシのジオメトリの置き場（モジュールに 1 つ、ティアごと）。
 *
 * - 最初の読み込み（Suspense で待つ）: 全ヤシの low の段（low ティアは vlow も）、幼木・芽・落ちた葉・浸食崖の根、
 *   影だけの代理（low ティア）、遠くの影の代理、そのときのカメラの位置で必要な high・medium の段。
 * - その後の high・medium は PalmScene が request で jobs に頼む（同時に 3 つまで）。使わなくなった段は evict で返す。
 * - unmount では GPU の資源だけを返し、CPU のジオメトリはここに残す（付け直したら three が送り直す）。
 */
import { BufferAttribute, BufferGeometry, Vector3, type Camera } from 'three'
import type { IslandField } from '../../world/islandField'
import { enqueue } from '../../world/jobs'
import { JUVENILES, palmPlans, sproutPoints, type PalmPlan } from '../../world/layout/palms'
import type { QualityTier } from '../../world/quality'
import { buildExtras, buildPalmLevel, mergeShadowProxy, type ExtrasOutput, type LevelOutput, type PalmLevel } from './generator'
import { LodChooser, palmDistance } from './lod'

export interface LevelGeo {
  trunk: BufferGeometry
  leaves: BufferGeometry
  triangles: number
}

const MAX_INFLIGHT = 3

export class PalmStore {
  readonly plans: readonly PalmPlan[] = palmPlans()
  readonly geo: Array<Partial<Record<PalmLevel, LevelGeo>>>
  private readonly building = new Set<string>()
  extras: ExtrasOutput | null = null
  /** low ティアの影だけの代理（ヤシごと） */
  shadowProxy: BufferGeometry[] = []
  /** 遠くの影の代理（全ヤシの low の段の位置だけ、世界の座標） */
  farProxy: BufferGeometry | null = null
  /** 最初の読み込みのときに選んだ段 */
  initial: PalmLevel[] = []
  /** 生成の計算の時間（ms） */
  buildMs = 0
  builds = 0

  constructor(readonly tier: QualityTier) {
    this.geo = this.plans.map(() => ({}))
  }

  has(i: number, level: PalmLevel): boolean {
    return this.geo[i][level] !== undefined
  }

  get inflight(): number {
    return this.building.size
  }

  /** 段の生成を jobs に頼む。作り済み・作っている途中・同時の数の上限なら false */
  request(i: number, level: PalmLevel): boolean {
    const key = `${i}:${level}`
    if (this.has(i, level) || this.building.has(key)) return false
    if (this.building.size >= MAX_INFLIGHT) return false
    if (level === 'high' && this.plans[i].background) return false
    this.building.add(key)
    const out: LevelOutput = { trunk: null, leaves: null, triangles: 0 }
    const store = this
    const gen = (function* () {
      const t0 = performance.now()
      let spent = 0
      const it = buildPalmLevel(store.plans[i], level, out)
      let lap = t0
      for (;;) {
        const r = it.next()
        spent += performance.now() - lap
        if (r.done) break
        yield
        lap = performance.now()
      }
      store.buildMs += spent
      store.builds++
    })()
    enqueue(`palms/${this.plans[i].id}/${level}`, gen).then(
      () => {
        this.building.delete(key)
        if (out.trunk && out.leaves) this.geo[i][level] = { trunk: out.trunk, leaves: out.leaves, triangles: out.triangles }
      },
      () => {
        this.building.delete(key)
      },
    )
    return true
  }

  /** 段を捨てる（GPU と CPU の両方） */
  evict(i: number, level: PalmLevel): void {
    const g = this.geo[i][level]
    if (!g) return
    g.trunk.dispose()
    g.leaves.dispose()
    delete this.geo[i][level]
  }

  /** GPU の資源だけを返す（CPU の値は残す） */
  releaseGpu(): void {
    for (const m of this.geo) for (const g of Object.values(m)) {
      g?.trunk.dispose()
      g?.leaves.dispose()
    }
    for (const g of this.shadowProxy) g.dispose()
    this.farProxy?.dispose()
    this.extras?.trunk?.dispose()
    this.extras?.leaves?.dispose()
    this.extras?.fallen?.dispose()
  }
}

function farProxyGeometry(plans: readonly PalmPlan[], geo: ReadonlyArray<Partial<Record<PalmLevel, LevelGeo>>>): BufferGeometry {
  let nv = 0
  let ni = 0
  for (const m of geo) {
    const l = m.low
    if (!l) continue
    for (const g of [l.trunk, l.leaves]) {
      nv += g.getAttribute('position').count
      ni += g.getIndex()?.count ?? 0
    }
  }
  const pos = new Float32Array(nv * 3)
  const idx = new Uint32Array(ni)
  let vo = 0
  let io = 0
  geo.forEach((m, i) => {
    const l = m.low
    if (!l) return
    const p = plans[i]
    for (const g of [l.trunk, l.leaves]) {
      const a = g.getAttribute('position')
      for (let k = 0; k < a.count; k++) {
        pos[(vo + k) * 3] = a.getX(k) + p.x
        pos[(vo + k) * 3 + 1] = a.getY(k) + p.groundY
        pos[(vo + k) * 3 + 2] = a.getZ(k) + p.z
      }
      const gi = g.getIndex()
      if (gi) for (let k = 0; k < gi.count; k++) idx[io++] = gi.getX(k) + vo
      vo += a.count
    }
  })
  const out = new BufferGeometry()
  out.setAttribute('position', new BufferAttribute(pos, 3))
  out.setIndex(new BufferAttribute(idx, 1))
  out.computeBoundingSphere()
  return out
}

function* baseBuild(store: PalmStore, field: IslandField, camera: Camera): Generator<void, void, void> {
  const t0 = performance.now()
  let spent = 0
  let lap = t0
  const run = function* (it: Generator<void, void, void>): Generator<void, void, void> {
    for (;;) {
      const r = it.next()
      spent += performance.now() - lap
      if (r.done) return
      yield
      lap = performance.now()
    }
  }
  const { plans, tier } = store
  const levels: PalmLevel[] = tier === 'low' ? ['low', 'vlow'] : ['low']
  for (let i = 0; i < plans.length; i++) {
    for (const lv of levels) {
      const out: LevelOutput = { trunk: null, leaves: null, triangles: 0 }
      yield* run(buildPalmLevel(plans[i], lv, out))
      if (out.trunk && out.leaves) store.geo[i][lv] = { trunk: out.trunk, leaves: out.leaves, triangles: out.triangles }
    }
  }
  const ex: ExtrasOutput = { trunk: null, leaves: null, fallen: null, triangles: 0, counts: { juveniles: 0, sprouts: 0, fallen: 0, scarpRoots: 0 } }
  yield* run(
    buildExtras(
      {
        plans,
        juveniles: JUVENILES,
        sprouts: sproutPoints(),
        ground: (x, z) => field.meshHeightAt(x, z),
        shore: (x, z) => field.shoreParam(x, z),
        scarpPoints: field.scarpPoints(1.2),
        tier,
      },
      ex,
    ),
  )
  store.extras = ex
  if (tier === 'low') {
    store.shadowProxy = plans.map((_, i) => {
      const l = store.geo[i].low
      return l ? mergeShadowProxy(l.trunk, l.leaves) : new BufferGeometry()
    })
  }
  lap = performance.now()
  store.farProxy = farProxyGeometry(plans, store.geo)
  spent += performance.now() - lap
  yield
  // そのときのカメラの位置で必要な段を先に作る（プレビューの準備は jobs が空になるまで待つ）
  const cam = new Vector3()
  camera.updateMatrixWorld()
  camera.getWorldPosition(cam)
  const dist = new Float32Array(plans.length)
  for (let i = 0; i < plans.length; i++) dist[i] = palmDistance(plans[i], cam.x, cam.y, cam.z)
  const cur: PalmLevel[] = plans.map(() => (tier === 'low' ? 'vlow' : 'low'))
  const want: PalmLevel[] = cur.slice()
  new LodChooser(plans).choose(dist, cur, tier, false, want)
  for (let i = 0; i < plans.length; i++) {
    const lv = want[i]
    if (store.has(i, lv)) continue
    const out: LevelOutput = { trunk: null, leaves: null, triangles: 0 }
    lap = performance.now()
    yield* run(buildPalmLevel(plans[i], lv, out))
    if (out.trunk && out.leaves) store.geo[i][lv] = { trunk: out.trunk, leaves: out.leaves, triangles: out.triangles }
  }
  store.initial = want
  store.buildMs += spent
}

const cache = new Map<QualityTier, Promise<PalmStore>>()

/** ティアのヤシの置き場（最初の呼び出しで作り始める。同じティアなら同じ Promise） */
export function loadPalmStore(tier: QualityTier, field: IslandField, camera: Camera): Promise<PalmStore> {
  const hit = cache.get(tier)
  if (hit) return hit
  const store = new PalmStore(tier)
  const p = enqueue('palms/base', baseBuild(store, field, camera)).then(() => store)
  p.catch(() => cache.delete(tier))
  cache.set(tier, p)
  return p
}
