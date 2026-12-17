/**
 * 音（Spec §5.I）。World の Slot "Audio" の中に置く。
 *
 * - 音は useWorldAudio の getContext()・getDestination() だけで鳴らす（AudioContext を作らない・close/suspend しない・
 *   context.listener に書かない）。
 * - 砕ける音の mp3 は useLoader(AudioLoader, `${baseUrl}audio/...`) で読む（XRift の規則。three の別の文脈でデコードするが、
 *   バッファはどの文脈でも使える）。
 * - ブラウザの自動再生の規則で、文脈は最初の click・touchstart で resume する。
 * - アンマウントで全ノードを stop・disconnect し、リスナーを外す。
 * - ?audioDebug=1 で、予約と鳴った時刻（波の到達の計算値との差）を console.info に出す。
 */
import { useLoader } from '@react-three/fiber'
import { useWorldAudio } from '@xrift/world-components'
import { useEffect, useMemo, useRef } from 'react'
import { AudioLoader, Vector2, Vector3 } from 'three'
import { useAssetUrl } from '../../world/assets'
import { worldTime } from '../../world/clock'
import { debugHooks } from '../../world/debug'
import { useIslandField } from '../../world/islandField'
import { palmCrowns } from '../../world/layout/palms'
import { useSafeFrame } from '../../world/safeFrame'
import { getViewer } from '../../world/viewer'
import { Soundscape } from './soundscape'

const BREAK_FILES = ['audio/surf_break_01.mp3', 'audio/surf_break_02.mp3', 'audio/surf_break_03.mp3', 'audio/surf_break_04.mp3']

/** 連続値と予約を更新する間隔（s、壁時計） */
const UPDATE_INTERVAL = 0.05

export function WorldAudio() {
  const assetUrl = useAssetUrl()
  const urls = useMemo(() => BREAK_FILES.map((f) => assetUrl(f)), [assetUrl])
  const breaks = useLoader(AudioLoader, urls)
  const field = useIslandField()
  const { getContext, getDestination } = useWorldAudio()
  const crowns = useMemo(() => palmCrowns().map((c) => ({ x: c.x, z: c.z })), [])
  const scape = useRef<Soundscape | null>(null)

  useEffect(() => {
    const ctx = getContext()
    const s = new Soundscape({ ctx, dest: getDestination(), breaks, crowns, debug: debugHooks.audioDebug })
    scape.current = s
    const resume = () => {
      if (ctx.state !== 'running') ctx.resume().catch(() => undefined)
    }
    const onState = () => s.onStateChange()
    document.addEventListener('click', resume)
    document.addEventListener('touchstart', resume, { passive: true })
    ctx.addEventListener('statechange', onState)
    if (debugHooks.audioDebug) console.info(`[probe] audio mounted state=${ctx.state}`)
    return () => {
      document.removeEventListener('click', resume)
      document.removeEventListener('touchstart', resume)
      ctx.removeEventListener('statechange', onState)
      s.dispose()
      if (scape.current === s) scape.current = null
      if (debugHooks.audioDebug) console.info('[probe] audio unmounted')
    }
  }, [getContext, getDestination, breaks, crowns])

  const pos = useMemo(() => new Vector3(), [])
  const fwd = useMemo(() => new Vector3(), [])
  const tmp = useMemo(() => new Vector2(), [])
  const acc = useRef(UPDATE_INTERVAL)
  useSafeFrame('audio', (state, dt) => {
    acc.current += dt
    if (acc.current < UPDATE_INTERVAL) return
    acc.current = 0
    const s = scape.current
    if (!s) return
    getViewer(state, pos, fwd)
    s.update(field, pos, fwd, worldTime.abs, tmp)
  })

  return null
}

export default WorldAudio
