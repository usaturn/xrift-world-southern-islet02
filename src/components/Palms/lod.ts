/**
 * ヤシの段の選び方（Spec §5.E の品質ティアの表）。ヤシごとの <Detailed> ではなく、カメラに近い順位で全ヤシの段を決める。
 *
 * - high ティア: 順位 ≤ 4 かつ 18 m 未満 → high、順位 ≤ 12 かつ 45 m 未満 → medium、それ以外 → low。背景は high にしない。
 * - low ティア: 順位 ≤ 2 → medium、順位 ≤ 8 → low、それ以外 → vlow（BatchedMesh）。
 * - VR 中: medium は 1 本まで、high は使わない。
 * - ヒステリシス 1.5 m: 今の段が細かい側にあるヤシは、その段の判定の距離を 1.5 m 短く数える（順位にも効く）。
 * - 距離は、カメラから幹の根元と樹冠の付け根を結ぶ線分までの距離。
 */
import type { PalmPlan } from '../../world/layout/palms'
import type { QualityTier } from '../../world/quality'
import type { PalmLevel } from './generator'

export const HYSTERESIS = 1.5
export const LEVEL_RANK: Record<PalmLevel, number> = { high: 0, medium: 1, low: 2, vlow: 3 }

/** カメラ (x, y, z) から根元 → 樹冠の付け根の線分までの距離 */
export function palmDistance(p: PalmPlan, x: number, y: number, z: number): number {
  const ax = p.x
  const ay = p.groundY
  const az = p.z
  const bx = p.top[0]
  const by = p.top[1]
  const bz = p.top[2]
  const dx = bx - ax
  const dy = by - ay
  const dz = bz - az
  const l2 = dx * dx + dy * dy + dz * dz
  let t = l2 > 0 ? ((x - ax) * dx + (y - ay) * dy + (z - az) * dz) / l2 : 0
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(x - (ax + dx * t), y - (ay + dy * t), z - (az + dz * t))
}

function rankOf(eff: Float32Array, order: number[], out: Int32Array): void {
  for (let i = 0; i < order.length; i++) order[i] = i
  order.sort((a, b) => eff[a] - eff[b])
  for (let k = 0; k < order.length; k++) out[order[k]] = k
}

export class LodChooser {
  private readonly dH: Float32Array
  private readonly dM: Float32Array
  private readonly dL: Float32Array
  private readonly rH: Int32Array
  private readonly rM: Int32Array
  private readonly rL: Int32Array
  private readonly order: number[]

  constructor(private readonly plans: readonly PalmPlan[]) {
    const n = plans.length
    this.dH = new Float32Array(n)
    this.dM = new Float32Array(n)
    this.dL = new Float32Array(n)
    this.rH = new Int32Array(n)
    this.rM = new Int32Array(n)
    this.rL = new Int32Array(n)
    this.order = new Array<number>(n).fill(0)
  }

  /**
   * dist の距離と今の段 cur から、各ヤシの段を out に書く。margin（m）と rankExtra は先読み用（距離を短く、順位を緩く）
   */
  choose(
    dist: Float32Array,
    cur: readonly PalmLevel[],
    tier: QualityTier,
    xr: boolean,
    out: PalmLevel[],
    margin = 0,
    rankExtra = 0,
  ): void {
    const n = this.plans.length
    for (let i = 0; i < n; i++) {
      const c = LEVEL_RANK[cur[i]]
      this.dH[i] = dist[i] - margin - (c <= 0 ? HYSTERESIS : 0)
      this.dM[i] = dist[i] - margin - (c <= 1 ? HYSTERESIS : 0)
      this.dL[i] = dist[i] - margin - (c <= 2 ? HYSTERESIS : 0)
    }
    rankOf(this.dH, this.order, this.rH)
    rankOf(this.dM, this.order, this.rM)
    rankOf(this.dL, this.order, this.rL)
    for (let i = 0; i < n; i++) {
      if (tier === 'high') {
        if (!xr && !this.plans[i].background && this.rH[i] < 4 + rankExtra && this.dH[i] < 18) out[i] = 'high'
        else if (this.rM[i] < (xr ? 1 : 12) + rankExtra && this.dM[i] < 45) out[i] = 'medium'
        else out[i] = 'low'
      } else {
        if (this.rM[i] < (xr ? 1 : 2) + rankExtra) out[i] = 'medium'
        else if (this.rL[i] < 8 + rankExtra) out[i] = 'low'
        else out[i] = 'vlow'
      }
    }
  }
}
