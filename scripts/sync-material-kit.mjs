#!/usr/bin/env node
/**
 * 程序化材质拷贝件的上游同步校验。
 *
 * 背景：cad-lab-studio 是自 webmap 快照式复制的独立子工程，程序化材质以「拷贝件」入库，
 * 以保证「仅拷贝本目录即可安装 / 类型检查 / 构建 / 部署」。拷贝件的代价是上游修改不会
 * 自动跟随，因此用显式校验代替 import 级共享（跨项目 import 会引入 three 双实例、
 * `@` 别名冲突与 editorStore 耦合，见 README 分叉治理）。
 *
 * 用法：
 * - `--check`（默认）：逐个比对本地拷贝与上游文件（忽略 CRLF / LF 差异），
 *   任一处漂移即退出码 1，提示执行 `npm run sync:materials`；
 * - `--update`：用上游文件覆盖本地拷贝，只覆盖 SYNCED_FILES；
 * - `--allow-missing-upstream`：仅用于「子工程被整体拷贝到仓库之外」的独立部署形态。
 *   未显式传入时，上游目录缺失按门禁失败处理，避免校验被静默跳过。
 *   独立部署请使用 `npm run build:standalone`。
 *
 * 覆盖范围：只包含对外零耦合的纯生成器。依赖 editorStore 的 `detailSettings`、
 * 场景专属的 `plaster` / `materials/index` 不在清单内；`textureRegistry` 因本地增强
 * 而单独排除，理由见 EXCLUDED_FILES。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 脚本所在目录 */
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
/** 子工程根目录（cad-lab-studio） */
const PROJECT_ROOT = resolve(SCRIPT_DIR, '..')
/** 本地拷贝件的材质根目录 */
const LOCAL_MATERIALS = join(PROJECT_ROOT, 'src', 'lib', 'view3d', 'materials')
/** 上游材质根目录：webmap/src/lib/view3d/materials */
const UPSTREAM_MATERIALS = resolve(PROJECT_ROOT, '..', 'lib', 'view3d', 'materials')

/** 纳入同步门禁的拷贝件（相对材质根目录） */
const SYNCED_FILES = [
  'textureFactory.ts',
  'detail/noise.ts',
  'detail/surfaceGrain.ts',
  'detail/brushedMetal.ts',
  'detail/roofSurface.ts',
  'detail/parapetGranite.ts',
  'detail/solarPanel.ts',
  'detail/materialDetailFlag.ts',
]

/** 明确不参与比对的文件及原因：避免「能同步」被误解为「应该覆盖」 */
const EXCLUDED_FILES = [
  {
    file: 'textureRegistry.ts',
    reason: '本地增强：logTextureMemoryBaseline 输出内存基线，上游同名函数缺 console.info 调用',
  },
]

/** 读取文本并把换行统一成 LF：避免 Windows / Linux 检出差异造成误报 */
function readNormalized(path) {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** 校验模式：比对本地拷贝与上游，返回进程退出码 */
function check(allowMissingUpstream) {
  if (!existsSync(UPSTREAM_MATERIALS)) {
    if (allowMissingUpstream) {
      console.log(
        `[material-kit] 上游目录不存在（${UPSTREAM_MATERIALS}），按 --allow-missing-upstream 跳过同步校验`,
      )
      return 0
    }
    console.error(
      `[material-kit] 上游目录不存在（${UPSTREAM_MATERIALS}），同步门禁无法执行。` +
        '若这是仓库内的子工程，请检查目录结构；独立部署请改用 `npm run build:standalone`。',
    )
    return 1
  }

  const drift = []
  for (const file of SYNCED_FILES) {
    const localPath = join(LOCAL_MATERIALS, file)
    const upstreamPath = join(UPSTREAM_MATERIALS, file)
    if (!existsSync(localPath)) {
      drift.push({ file, reason: '本地拷贝缺失' })
      continue
    }
    if (!existsSync(upstreamPath)) {
      drift.push({ file, reason: '上游文件缺失' })
      continue
    }
    if (readNormalized(localPath) !== readNormalized(upstreamPath)) {
      drift.push({ file, reason: '内容与上游不一致' })
    }
  }

  if (drift.length > 0) {
    console.error('[material-kit] 程序化材质拷贝件与上游漂移：')
    for (const item of drift) console.error(`  - ${item.file}：${item.reason}`)
    console.error(
      '[material-kit] 先确认差异归属；需要跟随上游时执行 `npm run sync:materials`（会用上游覆盖本地拷贝）',
    )
    return 1
  }

  const excluded = EXCLUDED_FILES.map((item) => item.file).join('、')
  console.log(`[material-kit] ${SYNCED_FILES.length} 个拷贝件与上游一致；未纳入比对：${excluded}`)
  return 0
}

/** 同步模式：用上游覆盖本地拷贝，返回进程退出码 */
function update() {
  if (!existsSync(UPSTREAM_MATERIALS)) {
    console.error(`[material-kit] 上游目录不存在（${UPSTREAM_MATERIALS}），无法同步`)
    return 1
  }

  // 先整体校验上游文件齐全，避免同步到一半留下混合版本
  const missing = SYNCED_FILES.filter((file) => !existsSync(join(UPSTREAM_MATERIALS, file)))
  if (missing.length > 0) {
    console.error('[material-kit] 上游缺少以下文件，已中止同步：')
    for (const file of missing) console.error(`  - ${file}`)
    return 1
  }

  for (const file of SYNCED_FILES) {
    const upstreamPath = join(UPSTREAM_MATERIALS, file)
    const localPath = join(LOCAL_MATERIALS, file)
    // 按字节写入：保持上游原样，避免文本模式转换换行
    writeFileSync(localPath, readFileSync(upstreamPath))
    console.log(`[material-kit] 已同步 ${file}`)
  }

  const excluded = EXCLUDED_FILES.map((item) => `${item.file}（${item.reason}）`).join('、')
  console.log(`[material-kit] 同步完成；未覆盖：${excluded}`)
  return 0
}

/** 入口：解析参数并返回进程退出码 */
function main(argv) {
  const flags = argv.filter((item) => item.startsWith('--'))
  const allowed = new Set(['--check', '--update', '--allow-missing-upstream'])
  const unknown = flags.filter((item) => !allowed.has(item))
  if (unknown.length > 0) {
    console.error(
      `[material-kit] 未知参数：${unknown.join(' ')}；可用参数：--check / --update / --allow-missing-upstream`,
    )
    return 1
  }
  if (flags.includes('--update')) return update()
  return check(flags.includes('--allow-missing-upstream'))
}

process.exitCode = main(process.argv.slice(2))
