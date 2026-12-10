#!/usr/bin/env node
/**
 * 文字证据离线评估。
 *
 * 目的：在真实图纸上量化「文字采集层」的质量，为后续证据关联 / 自动建议提供基线。
 * 本脚本只读取图纸并输出指标，不修改任何几何，也不接入界面。
 *
 * 用法：
 *   node scripts/evaluate-text-evidence.mjs <图纸目录> [--json] [--expect <期望.json>]
 *
 * 支持 .dxf / .dwg；目录只扫描一层。期望文件可放在图纸目录的 <文件名>.expect.json，
 * 形如 { "openingCodes": ["M0921", "C1515"] }，用于计算编号的准确率 / 召回率。
 *
 * 指标说明：
 *   - 采集覆盖：文字总数、四种类型分布、ATTRIB 标签覆盖、DIMENSION 实测覆盖；
 *   - 证据分类：按字面规则分为 门窗编号 / 洞口尺寸 / 窗台高 / 墙厚 / 楼层 / 尺寸 / 其他；
 *   - 关联质量：文字能否绑定到门窗块实例（同块 / 邻近块），以及是否存在歧义；
 *   - 启发式误判：像门窗编号但附近没有任何门窗块，作为可疑误判提示。
 */

import { readdir, readFile, mkdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(THIS_DIR, '..')
const CACHE_DIR = path.join(PROJECT_ROOT, 'node_modules', '.cache', 'cad-text-eval')

const OPENING_CODE = /^(?:M|FM|TLM|YM|JLM|PM|C|TC|LC|BYC|LM)\s*-?\s*\d{3,4}$/i
const OPENING_SIZE = /(\d{3,4})\s*[x×*]\s*(\d{3,4})/i
const SILL_HEIGHT = /(?:窗台高?|台高|槛高|sill)[^\d]{0,6}(\d{2,4}(?:\.\d+)?)/i
const WALL_THICKNESS = /(?:墙厚|厚度|[^a-z]t\s*=)[^\d]{0,4}(\d{2,4}(?:\.\d+)?)/i
const FLOOR_INFO = /(?:标高|层高|(\d{1,2})\s*(?:层|F|楼))/i
const PURE_NUMBER = /^\d{2,4}(?:\.\d+)?$/

/** 单条文字的粗分类 */
function classifyText(item) {
  const text = item.text.trim()
  if (!text) return 'other'
  if (OPENING_SIZE.test(text)) return 'opening-size'
  if (OPENING_CODE.test(text)) return 'opening-code'
  if (SILL_HEIGHT.test(text)) return 'sill-height'
  if (WALL_THICKNESS.test(text)) return 'wall-thickness'
  if (FLOOR_INFO.test(text)) return 'floor-info'
  if (item.type === 'DIMENSION' || PURE_NUMBER.test(text)) return 'dimension'
  return 'other'
}

/** 汇总每个门窗块实例的包围盒中心（图纸单位） */
function collectBlockCenters(entities) {
  const boxes = new Map()
  for (const entity of entities) {
    if (entity.blockInstance === undefined || entity.blockInstance === null) continue
    let box = boxes.get(entity.blockInstance)
    if (!box) {
      box = {
        blockInstance: entity.blockInstance,
        blockName: entity.blockName,
        minX: Infinity,
        minY: Infinity,
        maxX: -Infinity,
        maxY: -Infinity,
      }
      boxes.set(entity.blockInstance, box)
    }
    for (const primitive of entity.primitives ?? []) {
      const points = primitive.kind === 'polyline' ? primitive.points : primitive.loops.flat()
      for (const point of points) {
        if (point.x < box.minX) box.minX = point.x
        if (point.y < box.minY) box.minY = point.y
        if (point.x > box.maxX) box.maxX = point.x
        if (point.y > box.maxY) box.maxY = point.y
      }
    }
  }
  const centers = []
  for (const box of boxes.values()) {
    if (!Number.isFinite(box.minX) || !Number.isFinite(box.minY)) continue
    centers.push({
      blockInstance: box.blockInstance,
      blockName: box.blockName,
      x: (box.minX + box.maxX) / 2,
      y: (box.minY + box.maxY) / 2,
    })
  }
  // 让结果稳定，便于回归对比
  centers.sort((a, b) => a.blockInstance - b.blockInstance)
  return centers
}

/** 把文字关联到门窗块实例，返回目标与歧义标记 */
function associateText(item, centers, unitScale) {
  const radiusMeters = Math.max(2 * item.height * unitScale, 0.3)
  if (item.blockInstance !== undefined && item.blockInstance !== null) {
    const same = centers.find((center) => center.blockInstance === item.blockInstance)
    if (same) {
      return { method: 'same-block', target: same, distanceMeters: 0, ambiguous: false }
    }
  }
  const ranked = centers
    .map((center) => ({
      center,
      distanceMeters: Math.hypot(center.x - item.position.x, center.y - item.position.y) * unitScale,
    }))
    .filter((entry) => entry.distanceMeters <= radiusMeters)
    .sort((a, b) => a.distanceMeters - b.distanceMeters)
  if (ranked.length === 0) {
    return { method: 'none', target: null, distanceMeters: null, ambiguous: false }
  }
  const best = ranked[0]
  const second = ranked[1]
  const ambiguous = second !== undefined && second.distanceMeters - best.distanceMeters < 0.15 * radiusMeters
  return {
    method: 'nearest-block',
    target: best.center,
    distanceMeters: best.distanceMeters,
    ambiguous,
  }
}

/** 分析单张图纸 */
function analyzeDrawing(drawing, expected, detectInstances) {
  const centers = collectBlockCenters(drawing.entities ?? [])
  const instances = detectInstances ? detectInstances(drawing) : []
  const byType = { TEXT: 0, MTEXT: 0, ATTRIB: 0, DIMENSION: 0 }
  const byKind = {
    'opening-code': 0,
    'opening-size': 0,
    'sill-height': 0,
    'wall-thickness': 0,
    'floor-info': 0,
    dimension: 0,
    other: 0,
  }
  let attribWithTag = 0
  let dimensionWithMeasurement = 0
  let blockBound = 0
  let associated = 0
  let ambiguous = 0
  let unassociated = 0
  let suspicious = 0
  const openingCodes = []

  for (const item of drawing.texts ?? []) {
    if (byType[item.type] !== undefined) byType[item.type] += 1
    const kind = classifyText(item)
    byKind[kind] += 1

    if (item.type === 'ATTRIB' && item.tag) attribWithTag += 1
    if (item.type === 'DIMENSION' && item.measurement !== undefined) dimensionWithMeasurement += 1
    if (item.blockInstance !== undefined && item.blockInstance !== null) blockBound += 1

    const relation = associateText(item, centers, drawing.unitScale)
    if (relation.method !== 'none') associated += 1
    if (relation.ambiguous) ambiguous += 1
    if (relation.method === 'none') unassociated += 1

    if (kind === 'opening-code') {
      openingCodes.push(item.text.trim().toUpperCase())
      if (relation.method === 'none' && (item.blockInstance === undefined || item.blockInstance === null)) {
        suspicious += 1
      }
    }
  }

  const report = {
    fileName: drawing.fileName,
    unitScale: drawing.unitScale,
    entityCount: drawing.entities?.length ?? 0,
    layerCount: drawing.layers?.length ?? 0,
    textCount: drawing.texts?.length ?? 0,
    skippedCount: drawing.stats?.skippedCount ?? 0,
    planInstances: instances.length,
    bounds: drawing.bounds,
    focusBounds: drawing.focusBounds,
    notes: drawing.notes ?? [],
    byType,
    byKind,
    attribWithTag,
    dimensionWithMeasurement,
    blockBound,
    associated,
    ambiguous,
    unassociated,
    suspicious,
  }

  if (expected) {
    const expectedCodes = new Set((expected.openingCodes ?? []).map((code) => String(code).toUpperCase()))
    const collectedCodes = new Set(openingCodes)
    const hits = [...collectedCodes].filter((code) => expectedCodes.has(code))
    report.expected = {
      openingCodes: expectedCodes.size,
      collectedCodes: collectedCodes.size,
      hit: hits.length,
      precision: collectedCodes.size === 0 ? null : hits.length / collectedCodes.size,
      recall: expectedCodes.size === 0 ? null : hits.length / expectedCodes.size,
      missing: [...expectedCodes].filter((code) => !collectedCodes.has(code)),
      unexpected: [...collectedCodes].filter((code) => !expectedCodes.has(code)),
    }
  }

  return report
}

/** 汇总多张图纸 */
function summarize(reports) {
  const total = {
    files: reports.length,
    textCount: 0,
    byType: { TEXT: 0, MTEXT: 0, ATTRIB: 0, DIMENSION: 0 },
    byKind: {
      'opening-code': 0,
      'opening-size': 0,
      'sill-height': 0,
      'wall-thickness': 0,
      'floor-info': 0,
      dimension: 0,
      other: 0,
    },
    attribWithTag: 0,
    dimensionWithMeasurement: 0,
    blockBound: 0,
    associated: 0,
    ambiguous: 0,
    unassociated: 0,
    suspicious: 0,
    expected: { hit: 0, collectedCodes: 0, openingCodes: 0 },
  }
  for (const report of reports) {
    total.textCount += report.textCount
    for (const key of Object.keys(total.byType)) total.byType[key] += report.byType[key]
    for (const key of Object.keys(total.byKind)) total.byKind[key] += report.byKind[key]
    total.attribWithTag += report.attribWithTag
    total.dimensionWithMeasurement += report.dimensionWithMeasurement
    total.blockBound += report.blockBound
    total.associated += report.associated
    total.ambiguous += report.ambiguous
    total.unassociated += report.unassociated
    total.suspicious += report.suspicious
    if (report.expected) {
      total.expected.hit += report.expected.hit
      total.expected.collectedCodes += report.expected.collectedCodes
      total.expected.openingCodes += report.expected.openingCodes
    }
  }
  if (total.expected.collectedCodes > 0) {
    total.expected.precision = total.expected.hit / total.expected.collectedCodes
  }
  if (total.expected.openingCodes > 0) {
    total.expected.recall = total.expected.hit / total.expected.openingCodes
  }
  return total
}

/** 解析参数 */
function parseArgs(argv) {
  const args = { directory: null, json: false, expect: null }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--json') {
      args.json = true
    } else if (token === '--expect') {
      args.expect = argv[index + 1] ?? null
      index += 1
    } else if (!args.directory) {
      args.directory = token
    }
  }
  return args
}

/** esbuild 把 TS 采集层打包成临时 ESM，供 Node 直接复用，避免复制解析逻辑 */
async function loadCoreModules() {
  const { build } = await import('esbuild')
  await mkdir(CACHE_DIR, { recursive: true })
  await build({
    entryPoints: [
      path.join(PROJECT_ROOT, 'src/cad-lab/core/buildDrawing.ts'),
      path.join(PROJECT_ROOT, 'src/cad-lab/core/dxfNormalize.ts'),
      path.join(PROJECT_ROOT, 'src/cad-lab/core/planInstances.ts'),
    ],
    outdir: CACHE_DIR,
    bundle: true,
    format: 'esm',
    platform: 'node',
    outExtension: { '.js': '.mjs' },
    external: ['@mlightcad/libredwg-web'],
    logLevel: 'silent',
  })
  const drawingModule = await import(pathToFileURL(path.join(CACHE_DIR, 'buildDrawing.mjs')).href)
  const normalizeModule = await import(pathToFileURL(path.join(CACHE_DIR, 'dxfNormalize.mjs')).href)
  const instanceModule = await import(pathToFileURL(path.join(CACHE_DIR, 'planInstances.mjs')).href)
  return {
    buildDrawing: drawingModule.buildDrawing,
    normalizeDxfBytes: normalizeModule.normalizeDxfBytes,
    detectPlanInstances: instanceModule.detectPlanInstances,
  }
}

/** libredwg wasm 目录（以 / 结尾） */
function resolveWasmDir() {
  const require = createRequire(import.meta.url)
  // exports 未暴露 package.json，改为从主入口反推包根目录
  const entry = require.resolve('@mlightcad/libredwg-web')
  const packageRoot = path.resolve(path.dirname(entry), '..')
  return path.join(packageRoot, 'wasm') + path.sep
}

async function parseDrawing(libredwg, Dwg_File_Type, core, filePath) {
  const buffer = await readFile(filePath)
  const extension = path.extname(filePath).toLowerCase()
  let bytes = new Uint8Array(buffer)
  const notes = []
  if (extension === '.dxf') {
    const normalized = core.normalizeDxfBytes(bytes)
    bytes = normalized.bytes
    notes.push(...normalized.notes)
  }
  const payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const fileType = extension === '.dxf' ? Dwg_File_Type.DXF : Dwg_File_Type.DWG
  const pointer = libredwg.dwg_read_data(payload, fileType)
  if (pointer === undefined || pointer === 0) {
    throw new Error('libredwg 无法读取该文件')
  }
  const database = libredwg.convert(pointer)
  libredwg.dwg_free(pointer)
  return core.buildDrawing(database, {
    fileName: path.basename(filePath),
    fileType: extension === '.dxf' ? 'DXF' : 'DWG',
    parseMs: 0,
    notes,
  })
}

function formatNumber(value) {
  if (value === null || value === undefined) return '-'
  return typeof value === 'number' ? value.toFixed(3).replace(/\.?0+$/, '') : String(value)
}

function printReport(reports, total, hasExpectation) {
  console.log('')
  console.log('图纸文字证据评估')
  console.log('================')
  for (const report of reports) {
    console.log(
      `- ${report.fileName}: 文字 ${report.textCount}，关联 ${report.associated}，` +
        `歧义 ${report.ambiguous}，未关联 ${report.unassociated}，可疑误判 ${report.suspicious}`,
    )
    console.log(
      `  类型 TEXT ${report.byType.TEXT} / MTEXT ${report.byType.MTEXT} / ` +
        `ATTRIB ${report.byType.ATTRIB} / DIMENSION ${report.byType.DIMENSION}`,
    )
    console.log(
      `  分类 编号 ${report.byKind['opening-code']} / 洞口尺寸 ${report.byKind['opening-size']} / ` +
        `窗台高 ${report.byKind['sill-height']} / 墙厚 ${report.byKind['wall-thickness']} / ` +
        `楼层 ${report.byKind['floor-info']} / 尺寸 ${report.byKind.dimension} / 其他 ${report.byKind.other}`,
    )
    if (report.expected) {
      console.log(
        `  真值 编号命中 ${report.expected.hit}/${report.expected.openingCodes}，` +
          `准确率 ${formatNumber(report.expected.precision)}，召回率 ${formatNumber(report.expected.recall)}`,
      )
    }
  }
  console.log('')
  console.log('汇总')
  console.log(`- 文件 ${total.files}，文字 ${total.textCount}`)
  console.log(
    `- 类型 TEXT ${total.byType.TEXT} / MTEXT ${total.byType.MTEXT} / ` +
      `ATTRIB ${total.byType.ATTRIB} / DIMENSION ${total.byType.DIMENSION}`,
  )
  console.log(
    `- 证据 编号 ${total.byKind['opening-code']} / 洞口尺寸 ${total.byKind['opening-size']} / ` +
      `窗台高 ${total.byKind['sill-height']} / 墙厚 ${total.byKind['wall-thickness']} / ` +
      `楼层 ${total.byKind['floor-info']} / 尺寸 ${total.byKind.dimension} / 其他 ${total.byKind.other}`,
  )
  console.log(
    `- 关联 已绑定 ${total.associated}，歧义 ${total.ambiguous}，未关联 ${total.unassociated}，` +
      `可疑误判 ${total.suspicious}`,
  )
  console.log(
    `- 块绑定 ${total.blockBound}，ATTRIB 带标签 ${total.attribWithTag}，` +
      `DIMENSION 实测 ${total.dimensionWithMeasurement}`,
  )
  if (hasExpectation) {
    console.log(
      `- 真值 编号命中 ${total.expected.hit}/${total.expected.openingCodes}，` +
        `准确率 ${formatNumber(total.expected.precision)}，召回率 ${formatNumber(total.expected.recall)}`,
    )
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.directory) {
    console.error('用法：node scripts/evaluate-text-evidence.mjs <图纸目录> [--json] [--expect <期望.json>]')
    process.exitCode = 2
    return
  }

  let entries
  try {
    entries = await readdir(args.directory)
  } catch (error) {
    console.error(`无法读取目录：${args.directory}（${error instanceof Error ? error.message : String(error)}）`)
    process.exitCode = 2
    return
  }

  const drawingFiles = []
  for (const name of entries) {
    const extension = path.extname(name).toLowerCase()
    if (extension !== '.dxf' && extension !== '.dwg') continue
    const filePath = path.join(args.directory, name)
    const info = await stat(filePath)
    if (info.isFile()) drawingFiles.push(filePath)
  }
  drawingFiles.sort()

  if (drawingFiles.length === 0) {
    console.log(`目录中没有 .dxf / .dwg 文件：${args.directory}`)
    return
  }

  const [{ LibreDwg, Dwg_File_Type }, core] = await Promise.all([
    import('@mlightcad/libredwg-web'),
    loadCoreModules(),
  ])
  const libredwg = await LibreDwg.create(resolveWasmDir())

  let globalExpectation = null
  if (args.expect) {
    globalExpectation = JSON.parse(await readFile(args.expect, 'utf8'))
  }

  const reports = []
  for (const filePath of drawingFiles) {
    try {
      const drawing = await parseDrawing(libredwg, Dwg_File_Type, core, filePath)
      let expected = globalExpectation
      if (!expected) {
        const expectPath = filePath.replace(/\.(dxf|dwg)$/i, '.expect.json')
        try {
          await stat(expectPath)
          expected = JSON.parse(await readFile(expectPath, 'utf8'))
        } catch {
          expected = null
        }
      }
      reports.push(analyzeDrawing(drawing, expected, core.detectPlanInstances))
    } catch (error) {
      reports.push({
        fileName: path.basename(filePath),
        error: error instanceof Error ? error.message : String(error),
        textCount: 0,
        byType: { TEXT: 0, MTEXT: 0, ATTRIB: 0, DIMENSION: 0 },
        byKind: {
          'opening-code': 0,
          'opening-size': 0,
          'sill-height': 0,
          'wall-thickness': 0,
          'floor-info': 0,
          dimension: 0,
          other: 0,
        },
        attribWithTag: 0,
        dimensionWithMeasurement: 0,
        blockBound: 0,
        associated: 0,
        ambiguous: 0,
        unassociated: 0,
        suspicious: 0,
      })
    }
  }

  const total = summarize(reports)
  const hasExpectation = reports.some((report) => report.expected)

  if (args.json) {
    console.log(JSON.stringify({ reports, total }, null, 2))
  } else {
    for (const report of reports) {
      if (report.error) console.log(`- ${report.fileName}: 解析失败（${report.error}）`)
    }
    printReport(
      reports.filter((report) => !report.error),
      total,
      hasExpectation,
    )
  }

  await rm(CACHE_DIR, { recursive: true, force: true })
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
})
