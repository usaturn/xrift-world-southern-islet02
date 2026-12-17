/**
 * useSafeFrame（Spec §4.2）。毎フレームの処理はこれだけを使う（`useFrame(` はこのファイルの中だけ）。
 *
 * R3F のループは購読者の呼び出しに try/catch が無く、例外が出ると後に続く購読者（基盤のものを含む）と
 * gl.render が毎フレーム飛び、画面全体が止まる。ここで例外を受け、console.error を 1 回だけ出し、
 * debugHooks.failed に slot を入れ、以後 cb を呼ばない。囲んでいる Slot にも知らせ、Slot が子を unmount する。
 */
import { useFrame, type RootState } from '@react-three/fiber'
import { createContext, useContext, useRef } from 'react'
import { debugHooks } from './debug'

/** 囲んでいる Slot へ失敗を知らせる口（src/world/slot.tsx が値を置く） */
export const SlotFailureContext = createContext<((slot: string, error: unknown) => void) | null>(null)

/**
 * 0 以下の数値リテラルだけを受け付ける型。priority > 0 は基盤の自動の描画を止めるので渡せない。
 * 変数（number 型）も渡せない（リテラルで書く）。
 */
export type NonPositivePriority<P extends number> = `${P}` extends `-${string}` | '0' ? P : never

export function useSafeFrame<P extends number = 0>(
  slot: string,
  cb: (state: RootState, dt: number) => void,
  priority?: NonPositivePriority<P>,
): void {
  const dead = useRef(false)
  const report = useContext(SlotFailureContext)
  const cbRef = useRef(cb)
  cbRef.current = cb
  const reportRef = useRef(report)
  reportRef.current = report
  useFrame(
    (state, dt) => {
      if (dead.current) return
      try {
        cbRef.current(state, dt)
      } catch (error) {
        dead.current = true
        debugHooks.failed.add(slot)
        console.error(`[useSafeFrame] '${slot}' threw; its per-frame callback is stopped.`, error)
        reportRef.current?.(slot, error)
      }
    },
    Math.min(0, (priority as number | undefined) ?? 0),
  )
}
