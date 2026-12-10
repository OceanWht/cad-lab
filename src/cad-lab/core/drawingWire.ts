/**
 * CadDrawing 的 Worker 传输格式。
 *
 * 直接把 CadDrawing 交给 postMessage 会做深拷贝：几十万个实体、上百万个 {x,y}
 * 小对象既慢又占内存。这里把所有顶点压成一个 Float64Array，
 * 实体只保留「点区间」描述，再用 Transferable 零拷贝移交给主线程。
 *
 * 使用 Float64 而不是 Float32：建筑图纸坐标常在 4e6 mm 量级，
 * Float32 在该量级只剩约 0.5m 精度，会破坏墙线对齐。
 */

import type {
  CadBounds,
  CadDrawing,
  CadDrawingStats,
  CadEntity,
  CadLayerInfo,
  CadPoint,
  CadPrimitive,
  CadTextEntity,
} from './types'

/** 一段连续顶点在 points 数组中的位置（单位：点，不是浮点数下标） */
export interface WirePointRange {
  pointStart: number
  pointCount: number
}

export type WirePrimitive =
  | { kind: 'polyline'; pointStart: number; pointCount: number; closed: boolean }
  | { kind: 'fill'; loops: WirePointRange[] }

export interface WireEntity {
  id: string
  type: string
  layer: string
  color: number
  blockName?: string
  blockInstance?: number
  primitives: WirePrimitive[]
}

/** 可直接 postMessage 的紧凑图纸 */
export interface CadDrawingWire {
  fileName: string
  fileType: 'DXF' | 'DWG'
  unitScale: number
  insUnits: number
  bounds: CadBounds
  focusBounds: CadBounds
  layers: CadLayerInfo[]
  entities: WireEntity[]
  texts: CadTextEntity[]
  stats: CadDrawingStats
  notes: string[]
  /** 所有顶点按 x, y 交错存放 */
  points: Float64Array
}

/** Worker 回传的紧凑结果 */
export type CadParseWireResponse =
  | { id: number; ok: true; drawing: CadDrawingWire }
  | { id: number; ok: false; error: string }

/** 单个图元的顶点数量 */
function primitivePointCount(primitive: CadPrimitive): number {
  if (primitive.kind === 'polyline') return primitive.points.length
  return primitive.loops.reduce((sum, loop) => sum + loop.length, 0)
}

/**
 * 把 CadDrawing 编码为紧凑格式。
 * 返回的 transfer 列表必须原样传给 postMessage 的第二个参数，才能零拷贝。
 */
export function encodeDrawing(drawing: CadDrawing): {
  wire: CadDrawingWire
  transfer: ArrayBuffer[]
} {
  let totalPoints = 0
  for (const entity of drawing.entities) {
    for (const primitive of entity.primitives) totalPoints += primitivePointCount(primitive)
  }
  const points = new Float64Array(totalPoints * 2)
  let cursor = 0

  const writePoints = (source: CadPoint[]): WirePointRange => {
    const pointStart = cursor
    for (const point of source) {
      points[cursor * 2] = point.x
      points[cursor * 2 + 1] = point.y
      cursor += 1
    }
    return { pointStart, pointCount: source.length }
  }

  const entities: WireEntity[] = drawing.entities.map((entity) => {
    const primitives: WirePrimitive[] = entity.primitives.map((primitive) => {
      if (primitive.kind === 'polyline') {
        const range = writePoints(primitive.points)
        return { kind: 'polyline', ...range, closed: primitive.closed }
      }
      return { kind: 'fill', loops: primitive.loops.map(writePoints) }
    })
    return {
      id: entity.id,
      type: entity.type,
      layer: entity.layer,
      color: entity.color,
      blockName: entity.blockName,
      blockInstance: entity.blockInstance,
      primitives,
    }
  })

  return {
    wire: {
      fileName: drawing.fileName,
      fileType: drawing.fileType,
      unitScale: drawing.unitScale,
      insUnits: drawing.insUnits,
      bounds: drawing.bounds,
      focusBounds: drawing.focusBounds,
      layers: drawing.layers,
      entities,
      texts: drawing.texts,
      stats: drawing.stats,
      notes: drawing.notes,
      points,
    },
    transfer: [points.buffer as ArrayBuffer],
  }
}

/** 把紧凑格式还原为 CadDrawing，调用方无需感知传输细节 */
export function decodeDrawing(wire: CadDrawingWire): CadDrawing {
  const { points } = wire

  const readPoints = (range: WirePointRange): CadPoint[] => {
    const result: CadPoint[] = new Array(range.pointCount)
    for (let index = 0; index < range.pointCount; index += 1) {
      const offset = (range.pointStart + index) * 2
      result[index] = { x: points[offset], y: points[offset + 1] }
    }
    return result
  }

  const entities: CadEntity[] = wire.entities.map((entity) => ({
    id: entity.id,
    type: entity.type,
    layer: entity.layer,
    color: entity.color,
    blockName: entity.blockName,
    blockInstance: entity.blockInstance,
    primitives: entity.primitives.map((primitive): CadPrimitive => {
      if (primitive.kind === 'polyline') {
        return {
          kind: 'polyline',
          points: readPoints(primitive),
          closed: primitive.closed,
        }
      }
      return { kind: 'fill', loops: primitive.loops.map(readPoints) }
    }),
  }))

  return {
    fileName: wire.fileName,
    fileType: wire.fileType,
    unitScale: wire.unitScale,
    insUnits: wire.insUnits,
    bounds: wire.bounds,
    focusBounds: wire.focusBounds,
    layers: wire.layers,
    entities,
    texts: wire.texts,
    stats: wire.stats,
    notes: wire.notes,
  }
}
