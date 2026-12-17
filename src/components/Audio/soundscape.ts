/**
 * 島の音の組み立てと予定（Spec §5.I）。React に依存しない。WorldAudio がマウントで作り、アンマウントで dispose する。
 *
 * 層（すべて useWorldAudio の getDestination へ）:
 * - 汀線の層（聞き手に最も近い汀線の点の音。左右・距離の減衰・こもりを掛ける）
 *   - 砕ける音: surf_break_01〜04 を波の開始に 1 回（前回と違うファイル、再生速度 0.88〜1.10）
 *   - 寄せる水の音: ピンクノイズ → ローパス 2.5 kHz → バンドパス（Q 0.7）。開始で開いて大きく、最大へ向けて弱まる
 *   - 引き波の泡の音: ホワイトノイズ → ハイパス 2.5 kHz → ローパス 7 kHz、35 Hz 以下のノイズで振幅変調。最大から減衰
 * - 遠い礁の音: ピンクノイズ → ローパス 350 Hz → 0.12、0.07 Hz の揺れと波の組の大小
 * - 風: ピンクノイズ → バンドパス（Q 0.8、400 + 500·gust Hz）→ 0.05 + 0.15·gust
 * - ヤシの葉擦れ: ホワイトノイズ → ハイパス 3 kHz → バンドパス 3.5 kHz（Q 2）→ 0.15·gust²（樹冠まで 15 m 以内）
 *
 * 鳥の声は CC0 の素材が無いので入れない（Spec §5.I の「見つからなければ入れない」）。
 *
 * 予定: 次の波の開始が LEAD 秒以内に来たら、ctx.currentTime + (tEvent − abs) で予約する。
 * ctx.state === 'running' のときだけ予約し、statechange で組み直す（止まっている間は currentTime が進まない）。
 */
import type { Vector2, Vector3 } from 'three'
import { SWASH } from '../../world/constants'
import type { CoastSample, IslandField } from '../../world/islandField'
import { boreTimes, SW_TABLE } from '../../world/swash'
import { gust } from '../../world/wind'
import { getNoiseBuffers } from './noise'

/** 次の波を予約し始める先行時間（s） */
const LEAD = 3
/** 同じ波を 2 回予約しないための最小の間隔（s）。波の周期は 5 s 以上 */
const MIN_WAVE_GAP = 3
/** 連続値（左右・距離・風）の追従の時定数（s） */
const SMOOTH = 0.12
/** 葉擦れが聞こえる樹冠までの距離（m） */
const PALM_RANGE = 15

const N = SW_TABLE.S.length
const CYC = SWASH.CYCLE
const PU = SWASH.PU

function mod(a: number, m: number): number {
  const r = a % m
  return r < 0 ? r + m : r
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

export interface SoundscapeOptions {
  ctx: AudioContext
  dest: AudioNode
  breaks: readonly AudioBuffer[]
  crowns: ReadonlyArray<{ x: number; z: number }>
  debug: boolean
}

interface Pending {
  k: number
  ctxAt: number
  tStart: number
}

export class Soundscape {
  private readonly ctx: AudioContext
  private readonly breaks: readonly AudioBuffer[]
  private readonly crowns: ReadonlyArray<{ x: number; z: number }>
  private readonly debug: boolean
  private readonly nodes: AudioNode[] = []
  private readonly loops: AudioScheduledSourceNode[] = []
  private readonly shots = new Map<AudioBufferSourceNode, GainNode>()

  private readonly shoreIn: GainNode
  private readonly shoreLP: BiquadFilterNode
  private readonly shorePan: StereoPannerNode
  private readonly shoreGain: GainNode
  private readonly washBP: BiquadFilterNode
  private readonly washGain: GainNode
  private readonly foamGain: GainNode
  private readonly reefGain: GainNode
  private readonly windBP: BiquadFilterNode
  private readonly windGain: GainNode
  private readonly palmGain: GainNode

  private lastStart = -Infinity
  private lastBreak = -1
  private reefK = -1
  private pending: Pending | null = null
  private disposed = false
  private stale = false
  private readonly sample: CoastSample = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }

  constructor(o: SoundscapeOptions) {
    this.ctx = o.ctx
    this.breaks = o.breaks
    this.crowns = o.crowns
    this.debug = o.debug
    const ctx = o.ctx
    const { pink, white } = getNoiseBuffers(ctx)

    const master = this.gain(0.9)
    master.connect(o.dest)

    // 汀線の層の共通の出口: 入力 → こもり → 左右 → 距離の減衰 → master
    this.shoreIn = this.gain(1)
    this.shoreLP = this.filter('lowpass', 18000, 0.5)
    this.shorePan = ctx.createStereoPanner()
    this.nodes.push(this.shorePan)
    this.shoreGain = this.gain(0)
    this.shoreIn.connect(this.shoreLP).connect(this.shorePan).connect(this.shoreGain).connect(master)

    // 寄せる水の音
    const washLP = this.filter('lowpass', 2500, 0.7)
    this.washBP = this.filter('bandpass', 600, 0.7)
    this.washGain = this.gain(0)
    this.loop(pink, 0.3).connect(washLP).connect(this.washBP).connect(this.washGain).connect(this.shoreIn)

    // 引き波の泡の音（35 Hz 以下のノイズで振幅変調）
    const foamHP = this.filter('highpass', 2500, 0.7)
    const foamLP = this.filter('lowpass', 7000, 0.7)
    const foamAM = this.gain(0.6)
    this.foamGain = this.gain(0)
    this.loop(white, 0.7).connect(foamHP).connect(foamLP).connect(foamAM).connect(this.foamGain).connect(this.shoreIn)
    const amLP = this.filter('lowpass', 35, 0.7)
    const amDepth = this.gain(14)
    this.loop(white, 2.1).connect(amLP).connect(amDepth).connect(foamAM.gain)

    // 遠い礁の音（0.07 Hz の揺れ）
    const reefLP = this.filter('lowpass', 350, 0.5)
    this.reefGain = this.gain(0.12)
    this.loop(pink, 2.9).connect(reefLP).connect(this.reefGain).connect(master)
    const lfo = ctx.createOscillator()
    lfo.frequency.value = 0.07
    const lfoDepth = this.gain(0.035)
    lfo.connect(lfoDepth).connect(this.reefGain.gain)
    lfo.start()
    this.loops.push(lfo)
    this.nodes.push(lfo)

    // 風
    this.windBP = this.filter('bandpass', 700, 0.8)
    this.windGain = this.gain(0.1)
    this.loop(pink, 4.4).connect(this.windBP).connect(this.windGain).connect(master)

    // ヤシの葉擦れ
    const palmHP = this.filter('highpass', 3000, 0.7)
    const palmBP = this.filter('bandpass', 3500, 2)
    this.palmGain = this.gain(0)
    this.loop(white, 3.3).connect(palmHP).connect(palmBP).connect(this.palmGain).connect(master)
  }

  private gain(v: number): GainNode {
    const g = this.ctx.createGain()
    g.gain.value = v
    this.nodes.push(g)
    return g
  }

  private filter(type: BiquadFilterType, f: number, q: number): BiquadFilterNode {
    const b = this.ctx.createBiquadFilter()
    b.type = type
    b.frequency.value = f
    b.Q.value = q
    this.nodes.push(b)
    return b
  }

  private loop(buf: AudioBuffer, offset: number): AudioBufferSourceNode {
    const s = this.ctx.createBufferSource()
    s.buffer = buf
    s.loop = true
    s.start(0, offset % buf.duration)
    this.loops.push(s)
    this.nodes.push(s)
    return s
  }

  /**
   * statechange: 止まったら印を付け、再開したら予約を組み直す（止まっている間は currentTime が進まず、予約がずれる）。
   * 最初の suspended → running では何もしない（running のときだけ予約するので、ずれた予約は無い）。
   */
  onStateChange(): void {
    if (this.disposed) return
    if (this.ctx.state !== 'running') {
      this.stale = true
      return
    }
    if (!this.stale) return
    this.stale = false
    const now = this.ctx.currentTime
    for (const p of [this.washGain.gain, this.foamGain.gain]) {
      p.cancelScheduledValues(now)
      p.setTargetAtTime(0, now, 0.3)
    }
    this.washBP.frequency.cancelScheduledValues(now)
    this.stopShots()
    this.lastStart = -Infinity
    this.pending = null
  }

  private stopShots(): void {
    for (const [s, g] of this.shots) {
      s.onended = null
      try {
        s.stop()
      } catch {
        // 既に止まっている
      }
      s.disconnect()
      g.disconnect()
    }
    this.shots.clear()
  }

  /** 聞き手の位置・水平の前方と世界時刻で、連続値と次の波の予約を更新する */
  update(field: IslandField, pos: Vector3, fwd: Vector3, abs: number, tmp: Vector2): void {
    if (this.disposed) return
    const ctx = this.ctx
    const now = ctx.currentTime

    // 聞き手に最も近い汀線の点
    const P = field.nearestShore(pos.x, pos.z, tmp)
    const px = P.x
    const pz = P.y
    const cs = field.coastAt(px, pz, this.sample)
    const E = Math.min(1, Math.max(0.15, cs.E))
    const dx = px - pos.x
    const dz = pz - pos.z
    const dh = Math.hypot(dx, dz)
    const d = Math.hypot(dh, pos.y)
    // 聞き手の右 = (−fwd.z, fwd.x)
    const pan = dh > 0.01 ? (0.8 * (-fwd.z * dx + fwd.x * dz)) / dh : 0
    this.shorePan.pan.setTargetAtTime(pan, now, SMOOTH)
    this.shoreGain.gain.setTargetAtTime(Math.pow(4 / Math.max(d, 4), 0.8), now, SMOOTH)
    this.shoreLP.frequency.setTargetAtTime(Math.max(2500, 18000 * Math.exp(-d / 60)), now, SMOOTH)

    // 風と葉擦れ
    const g = gust(pos.x, pos.z, abs)
    this.windBP.frequency.setTargetAtTime(400 + 500 * g, now, SMOOTH * 3)
    this.windGain.gain.setTargetAtTime(0.05 + 0.15 * g, now, SMOOTH * 3)
    let dc2 = Infinity
    for (const c of this.crowns) {
      const ex = c.x - pos.x
      const ez = c.z - pos.z
      const q = ex * ex + ez * ez
      if (q < dc2) dc2 = q
    }
    const near = 1 - smoothstep(PALM_RANGE * 0.4, PALM_RANGE, Math.sqrt(dc2))
    this.palmGain.gain.setTargetAtTime(0.15 * g * g * near, now, SMOOTH * 3)

    // 波
    const bt = boreTimes(cs.Tas, abs)
    if (bt.k !== this.reefK) {
      this.reefK = bt.k
      this.reefGain.gain.setTargetAtTime(0.12 * (0.7 + 0.5 * SW_TABLE.amp[bt.k]), now, 2)
    }

    if (this.debug && this.pending && now >= this.pending.ctxAt) {
      // 鳴った時刻を世界時刻へ戻して、波の到達の計算値と比べる
      const playedAbs = abs - (now - this.pending.ctxAt)
      const diffMs = (playedAbs - this.pending.tStart) * 1000
      console.info(`[probe] audio played k=${this.pending.k} diff=${diffMs.toFixed(1)}ms`)
      this.pending = null
    }

    if (ctx.state !== 'running') return
    const kNext = (bt.k + 1) & (N - 1)
    const tNext = bt.tStart + mod(SW_TABLE.S[kNext] - SW_TABLE.S[bt.k], CYC)
    const lead = tNext - abs
    if (lead > 0 && lead <= LEAD && tNext > this.lastStart + MIN_WAVE_GAP) {
      this.lastStart = tNext
      this.scheduleWave(kNext, now + lead, E)
      if (this.debug) {
        this.pending = { k: kNext, ctxAt: now + lead, tStart: tNext }
        console.info(
          `[probe] audio schedule k=${kNext} tStart=${tNext.toFixed(3)} lead=${lead.toFixed(3)} E=${E.toFixed(2)} d=${d.toFixed(1)} shore=(${px.toFixed(1)},${pz.toFixed(1)})`,
        )
      }
    }
  }

  private scheduleWave(k: number, t0: number, E: number): void {
    const ctx = this.ctx
    const D = SW_TABLE.D[k]
    const amp = SW_TABLE.amp[k]
    const tPeak = t0 + PU * D
    const tEnd = t0 + D

    // 砕ける音（前回と違うファイル）
    if (this.breaks.length > 0) {
      let i = Math.floor(Math.random() * this.breaks.length)
      if (this.breaks.length > 1 && i === this.lastBreak) i = (i + 1) % this.breaks.length
      this.lastBreak = i
      const src = ctx.createBufferSource()
      src.buffer = this.breaks[i]
      src.playbackRate.value = 0.88 + 0.22 * Math.random()
      const g = ctx.createGain()
      g.gain.value = (0.5 + 0.4 * Math.random()) * E * amp
      src.connect(g).connect(this.shoreIn)
      src.onended = () => {
        this.shots.delete(src)
        src.disconnect()
        g.disconnect()
      }
      this.shots.set(src, g)
      src.start(t0)
    }

    // 寄せる水の音: 開始で開いて大きく、最大へ向けて弱まる
    const wg = this.washGain.gain
    wg.cancelScheduledValues(t0)
    wg.setTargetAtTime(0.9 * E, t0, 0.2)
    wg.setTargetAtTime(0.25 * E, t0 + 0.6, 0.5)
    wg.setTargetAtTime(0, tPeak, Math.max(0.3, 0.25 * (tEnd - tPeak)))
    const wf = this.washBP.frequency
    wf.cancelScheduledValues(t0)
    wf.setTargetAtTime(1800, t0, 0.2)
    wf.setTargetAtTime(900, t0 + 0.6, Math.max(0.3, (tPeak - t0 - 0.6) / 2))

    // 引き波の泡の音: 遡上の最大から、引き波の長さの 45 % の時定数で消える
    const fg = this.foamGain.gain
    fg.setTargetAtTime(0.45 * E, tPeak, 0.3)
    fg.setTargetAtTime(0, tPeak + 0.8, Math.max(0.3, 0.45 * (tEnd - tPeak)))
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopShots()
    for (const s of this.loops) {
      try {
        s.stop()
      } catch {
        // 既に止まっている
      }
    }
    for (const n of this.nodes) n.disconnect()
    this.loops.length = 0
    this.nodes.length = 0
  }
}
