// 公式テンプレートのバイナリの資産（初回 commit に入れなかったもの）を確かめ、取り直す。
// 使い方: node scripts/template-assets.mjs check | restore
// check: scripts/template-assets.json の資産が作業ツリーにあり、HEAD の commit に入っているか確かめる
//        （commit し忘れたまま合格しないため。差し替えた資産も通すため内容は見ない）。
// restore: 同じ版のテンプレートを一時ディレクトリに生成し、SHA-256 とバイト数が一致する資産だけを、まだ無いパスに写す。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const record = JSON.parse(readFileSync(join(root, 'scripts/template-assets.json'), 'utf8'))
const mode = process.argv[2]

function destination(asset) {
  const target = resolve(root, asset.path)
  if (!target.startsWith(root + sep)) {
    console.error(`template asset path is outside the repository: ${asset.path}`)
    process.exit(1)
  }
  return target
}

function missing() {
  return record.assets.filter((asset) => !existsSync(destination(asset)))
}

function uncommitted() {
  return record.assets.filter((asset) => {
    const result = spawnSync('git', ['cat-file', '-t', `HEAD:${asset.path}`], { cwd: root, encoding: 'utf8' })
    return result.status !== 0 || result.stdout.trim() !== 'blob'
  })
}

if (mode === 'check') {
  const absent = missing()
  const notCommitted = uncommitted().filter((asset) => !absent.includes(asset))
  if (absent.length > 0 || notCommitted.length > 0) {
    for (const asset of absent) console.error(`missing template asset: ${asset.path}`)
    for (const asset of notCommitted) console.error(`template asset is not committed in HEAD: ${asset.path}`)
    console.error('restore them with: node scripts/template-assets.mjs restore, commit them, then run the verify again')
    process.exit(1)
  }
  console.log(`template assets: all ${record.assets.length} present and committed`)
} else if (mode === 'restore') {
  const absent = missing()
  if (absent.length === 0) {
    console.log('template assets: nothing to restore')
    process.exit(0)
  }
  const scratch = mkdtempSync(join(tmpdir(), 'template-assets-'))
  try {
    const name = 'template'
    const result = spawnSync(
      'xrift',
      ['create', record.xrift_kind, name, '-t', record.template, '-y', '--skip-install'],
      { cwd: scratch, stdio: ['ignore', 'inherit', 'inherit'] },
    )
    if (result.status !== 0) {
      console.error(`xrift create failed (status ${result.status ?? result.error})`)
      process.exit(1)
    }
    const problems = []
    for (const asset of absent) {
      const source = join(scratch, name, asset.path)
      if (!existsSync(source) || lstatSync(source).isSymbolicLink()) {
        problems.push(`${asset.path}: not in the template`)
        continue
      }
      const data = readFileSync(source)
      const sha256 = createHash('sha256').update(data).digest('hex')
      if (sha256 !== asset.sha256 || data.length !== asset.size) {
        problems.push(`${asset.path}: content differs from the record`)
        continue
      }
      const target = destination(asset)
      // dangling symlink は existsSync では無いことになるので、lstat で写し先を確かめる（リンク先へ書き込まない）。
      if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
        problems.push(`${asset.path}: destination already exists (not overwriting)`)
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
      console.log(`restored ${asset.path}`)
    }
    if (problems.length > 0) {
      for (const problem of problems) console.error(problem)
      process.exit(1)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
} else {
  console.error('usage: node scripts/template-assets.mjs check | restore')
  process.exit(2)
}
