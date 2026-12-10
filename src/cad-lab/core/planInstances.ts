/**
 * 平面实例识别。
 *
 * 部分图纸会在同一个模型空间里并排放置多份平面（常见于方案对比或复制未删）。
 * 这里以「标题栏文字」为锚点识别实例：同一份图纸的标题栏文字彼此靠近，
 * 不同实例之间通常相隔几十米以上。
 *
 * 只做识别与筛选，不改动任何几何；是否保留某个实例由界面显式选择。
 */

import { boundsOfPoints, robustBoundsOfPoints } from './geometry'
import type { CadBounds, CadDrawing, CadEntity, CadPoint } from './types'

/** 一个可选的平面实例 */
export interface PlanInstance {
  /** 列表展示序号（从上到下、从左到右） */
  index: number
  /** 在内部锚点数组中的下标，供筛选时对齐 */
  anchorIndex: number
  /** 标题栏位置（图纸单位） */
  anchor: CadPoint
  /** 该实例的主体范围（图纸单位） */
  bounds: CadBounds
  /** 归属该实例的实体数 */
  entityCount: number
  /** 归属该实例的文字数 */
  textCount: number
}

/** 标题栏里最可靠的定位文字，一份图纸通常只有一处 */
const PRIMARY_TITLE = /(图纸编号|图幅|图签|标题栏|图框)/

/** 兜底识别用的标题栏词汇 */
const TITLE_TEXT = /(图纸编号|图幅|制图项目|制图单位|设计单位|项目名称|工程名称|审核|校对|比例\s*[:：]?\s*1\s*[:：])/

/** 同一标题栏内文字的最大间距（米） */
const CLUSTER_RADIUS_M = 20

/** 实体归属实例的最大半径（米），避免把远处离群碎片吸进来 */
const INSTANCE_LIMIT_M = 600

/** 实体包围盒中心 */
function entityCenter(entity: CadEntity): CadPoint | null {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const primitive of entity.primitives) {
    const points = primitive.kind === 'polyline' ? primitive.points : primitive.loops.flat()
    for (const point of points) {
      if (point.x < minX) minX = point.x
      if (point.y < minY) minY = point.y
      if (point.x > maxX) maxX = point.x
      if (point.y > maxY) maxY = point.y
    }
  }
  if (!Number.isFinite(minX)) return null
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }
}

/** 实体全部顶点，用于计算实例真实范围 */
function entityPoints(entity: CadEntity): CadPoint[] {
  const points: CadPoint[] = []
  for (const primitive of entity.primitives) {
    const item = primitive.kind === 'polyline' ? primitive.points : primitive.loops.flat()
    for (const point of item) points.push(point)
  }
  return points
}

/** 找出与 position 最近的锚点下标；超过 limit 返回 -1 */
function nearestAnchorIndex(position: CadPoint, anchors: CadPoint[], limit: number): number {
  let best = -1
  let bestDistance = Infinity
  for (let index = 0; index < anchors.length; index += 1) {
    const anchor = anchors[index]
    const distance = Math.hypot(anchor.x - position.x, anchor.y - position.y)
    if (distance < bestDistance) {
      bestDistance = distance
      best = index
    }
  }
  return bestDistance <= limit ? best : -1
}

/** 按标题栏文字聚类出锚点，并按「从上到下、从左到右」排序 */
function detectAnchors(drawing: CadDrawing): CadPoint[] {
  const unitScale = drawing.unitScale > 0 ? drawing.unitScale : 0.001
  const primary = drawing.texts.filter((text) => PRIMARY_TITLE.test(text.text))
  const source = primary.length >= 2 ? primary : drawing.texts.filter((text) => TITLE_TEXT.test(text.text))
  if (source.length < 2) return []
  const radius = CLUSTER_RADIUS_M / unitScale
  const anchors: CadPoint[] = []
  for (const text of source) {
    const merged = anchors.some(
      (anchor) => Math.hypot(anchor.x - text.position.x, anchor.y - text.position.y) <= radius,
    )
    if (!merged) anchors.push({ x: text.position.x, y: text.position.y })
  }
  if (anchors.length < 2) return []
  anchors.sort((a, b) => b.y - a.y || a.x - b.x)
  return anchors
}

/** 识别图纸中的平面实例；少于 2 个时返回空数组（没有选择意义） */
export function detectPlanInstances(drawing: CadDrawing): PlanInstance[] {
  const anchors = detectAnchors(drawing)
  if (anchors.length === 0) return []
  const unitScale = drawing.unitScale > 0 ? drawing.unitScale : 0.001
  const limit = INSTANCE_LIMIT_M / unitScale
  // 只累计包围盒，不为每个实例保留全部顶点，避免大图纸额外占用内存
  const accumulators = anchors.map(() => ({
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  }))
  const entityCounts = new Array<number>(anchors.length).fill(0)
  const textCounts = new Array<number>(anchors.length).fill(0)

  for (const entity of drawing.entities) {
    const center = entityCenter(entity)
    if (!center) continue
    const anchorIndex = nearestAnchorIndex(center, anchors, limit)
    if (anchorIndex < 0) continue
    entityCounts[anchorIndex] += 1
    const box = accumulators[anchorIndex]
    for (const point of entityPoints(entity)) {
      if (point.x < box.minX) box.minX = point.x
      if (point.y < box.minY) box.minY = point.y
      if (point.x > box.maxX) box.maxX = point.x
      if (point.y > box.maxY) box.maxY = point.y
    }
  }
  for (const text of drawing.texts) {
    const anchorIndex = nearestAnchorIndex(text.position, anchors, limit)
    if (anchorIndex >= 0) textCounts[anchorIndex] += 1
  }

  return anchors
    .map((anchor, anchorIndex) => {
      if (entityCounts[anchorIndex] === 0) return null
      const box = accumulators[anchorIndex]
      const bounds: CadBounds = Number.isFinite(box.minX)
        ? { minX: box.minX, minY: box.minY, maxX: box.maxX, maxY: box.maxY }
        : { minX: anchor.x, minY: anchor.y, maxX: anchor.x, maxY: anchor.y }
      return {
        index: 0,
        anchorIndex,
        anchor,
        bounds,
        entityCount: entityCounts[anchorIndex],
        textCount: textCounts[anchorIndex],
      }
    })
    .filter((instance): instance is PlanInstance => instance !== null)
    .map((instance, index) => ({ ...instance, index }))
}

/**
 * 只保留指定平面实例的实体与文字，返回新的 CadDrawing。
 * 原 drawing 不会被修改；范围、图层计数、统计都会按子集重算。
 */
export function extractPlanInstance(drawing: CadDrawing, instance: PlanInstance): CadDrawing {
  const anchors = detectAnchors(drawing)
  if (anchors.length === 0) return drawing
  const unitScale = drawing.unitScale > 0 ? drawing.unitScale : 0.001
  const limit = INSTANCE_LIMIT_M / unitScale

  const entities = drawing.entities.filter((entity) => {
    const center = entityCenter(entity)
    if (!center) return false
    return nearestAnchorIndex(center, anchors, limit) === instance.anchorIndex
  })
  const texts = drawing.texts.filter(
    (text) => nearestAnchorIndex(text.position, anchors, limit) === instance.anchorIndex,
  )

  const points: CadPoint[] = []
  const layerCounts = new Map<string, number>()
  for (const entity of entities) {
    layerCounts.set(entity.layer, (layerCounts.get(entity.layer) ?? 0) + 1)
    for (const point of entityPoints(entity)) points.push(point)
  }
  const bounds = boundsOfPoints(points) ?? drawing.bounds
  const focusBounds = robustBoundsOfPoints(points) ?? bounds
  const layers = drawing.layers
    .filter((layer) => layerCounts.has(layer.name))
    .map((layer) => ({ ...layer, entityCount: layerCounts.get(layer.name) ?? 0 }))

  return {
    ...drawing,
    bounds,
    focusBounds,
    layers,
    entities,
    texts,
    notes: [
      ...drawing.notes,
      `已仅保留平面实例 ${instance.index + 1}（共 ${anchors.length} 个），其余实例未参与后续生成。`,
    ],
    stats: {
      ...drawing.stats,
      topLevelCount: entities.length,
      renderableCount: entities.length,
      expandedCount: 0,
      skippedCount: 0,
      textCount: texts.length,
    },
  }
}
