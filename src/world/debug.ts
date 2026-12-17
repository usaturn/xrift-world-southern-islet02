/**
 * プレビュー専用のフック（Spec §4.2）。値を書くのはプレビュー（src/dev/preview.tsx）と、
 * 例外を受け止めた useSafeFrame・patchMaterial・Slot だけ。本番では既定値のまま。
 */
export const debugHooks: {
  /** unmount する Slot の名前（?only=・?hide=） */
  hidden: Set<string>
  /** 例外で止めた useSafeFrame の slot・Slot の名前 */
  failed: Set<string>
  /** 差し込みに失敗した patchMaterial の label */
  shaderErrors: string[]
  /** カニとクロサギの脅威の点（x, z） */
  threat: [number, number] | null
  /** ?probe= の値 */
  probe: string | null
  audioDebug: boolean
  stats: boolean
  /** jobs の 1 回の区切りを 50 ms にする */
  fastJobs: boolean
  /** 時刻を止めている（?t=<数値>） */
  frozen: boolean
  /** VR 中の設定を強制する（?xr=sim） */
  xrSim: boolean
  /** 太陽の方位と仰角（度）の上書き（?sun=az,el） */
  sunOverride: [number, number] | null
} = {
  hidden: new Set(),
  failed: new Set(),
  shaderErrors: [],
  threat: null,
  probe: null,
  audioDebug: false,
  stats: false,
  fastJobs: false,
  frozen: false,
  xrSim: false,
  sunOverride: null,
}

/**
 * 接地の検査（?probe=grounding、N11）の目印。地面に置く物（またはその親）の `userData.grounding` に入れると、
 * プレビューがその下のメッシュ（InstancedMesh はインスタンスごと）の最も低い点を meshHeightAt と比べる。
 * size は「大きさ」（既定は境界の箱の対角線）、label は結果に出す名前。
 */
export type GroundingTag = true | { size?: number; label?: string }

/** console.error を同じ鍵で 1 回だけ出す */
const reported = new Set<string>()
export function reportOnce(key: string, ...args: unknown[]): void {
  if (reported.has(key)) return
  reported.add(key)
  console.error(...args)
}
