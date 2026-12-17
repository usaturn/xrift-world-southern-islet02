/**
 * patchMaterial・makeDepthMaterial（Spec §4.2・§4.3・§4.6）。材質への差し込みはこれだけを使う
 * （onBeforeCompile・customProgramCacheKey を直接代入しない。このファイルの中だけが例外）。
 *
 * - onBeforeCompile と customProgramCacheKey（= key|tier|features|stableHash(defines)|stableHash(inject)）を必ず両方設定する。
 *   three の program のキャッシュのキーは既定で onBeforeCompile.toString() なので、工場関数で作った本文の同じ
 *   closure 同士が衝突し、後からコンパイルした材質に別の shader が黙って使われる（Material.js の customProgramCacheKey）。
 * - 差し込みは three の `#include <…>` の境目にだけ行い、チャンクの本文を書き換えない。
 * - 前置き（prelude）は `#include <common>` の直後に入る: `#define`（constants.ts から生成）→ 共有の uniform の宣言 →
 *   feature の関数 → 呼び出し側の `#include <common>` への 'after' の差し込み。
 * - 目印（anchor）が無いとき: throw せず、console.error を 1 回出し、debugHooks.shaderErrors に label を足し、
 *   その差し込みだけを飛ばす。`#include <common>` が無いときは前置きに依る差し込みをすべて飛ばす。
 *
 * three r176 との照合（A1、unpkg と同じ npm の three@0.176.0 と worktree の r183 を比べた）:
 * - ShaderChunk のファイルは 109 個で同じ名前。meshphysical・depth・meshbasic の `#include` の並びは、
 *   r176 の meshphysical に `<packing>` があることだけが違う（目印には使わない）。
 * - 目印に使う `<common>`・`<begin_vertex>`・`<project_vertex>`・`<color_vertex>`・`<lights_physical_pars_fragment>`・
 *   `<lights_fragment_maps>`・`<roughnessmap_fragment>`・`<normal_fragment_maps>`・`<lights_physical_fragment>` は両版にある。
 * - 境目の後で使う名前 transformed・objectNormal・diffuseColor・roughnessFactor・material.diffuseColor・material.roughness・
 *   material.clearcoat・material.clearcoatRoughness・material.clearcoatF0・irradiance・iblIrradiance・radiance・
 *   reflectedLight・geometryRoughness・RE_Direct・RE_Direct_Physical・IncidentLight・PhysicalMaterial は両版にある。
 *   material.diffuseContribution は r183 だけ（使わない）。
 * - 版で意味が違う名前: material.diffuseColor（r176 は金属度を掛けた後、r183 は前）、vColor の作り方（color_vertex）。
 *   どちらも金属度 0・頂点色だけの材質では同じ結果になる。
 */
import {
  Color,
  type IUniform,
  type Material,
  Matrix3,
  Matrix4,
  MeshDepthMaterial,
  RGBADepthPacking,
  Vector2,
  Vector3,
  Vector4,
  type WebGLProgramParametersWithUniforms,
} from 'three'
import { debugHooks, reportOnce } from './debug'
import { AERIAL_CHUNK } from './glsl/aerial.glsl'
import { CLOUD_SHADOW_CHUNK } from './glsl/cloudShadow.glsl'
import { COAST_CHUNK } from './glsl/coast.glsl'
import { FOAM_CHUNK } from './glsl/foam.glsl'
import { CORE_UNIFORMS, glslDefines, UNIFORM_DECLS, type GlslChunk } from './glsl/globals.glsl'
import { LIGHT_HOOK_CHUNK, LIGHT_HOOK_INJECT, SKY_VIS_CHUNK, SKY_VIS_INJECT } from './glsl/lightHook.glsl'
import { NOISE } from './glsl/noise.glsl'
import { ROCK_CHUNK } from './glsl/rock.glsl'
import { SAND_CHUNK } from './glsl/sand.glsl'
import { SWASH_CHUNK } from './glsl/swash.glsl'
import { TRIPLANAR_CHUNK } from './glsl/triplanar.glsl'
import { UNDERWATER_CHUNK } from './glsl/underwater.glsl'
import { WIND_CHUNK } from './glsl/wind.glsl'
import { getQualityTier, type QualityTier } from './quality'
import { GLOBAL_UNIFORMS, SKY_UNIFORMS, WATER_UNIFORMS } from './uniforms'

export type Feature =
  | 'noise'
  | 'coast'
  | 'swash'
  | 'wind'
  | 'triplanar'
  | 'underwater'
  | 'foam'
  | 'aerial'
  | 'cloudShadow'
  | 'lightHook'
  | 'foliage'
  | 'skyVis'
  | 'sand'
  | 'rock'
  | 'worldPos'
  | 'srgbVertexColor'

export interface Injection {
  stage: 'vertex' | 'fragment'
  /** three の `#include <…>` の行（例: '#include <begin_vertex>'） */
  anchor: string
  where: 'before' | 'after' | 'replace'
  code: string
  /** 失敗の記録に使う名前 */
  label: string
}

/** 共有の uniform の名前 → 同じ参照 */
const SHARED: Record<string, IUniform> = {
  ...(GLOBAL_UNIFORMS as unknown as Record<string, IUniform>),
  ...(SKY_UNIFORMS as unknown as Record<string, IUniform>),
  ...(WATER_UNIFORMS as unknown as Record<string, IUniform>),
}

interface FeatureDef {
  deps: Feature[]
  chunk?: GlslChunk
  /** 材質ごとの uniform（宣言と既定値）。呼び出し側の o.uniforms に同じ名前があればそちらを使う */
  local?: Record<string, { decl: string; stage: 'vertex' | 'fragment' | 'both'; make: () => IUniform }>
  inject?: Injection[]
  defines?: Record<string, string>
}

const WORLD_POS_VERTEX = /* glsl */ `
{
  vec4 islWp = vec4(transformed, 1.0);
#ifdef USE_BATCHING
  islWp = batchingMatrix * islWp;
#endif
#ifdef USE_INSTANCING
  islWp = instanceMatrix * islWp;
#endif
  vIslWorldPos = (modelMatrix * islWp).xyz;
}
`

const FEATURES: Record<Feature, FeatureDef> = {
  noise: { deps: [], chunk: NOISE },
  worldPos: {
    deps: [],
    chunk: { vertex: 'varying vec3 vIslWorldPos;\n', fragment: 'varying vec3 vIslWorldPos;\n' },
    inject: [{ stage: 'vertex', anchor: '#include <project_vertex>', where: 'after', code: WORLD_POS_VERTEX, label: 'worldPos' }],
  },
  srgbVertexColor: {
    deps: [],
    inject: [
      {
        stage: 'vertex',
        anchor: '#include <color_vertex>',
        where: 'after',
        code: '#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )\n  vColor.rgb = pow(vColor.rgb, vec3(2.2));\n#endif\n',
        label: 'srgbVertexColor',
      },
    ],
  },
  coast: { deps: ['noise'], chunk: COAST_CHUNK },
  swash: { deps: ['noise'], chunk: SWASH_CHUNK },
  wind: { deps: ['noise'], chunk: WIND_CHUNK },
  triplanar: { deps: [], chunk: TRIPLANAR_CHUNK },
  aerial: { deps: [], chunk: AERIAL_CHUNK },
  cloudShadow: {
    deps: ['worldPos'],
    chunk: {
      ...CLOUD_SHADOW_CHUNK,
      vertex: 'varying float vIslSunCloud;\n' + (CLOUD_SHADOW_CHUNK.vertex ?? ''),
      fragment: 'varying float vIslSunCloud;\n' + (CLOUD_SHADOW_CHUNK.fragment ?? ''),
    },
    inject: [
      {
        stage: 'vertex',
        anchor: '#include <project_vertex>',
        where: 'after',
        code: 'vIslSunCloud = islCloudShadow(vIslWorldPos);\n',
        label: 'cloudShadow',
      },
    ],
  },
  underwater: { deps: [], chunk: UNDERWATER_CHUNK },
  foam: { deps: ['noise'], chunk: FOAM_CHUNK },
  sand: { deps: ['noise', 'swash', 'coast'], chunk: SAND_CHUNK },
  rock: { deps: ['noise'], chunk: ROCK_CHUNK },
  lightHook: {
    deps: ['worldPos', 'cloudShadow'],
    chunk: LIGHT_HOOK_CHUNK,
    local: {
      uTransColor: { decl: '', stage: 'fragment', make: () => ({ value: new Color(0.55, 0.65, 0.12) }) },
      uTransStrength: { decl: '', stage: 'fragment', make: () => ({ value: 0 }) },
    },
    inject: [
      {
        stage: 'fragment',
        anchor: '#include <lights_physical_pars_fragment>',
        where: 'after',
        code: LIGHT_HOOK_INJECT,
        label: 'lightHook',
      },
    ],
  },
  foliage: { deps: ['lightHook'], defines: { ISL_FOLIAGE: '' } },
  skyVis: {
    deps: ['worldPos'],
    chunk: SKY_VIS_CHUNK,
    local: { uCrownH: { decl: 'uniform float uCrownH;', stage: 'fragment', make: () => ({ value: 0 }) } },
    inject: [
      { stage: 'fragment', anchor: '#include <lights_fragment_maps>', where: 'after', code: SKY_VIS_INJECT, label: 'skyVis' },
    ],
  },
}

/** 前置きに並べる順（依存の先が前） */
const ORDER: Feature[] = [
  'noise',
  'worldPos',
  'srgbVertexColor',
  'coast',
  'swash',
  'wind',
  'triplanar',
  'aerial',
  'cloudShadow',
  'underwater',
  'foam',
  'sand',
  'rock',
  'lightHook',
  'foliage',
  'skyVis',
]

function closeFeatures(list: readonly Feature[], defines: Record<string, string | number> | undefined): Feature[] {
  const set = new Set<Feature>()
  const add = (f: Feature) => {
    if (set.has(f)) return
    set.add(f)
    for (const d of FEATURES[f].deps) add(d)
  }
  for (const f of list) add(f)
  // 木陰の高さの補正は heightHi を使う
  if (set.has('skyVis') && defines && 'ISL_SKYVIS_HEIGHT' in defines) add('coast')
  return ORDER.filter((f) => set.has(f))
}

/** 決まった順の JSON の FNV-1a（program のキャッシュのキー用） */
export function stableHash(v: unknown): string {
  const s = stableStringify(v)
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'undefined'
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`
}

/** 呼び出し側の uniform の GLSL の型を値から決める */
function glslTypeOf(value: unknown): string | null {
  if (typeof value === 'number') return 'float'
  if (typeof value === 'boolean') return 'bool'
  if (value instanceof Vector2) return 'vec2'
  if (value instanceof Vector3 || value instanceof Color) return 'vec3'
  if (value instanceof Vector4) return 'vec4'
  if (value instanceof Matrix3) return 'mat3'
  if (value instanceof Matrix4) return 'mat4'
  if (value && typeof value === 'object') {
    const t = value as {
      isTexture?: boolean
      isDataArrayTexture?: boolean
      isCompressedArrayTexture?: boolean
      isData3DTexture?: boolean
      isCubeTexture?: boolean
      isDepthTexture?: boolean
    }
    if (t.isDataArrayTexture || t.isCompressedArrayTexture) return 'sampler2DArray'
    if (t.isData3DTexture) return 'sampler3D'
    if (t.isCubeTexture) return 'samplerCube'
    if (t.isTexture) return 'sampler2D'
  }
  return null
}

function declareCustom(name: string, u: IUniform, alreadyDeclared: string): string {
  if (new RegExp(`\\buniform\\s+[\\w\\s]+\\b${name}\\b`).test(alreadyDeclared)) return ''
  const v = u.value
  if (Array.isArray(v) && v.length > 0) {
    const t = glslTypeOf(v[0])
    return t ? `uniform ${t} ${name}[${v.length}];\n` : ''
  }
  const t = glslTypeOf(v) ?? (v === null ? 'sampler2D' : null)
  return t ? `uniform ${t} ${name};\n` : ''
}

function applyInjection(src: string, inj: Injection, key: string): string | null {
  const i = src.indexOf(inj.anchor)
  if (i < 0) {
    const label = `${key}:${inj.label}`
    debugHooks.shaderErrors.push(label)
    reportOnce(`patch:${label}`, `[patchMaterial] '${key}': anchor '${inj.anchor}' not found in the ${inj.stage} shader; skipped '${inj.label}'.`)
    return null
  }
  const end = i + inj.anchor.length
  if (inj.where === 'before') return `${src.slice(0, i)}${inj.code}\n${src.slice(i)}`
  if (inj.where === 'replace') return `${src.slice(0, i)}${inj.code}${src.slice(end)}`
  return `${src.slice(0, end)}\n${inj.code}\n${src.slice(end)}`
}

export function patchMaterial<M extends Material>(
  mat: M,
  o: {
    /** 'palms/frond' のように、材質の種類ごとに一意 */
    key: string
    tier: QualityTier
    features: Feature[]
    defines?: Record<string, string | number>
    uniforms?: Record<string, IUniform>
    inject?: Injection[]
  },
): M {
  const features = closeFeatures(o.features, o.defines)
  const userInject = o.inject ?? []
  const extraDefines: Record<string, string> = {}
  for (const f of features) Object.assign(extraDefines, FEATURES[f].defines ?? {})
  const defines: Record<string, string | number> = { ...extraDefines, ...(o.defines ?? {}) }
  const m = mat as Material & { defines?: Record<string, unknown> }
  m.defines = { ...(m.defines ?? {}), ...defines }

  // 材質ごとの uniform（feature の既定値 → 呼び出し側の値）
  const local: Record<string, IUniform> = {}
  const localDecl: { vertex: string; fragment: string } = { vertex: '', fragment: '' }
  for (const f of features) {
    for (const [name, def] of Object.entries(FEATURES[f].local ?? {})) {
      local[name] = o.uniforms?.[name] ?? def.make()
      if (def.decl) {
        if (def.stage !== 'fragment') localDecl.vertex += def.decl + '\n'
        if (def.stage !== 'vertex') localDecl.fragment += def.decl + '\n'
      }
    }
  }
  const custom: Record<string, IUniform> = {}
  for (const [name, u] of Object.entries(o.uniforms ?? {})) if (!(name in local)) custom[name] = u

  // 共有の uniform と前置きのコード
  const sharedNames = new Set<string>(CORE_UNIFORMS)
  const bind: Record<string, IUniform> = {}
  let vCode = ''
  let fCode = ''
  for (const f of features) {
    const c = FEATURES[f].chunk
    if (!c) continue
    for (const n of c.uniforms ?? []) sharedNames.add(n)
    Object.assign(bind, c.bind ?? {})
    if (c.vertex) vCode += `// ---- isl:${f} ----\n${c.vertex}\n`
    if (c.fragment) fCode += `// ---- isl:${f} ----\n${c.fragment}\n`
  }
  let decls = ''
  for (const n of sharedNames) {
    const d = UNIFORM_DECLS[n]
    if (!d) {
      reportOnce(`patch:decl:${n}`, `[patchMaterial] '${o.key}': unknown shared uniform '${n}'.`)
      continue
    }
    decls += d + '\n'
  }
  const commonAfter = (stage: 'vertex' | 'fragment') =>
    userInject
      .filter((j) => j.stage === stage && j.anchor === '#include <common>' && j.where === 'after')
      .map((j) => j.code)
      .join('\n')
  const otherInject = userInject.filter((j) => !(j.anchor === '#include <common>' && j.where === 'after'))
  const featureInject: Injection[] = []
  for (const f of features) featureInject.push(...(FEATURES[f].inject ?? []))
  // 前置きと差し込みの中で宣言済みの名前を見て、呼び出し側の uniform の宣言を足す
  const declaredText = [vCode, fCode, ...userInject.map((j) => j.code)].join('\n')
  let customDecl = ''
  for (const [name, u] of Object.entries(custom)) customDecl += declareCustom(name, u, declaredText)
  const defineBlock = glslDefines(o.tier)
  const prelude = (stage: 'vertex' | 'fragment') =>
    [
      '// ==== isl prelude ====',
      defineBlock,
      decls,
      stage === 'vertex' ? localDecl.vertex : localDecl.fragment,
      customDecl,
      stage === 'vertex' ? vCode : fCode,
      commonAfter(stage),
      '// ==== isl prelude end ====',
    ].join('\n')

  const cacheKey = `${o.key}|${o.tier}|${features.join(',')}|${stableHash(defines)}|${stableHash(userInject.map((j) => [j.stage, j.anchor, j.where, j.code]))}`

  mat.onBeforeCompile = (shader: WebGLProgramParametersWithUniforms) => {
    try {
      for (const n of sharedNames) {
        const u = SHARED[n]
        if (u) shader.uniforms[n] = u
      }
      for (const [n, u] of Object.entries(bind)) shader.uniforms[n] = u
      for (const [n, u] of Object.entries(local)) shader.uniforms[n] = u
      for (const [n, u] of Object.entries(custom)) shader.uniforms[n] = u

      let vs = shader.vertexShader
      let fs = shader.fragmentShader
      const anchor = '#include <common>'
      const hasV = vs.includes(anchor)
      const hasF = fs.includes(anchor)
      if (!hasV || !hasF) {
        const label = `${o.key}:prelude`
        debugHooks.shaderErrors.push(label)
        reportOnce(`patch:${label}`, `[patchMaterial] '${o.key}': '${anchor}' not found; all injections skipped.`)
        return
      }
      vs = vs.replace(anchor, `${anchor}\n${prelude('vertex')}\n`)
      fs = fs.replace(anchor, `${anchor}\n${prelude('fragment')}\n`)
      // 同じ目印への差し込みが並んだ順にコードへ並ぶよう、'after' は逆順に入れ、'replace' は最後に行う
      const all = [...featureInject, ...otherInject]
      const ordered = [
        ...all.filter((j) => j.where === 'before'),
        ...all.filter((j) => j.where === 'after').reverse(),
        ...all.filter((j) => j.where === 'replace'),
      ]
      for (const inj of ordered) {
        if (inj.stage === 'vertex') vs = applyInjection(vs, inj, o.key) ?? vs
        else fs = applyInjection(fs, inj, o.key) ?? fs
      }
      shader.vertexShader = vs
      shader.fragmentShader = fs
    } catch (error) {
      const label = `${o.key}:onBeforeCompile`
      debugHooks.shaderErrors.push(label)
      reportOnce(`patch:${label}`, `[patchMaterial] '${o.key}' failed while patching; the material is drawn unpatched.`, error)
    }
  }
  mat.customProgramCacheKey = () => cacheKey
  mat.needsUpdate = true
  return mat
}

/**
 * 影を落とす変形（風）のある材質の customDepthMaterial。RGBA にパックした深度（本番の three 0.176 の PCF が読む形）。
 * 変形には属性の normal を使う（MeshDepthMaterial には objectNormal が無い）。
 */
export function makeDepthMaterial(
  key: string,
  o: { features: Feature[]; inject?: Injection[]; defines?: Record<string, string | number>; uniforms?: Record<string, IUniform> },
): MeshDepthMaterial {
  const m = new MeshDepthMaterial({ depthPacking: RGBADepthPacking })
  return patchMaterial(m, {
    key: `depth/${key}`,
    tier: getQualityTier(),
    features: o.features,
    inject: o.inject,
    defines: o.defines,
    uniforms: o.uniforms,
  })
}
