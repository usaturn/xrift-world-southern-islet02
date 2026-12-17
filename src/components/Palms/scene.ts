/**
 * ヤシの描く物の組み立てと、毎フレームの段の切り替え（Spec §5.E）。
 *
 * - ヤシごとに根元の点へ平行移動した Group（回転しない）。段ごとに幹と葉の 2 つのメッシュ。全段で同じ材質。
 * - 最も粗い段（high ティアは low、low ティアは vlow）は、ヤシごとに 1 つのインスタンスを持つ BatchedMesh 2 つ
 *   （幹・葉）にまとめる（遠くの 30 本余りを 2 回の描画で描く）。
 * - high ティア: 見えている段が影を落とす（風の入った customDepthMaterial。まとめた段も同じ）。
 * - low ティア: 見えているヤシは影を落とさない。low の段をまとめた影だけの BatchedMesh（本描画では頂点で画面の外へ
 *   出す）が影を落とす。影の箱に届くヤシだけを見せる。
 * - 遠くの影の代理（レイヤー 20）、幼木・芽・落ちた葉・浸食崖の根。
 * - 接地の検査（?probe=grounding）のため、low の段の幹のメッシュと地面に置く物に userData.grounding を付ける
 *   （葉のメッシュは地面から離れているので付けない）。high ティアでは low の段をまとめて描くので、検査用に同じ形の
 *   幹のメッシュを見せずに置く（BatchedMesh の頂点は物体の空間にあり、検査が位置を読めない）。
 */
import type { RootState } from '@react-three/fiber'
import { BatchedMesh, Group, Matrix4, Mesh, Vector2, Vector3, type BufferGeometry, type Material } from 'three'
import { LAYER_FAR_SHADOW } from '../../world/constants'
import type { GroundingTag } from '../../world/debug'
import type { QualityTier } from '../../world/quality'
import { GLOBAL_UNIFORMS } from '../../world/uniforms'
import { getViewer } from '../../world/viewer'
import type { PalmLevel } from './generator'
import { LEVEL_RANK, LodChooser, palmDistance } from './lod'
import type { PalmMaterials } from './materials'
import type { PalmStore } from './store'

interface LevelMeshes {
  trunk: Mesh
  leaves: Mesh
}

interface PalmEntry {
  group: Group
  meshes: Partial<Record<PalmLevel, LevelMeshes>>
  shown: PalmLevel
  lastWanted: Partial<Record<PalmLevel, number>>
}

/** 作り置く段の上限（それを超えたら、使っていない古い段から捨てる） */
const CAPS: Record<QualityTier, Partial<Record<PalmLevel, number>>> = {
  high: { high: 6, medium: 16 },
  low: { medium: 4 },
}

export interface PalmsStats {
  shown: Record<PalmLevel, number>
  built: Record<PalmLevel, number>
  triangles: number
  inflight: number
  buildMs: number
  builds: number
  proxies: number
}

export class PalmScene {
  readonly root = new Group()
  private readonly palms: PalmEntry[]
  private readonly chooser: LodChooser
  private readonly dist: Float32Array
  private readonly cur: PalmLevel[]
  private readonly want: PalmLevel[]
  private readonly pre: PalmLevel[]
  private readonly order: number[]
  /** まとめて描く段（high ティアは low、low ティアは vlow） */
  private readonly batchLevel: PalmLevel
  private batchTrunk: BatchedMesh | null = null
  private batchLeaves: BatchedMesh | null = null
  private readonly batchIds: Array<[number, number]> = []
  private proxy: BatchedMesh | null = null
  private readonly proxyIds: number[] = []
  private readonly owned: Array<{ dispose(): void }> = []
  private frame = 0
  private readonly tmp = { pos: new Vector3(), fwd: new Vector3(), size: new Vector2() }
  readonly stats: PalmsStats

  constructor(
    private readonly store: PalmStore,
    private readonly mats: PalmMaterials,
    private readonly tier: QualityTier,
  ) {
    this.root.name = 'palms'
    this.batchLevel = tier === 'low' ? 'vlow' : 'low'
    const plans = store.plans
    const n = plans.length
    this.chooser = new LodChooser(plans)
    this.dist = new Float32Array(n)
    this.cur = store.initial.length === n ? store.initial.slice() : plans.map(() => (tier === 'low' ? 'vlow' : 'low'))
    this.want = this.cur.slice()
    this.pre = this.cur.slice()
    this.order = plans.map((_, i) => i)
    this.palms = plans.map((p) => {
      const group = new Group()
      group.name = `palm:${p.id}`
      group.position.set(p.x, p.groundY, p.z)
      this.root.add(group)
      return { group, meshes: {}, shown: 'low', lastWanted: {} }
    })
    // low の段は全ヤシに作っておく（接地の検査も low の幹で行う）
    if (tier === 'low') for (let i = 0; i < n; i++) this.ensureMeshes(i, 'low')
    else this.addGroundingTrunks()
    this.buildBatches()
    this.buildExtras()
    // 最初の段（読み込みのときのカメラで選んだもの）を見せる
    for (let i = 0; i < n; i++) {
      const lv = this.cur[i]
      this.show(i, this.isReady(i, lv) ? lv : this.batchLevel)
    }
    this.stats = {
      shown: { high: 0, medium: 0, low: 0, vlow: 0 },
      built: { high: 0, medium: 0, low: 0, vlow: 0 },
      triangles: 0,
      inflight: 0,
      buildMs: 0,
      builds: 0,
      proxies: 0,
    }
  }

  // ---------------------------------------------------------------- 組み立て

  private ensureMeshes(i: number, level: PalmLevel): LevelMeshes | null {
    const e = this.palms[i]
    const hit = e.meshes[level]
    if (hit) return hit
    if (level === this.batchLevel) return null
    const g = this.store.geo[i][level]
    if (!g) return null
    const casts = this.tier === 'high'
    const trunk = new Mesh(g.trunk, this.mats.trunk)
    trunk.name = `palmTrunk:${this.store.plans[i].id}:${level}`
    trunk.castShadow = casts
    trunk.receiveShadow = true
    trunk.customDepthMaterial = this.mats.trunkDepth
    trunk.visible = false
    if (level === 'low') trunk.userData.grounding = { label: `palm ${this.store.plans[i].id}` } satisfies GroundingTag
    const leaves = new Mesh(g.leaves, this.mats.leaves)
    leaves.name = `palmLeaves:${this.store.plans[i].id}:${level}`
    leaves.castShadow = casts
    leaves.receiveShadow = true
    leaves.customDepthMaterial = this.mats.leafDepth
    leaves.visible = false
    e.group.add(trunk, leaves)
    const m = { trunk, leaves }
    e.meshes[level] = m
    return m
  }

  /** high ティア: 接地の検査に使う low の段の幹（見せない。描くのはまとめた BatchedMesh） */
  private addGroundingTrunks(): void {
    for (let i = 0; i < this.store.plans.length; i++) {
      const g = this.store.geo[i].low
      if (!g) continue
      const m = new Mesh(g.trunk, this.mats.trunk)
      m.name = `palmGrounding:${this.store.plans[i].id}`
      m.visible = false
      m.userData.grounding = { label: `palm ${this.store.plans[i].id}` } satisfies GroundingTag
      this.palms[i].group.add(m)
    }
  }

  private buildBatches(): void {
    const plans = this.store.plans
    const n = plans.length
    const lv = this.batchLevel
    const high = this.tier === 'high'
    const mk = (pick: (i: number) => BufferGeometry | undefined, mat: Material, name: string) => {
      let nv = 0
      let ni = 0
      for (let i = 0; i < n; i++) {
        const g = pick(i)
        if (!g) continue
        nv += g.getAttribute('position').count
        ni += g.getIndex()?.count ?? 0
      }
      const b = new BatchedMesh(n, Math.max(1, nv), Math.max(1, ni), mat)
      b.name = name
      return b
    }
    const m4 = new Matrix4()
    const batchTrunk = mk((i) => this.store.geo[i][lv]?.trunk, this.mats.trunk, `palmsBatchTrunk:${lv}`)
    const batchLeaves = mk((i) => this.store.geo[i][lv]?.leaves, this.mats.leaves, `palmsBatchLeaves:${lv}`)
    this.batchTrunk = batchTrunk
    this.batchLeaves = batchLeaves
    this.proxy = high ? null : mk((i) => this.store.shadowProxy[i], this.mats.proxy, 'palmsShadowProxy')
    for (let i = 0; i < n; i++) {
      const p = plans[i]
      m4.makeTranslation(p.x, p.groundY, p.z)
      const v = this.store.geo[i][lv]
      if (v) {
        const t = batchTrunk.addInstance(batchTrunk.addGeometry(v.trunk))
        const l = batchLeaves.addInstance(batchLeaves.addGeometry(v.leaves))
        batchTrunk.setMatrixAt(t, m4)
        batchLeaves.setMatrixAt(l, m4)
        batchTrunk.setVisibleAt(t, false)
        batchLeaves.setVisibleAt(l, false)
        this.batchIds.push([t, l])
      } else this.batchIds.push([-1, -1])
      const sp = this.store.shadowProxy[i]
      if (this.proxy && sp && sp.getAttribute('position')) {
        const id = this.proxy.addInstance(this.proxy.addGeometry(sp))
        this.proxy.setMatrixAt(id, m4)
        this.proxy.setVisibleAt(id, false)
        this.proxyIds.push(id)
      } else this.proxyIds.push(-1)
    }
    batchTrunk.customDepthMaterial = this.mats.trunkDepth
    batchLeaves.customDepthMaterial = this.mats.leafDepth
    for (const b of [batchTrunk, batchLeaves]) {
      b.castShadow = high
      b.receiveShadow = true
      // インスタンスごとの視錐台の判定（境界球は風の揺れの分より十分に大きい樹冠全体を囲む）
      b.perObjectFrustumCulled = true
      b.computeBoundingSphere()
      if (b.boundingSphere) b.boundingSphere.radius += 2
      this.root.add(b)
      this.owned.push(b)
    }
    if (!this.proxy) return
    this.proxy.castShadow = true
    this.proxy.receiveShadow = false
    this.proxy.customDepthMaterial = this.mats.leafDepth
    this.proxy.computeBoundingSphere()
    if (this.proxy.boundingSphere) this.proxy.boundingSphere.radius += 2
    this.root.add(this.proxy)
    this.owned.push(this.proxy)
  }

  private buildExtras(): void {
    const ex = this.store.extras
    const high = this.tier === 'high'
    if (ex?.trunk) {
      const m = new Mesh(ex.trunk, this.mats.trunk)
      m.name = 'palmsExtrasTrunk'
      m.castShadow = high
      m.receiveShadow = true
      m.customDepthMaterial = this.mats.trunkDepth
      m.userData.grounding = { label: 'palms juveniles+sprouts+scarp roots' } satisfies GroundingTag
      this.root.add(m)
    }
    if (ex?.leaves) {
      const m = new Mesh(ex.leaves, this.mats.leaves)
      m.name = 'palmsExtrasLeaves'
      m.castShadow = high
      m.receiveShadow = true
      m.customDepthMaterial = this.mats.leafDepth
      this.root.add(m)
    }
    if (ex?.fallen) {
      const m = new Mesh(ex.fallen, this.mats.fallen)
      m.name = 'palmsFallenFronds'
      m.castShadow = false
      m.receiveShadow = true
      m.userData.grounding = { label: 'palms fallen fronds' } satisfies GroundingTag
      this.root.add(m)
    }
    if (this.store.farProxy) {
      const m = new Mesh(this.store.farProxy, this.mats.far)
      m.name = 'palmsFarShadowProxy'
      m.layers.set(LAYER_FAR_SHADOW)
      this.root.add(m)
    }
  }

  // ---------------------------------------------------------------- 段の切り替え

  private isReady(i: number, level: PalmLevel): boolean {
    if (level === this.batchLevel) return this.batchIds[i] !== undefined && this.batchIds[i][0] >= 0
    if (level === 'vlow') return false
    return this.store.has(i, level)
  }

  private show(i: number, level: PalmLevel): void {
    const e = this.palms[i]
    if (level !== this.batchLevel) this.ensureMeshes(i, level)
    for (const [lv, m] of Object.entries(e.meshes) as Array<[PalmLevel, LevelMeshes]>) {
      const on = lv === level
      m.trunk.visible = on
      m.leaves.visible = on
    }
    if (this.batchTrunk && this.batchLeaves) {
      const [t, l] = this.batchIds[i]
      if (t >= 0) {
        this.batchTrunk.setVisibleAt(t, level === this.batchLevel)
        this.batchLeaves.setVisibleAt(l, level === this.batchLevel)
      }
    }
    e.shown = level
    this.cur[i] = level
  }

  private drop(i: number, level: PalmLevel): void {
    const e = this.palms[i]
    const m = e.meshes[level]
    if (m) {
      e.group.remove(m.trunk, m.leaves)
      delete e.meshes[level]
    }
    this.store.evict(i, level)
    delete e.lastWanted[level]
  }

  update(state: RootState, xr: boolean): void {
    this.frame++
    const { pos, fwd, size } = this.tmp
    getViewer(state, pos, fwd)
    // 画面の 1 px の大きさ（距離 1 m あたり）
    const gl = state.gl
    const h = gl.xr.isPresenting ? 1800 : gl.getDrawingBufferSize(size).y
    const p5 = state.camera.projectionMatrix.elements[5] || 1
    this.mats.uniforms.uPalmPix.value = 2 / (p5 * Math.max(1, h))

    const plans = this.store.plans
    const n = plans.length
    for (let i = 0; i < n; i++) this.dist[i] = palmDistance(plans[i], pos.x, pos.y, pos.z)
    this.chooser.choose(this.dist, this.cur, this.tier, xr, this.want)
    this.chooser.choose(this.dist, this.cur, this.tier, xr, this.pre, 6, 2)
    const order = this.order
    order.sort((a, b) => this.dist[a] - this.dist[b])
    // 近い順に: 欲しい段があれば見せ、無ければ頼んで、今の段（無ければ粗い段）を見せ続ける
    for (const i of order) {
      const want = this.want[i]
      const e = this.palms[i]
      e.lastWanted[want] = this.frame
      if (LEVEL_RANK[this.pre[i]] < LEVEL_RANK[want]) e.lastWanted[this.pre[i]] = this.frame
      let next: PalmLevel = want
      if (!this.isReady(i, want)) {
        this.store.request(i, want)
        next = this.isReady(i, e.shown) ? e.shown : this.isReady(i, this.batchLevel) ? this.batchLevel : 'low'
      }
      if (next !== e.shown) this.show(i, next)
    }
    // 先読み（欲しい段より細かい段を、近い順に）
    for (const i of order) {
      const p = this.pre[i]
      if (LEVEL_RANK[p] < LEVEL_RANK[this.want[i]] && !this.isReady(i, p)) this.store.request(i, p)
    }
    // 作り置きの上限
    if (this.frame % 30 === 0) this.evict()
    // low ティア: 影の箱に届くヤシの影だけの代理を見せる
    if (this.proxy) this.updateProxies()
  }

  private evict(): void {
    const caps = CAPS[this.tier]
    for (const [lv, cap] of Object.entries(caps) as Array<[PalmLevel, number]>) {
      const built: number[] = []
      for (let i = 0; i < this.palms.length; i++) if (this.store.has(i, lv)) built.push(i)
      if (built.length <= cap) continue
      const cands = built
        .filter((i) => this.palms[i].shown !== lv && (this.palms[i].lastWanted[lv] ?? 0) < this.frame - 60)
        .sort((a, b) => (this.palms[a].lastWanted[lv] ?? 0) - (this.palms[b].lastWanted[lv] ?? 0))
      let over = built.length - cap
      for (const i of cands) {
        if (over <= 0) break
        this.drop(i, lv)
        over--
      }
    }
  }

  private updateProxies(): void {
    const proxy = this.proxy
    if (!proxy) return
    const box = GLOBAL_UNIFORMS.uShadowBox.value
    const sun = GLOBAL_UNIFORMS.uSunDir.value
    const sy = Math.max(0.2, sun.y)
    const half = box.z
    let count = 0
    for (let i = 0; i < this.store.plans.length; i++) {
      const id = this.proxyIds[i]
      if (id < 0) continue
      const p = this.store.plans[i]
      const hc = p.crown.y - p.groundY
      // 樹冠の影が地面に落ちる点
      const sx = p.crown.x - (sun.x / sy) * hc
      const sz = p.crown.z - (sun.z / sy) * hc
      const r = p.crown.r + 1
      const minX = Math.min(p.x, sx, p.crown.x) - r
      const maxX = Math.max(p.x, sx, p.crown.x) + r
      const minZ = Math.min(p.z, sz, p.crown.z) - r
      const maxZ = Math.max(p.z, sz, p.crown.z) + r
      const on = maxX > box.x - half && minX < box.x + half && maxZ > box.y - half && minZ < box.y + half
      proxy.setVisibleAt(id, on)
      if (on) count++
    }
    this.stats.proxies = count
  }

  /** stats（プレビューの stats が読む） */
  collectStats(): PalmsStats {
    const s = this.stats
    for (const k of ['high', 'medium', 'low', 'vlow'] as PalmLevel[]) {
      s.shown[k] = 0
      s.built[k] = 0
    }
    let tris = 0
    for (let i = 0; i < this.palms.length; i++) {
      const lv = this.palms[i].shown
      s.shown[lv]++
      for (const k of ['high', 'medium', 'low', 'vlow'] as PalmLevel[]) if (this.isReady(i, k)) s.built[k]++
      tris += this.store.geo[i][lv]?.triangles ?? 0
    }
    const ex = this.store.extras
    s.triangles = tris + (ex?.triangles ?? 0)
    s.inflight = this.store.inflight
    s.buildMs = Math.round(this.store.buildMs)
    s.builds = this.store.builds
    return s
  }

  dispose(): void {
    for (const o of this.owned) o.dispose()
    this.store.releaseGpu()
  }
}
