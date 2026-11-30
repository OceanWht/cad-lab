/**
 * 程序化建筑屋顶：按建筑轮廓环生成压顶板、女儿墙、挑檐与屋面构筑物。
 *
 * 与底座同一套约定：
 * - 输入为本地场景 XZ 轮廓环（米），逆时针；
 * - 几何以屋顶基准面 y=0 生成，由调用方把 group 放到建筑顶面；
 * - 材质按「屋面板 / 墙体 / 金属 / 玻璃」四路合并，控制 draw call；
 * - 三角面预算内裁剪，并注册距离 LOD（`__reliefCenter` / `__reliefLodDistance`）。
 */
import * as THREE from 'three'
import type {
  PartMaterialConfig,
  RoofConfig,
  RoofEquipmentKind,
  RoofEquipmentPlacement,
  RoofPartKey,
} from '../../shared/types'
import { disposePartTextures, ROOF_PART_KEYS } from '../building/partMaterial'
import {
  decimateRing,
  faceFrameXZ,
  normalizeRingXZ,
  offsetRingXZ,
  resolveFrontFaceIndex,
  ringPerimeter,
  signedAreaXZ,
  type RingXZ,
} from '../podium/podiumBuilder'
import { normalizeRoofConfig } from './roofTypes'
import { getRoofSurfaceMaps } from '@/lib/view3d/materials/detail/roofSurface'
import { getParapetGraniteMaps } from '@/lib/view3d/materials/detail/parapetGranite'
import { getSolarPanelMaps } from '@/lib/view3d/materials/detail/solarPanel'
import { getBrushedMetalMaps } from '@/lib/view3d/materials/detail/brushedMetal'
import { markMaterialDetailAlbedo } from '@/lib/view3d/materials/detail/materialDetailFlag'

export const ROOF_GROUP_NAME = '__buildingRoof__'
// 屋顶整体并入少量网格，24k 三角面仍然很轻；留足余量，避免密集设备时后面的细节被裁掉
export const ROOF_TRIANGLE_BUDGET = 24000

const MAX_RING_POINTS = 96
const Y_AXIS = new THREE.Vector3(0, 1, 0)

/**
 * 几何函数的历史材质族（屋面板 / 墙体 / 金属 / 玻璃）；
 * 实际落到构件桶由 `withPart` 作用域决定，未包作用域时才用族到构件的默认映射。
 */
type RoofFamilyKey = 'deck' | 'wall' | 'metal' | 'glass'
export type RoofMaterialKey = RoofPartKey | RoofFamilyKey

const FAMILY_TO_PART: Record<RoofFamilyKey, RoofPartKey> = {
  deck: 'deck',
  wall: 'cornice',
  metal: 'infrastructure',
  glass: 'skylight',
}

export interface RoofBuildOptions {
  /** 正面 faceIndex；null/缺省时自动（大门所在面或最长边） */
  frontFaceIndex?: number | null
  triangleBudget?: number
  /** 是否给屋面板挂程序化屋面细节（砾石 albedo + 粗糙度）；关闭时保持纯色 */
  materialDetail?: boolean
}

export interface RoofBuildResult {
  group: THREE.Group
  stats: { triangles: number; drawCalls: number; clamped: boolean }
}

/* -------------------------------------------------------------------------- */
/* 轮廓环辅助                                                                   */
/* -------------------------------------------------------------------------- */

type Bucket = { positions: number[]; normals: number[]; uvs: number[]; indices: number[] }

function emptyBucket(): Bucket {
  return { positions: [], normals: [], uvs: [], indices: [] }
}

/** 世界空间平面 UV：按主法线轴投影，1 单位 = 1 米，供贴图平铺使用 */
function planarUV(normal: THREE.Vector3, point: THREE.Vector3): [number, number] {
  const ax = Math.abs(normal.x)
  const ay = Math.abs(normal.y)
  const az = Math.abs(normal.z)
  if (ay >= ax && ay >= az) return [point.x, point.z]
  if (ax >= az) return [point.z, point.y]
  return [point.x, point.y]
}

/** 环在 XZ 平面的包围盒 */
function ringBoundsXZ(ring: RingXZ): { minX: number; maxX: number; minZ: number; maxZ: number; cx: number; cz: number } {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const [x, z] of ring) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minZ, maxZ, cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2 }
}

/** 射线法判断点是否在环内 */
function pointInRing(ring: RingXZ, x: number, z: number): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i]
    const [xj, zj] = ring[j]
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi) inside = !inside
  }
  return inside
}

/** 圆周采样成闭合环（XZ 平面），用于旋转体的端盖与环形构件 */
function circleRing(cx: number, cz: number, radius: number, sides: number): RingXZ {
  const ring: RingXZ = []
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2
    ring.push([cx + Math.cos(a) * radius, cz + Math.sin(a) * radius])
  }
  return ring
}

/** 确定性伪随机（屋面设备布置用） */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 把一条无限直线裁剪到轮廓环内部，返回若干段落在环内的参数区间。
 * 屋面梁 / 天窗条带都必须走这一步，保证任何轮廓（含凹多边形）都不出界。
 */
function clipLineToRing(
  ring: RingXZ,
  ox: number,
  oz: number,
  dir: [number, number],
  tMin: number,
  tMax: number,
  step = 0.28,
): Array<[number, number]> {
  if (tMax - tMin < 0.6) return []
  const samples = Math.max(8, Math.min(600, Math.ceil((tMax - tMin) / step)))
  const intervals: Array<[number, number]> = []
  let start: number | null = null
  /** 最后一个落在环内的采样点；区间终点必须用它，不能用第一个环外采样点 */
  let lastInside: number | null = null
  for (let i = 0; i <= samples; i++) {
    const t = tMin + ((tMax - tMin) * i) / samples
    const inside = pointInRing(ring, ox + dir[0] * t, oz + dir[1] * t)
    if (inside) {
      if (start == null) start = t
      lastInside = t
      continue
    }
    if (start != null && lastInside != null && lastInside - start > 0.35) intervals.push([start, lastInside])
    start = null
    lastInside = null
  }
  if (start != null && lastInside != null && lastInside - start > 0.35) intervals.push([start, lastInside])
  return intervals
}

/* -------------------------------------------------------------------------- */
/* 几何构建器                                                                    */
/* -------------------------------------------------------------------------- */

class RoofBuilder {
  private buckets = Object.fromEntries(ROOF_PART_KEYS.map((key) => [key, emptyBucket()])) as Record<
    RoofMaterialKey,
    Bucket
  >
  triangles = 0
  clamped = false
  /** 当前构件作用域：内部子构件统一落到该构件键 */
  private activeKey: RoofPartKey | null = null

  constructor(private readonly budget: number) {}

  /** 在构件作用域内生成几何（同类子构件合并为一个构件材质） */
  withPart(key: RoofPartKey, build: () => void): void {
    const previous = this.activeKey
    this.activeKey = key
    try {
      build()
    } finally {
      this.activeKey = previous
    }
  }

  /** 解析最终构件桶：作用域 > 显式构件键 > 历史材质族默认映射 */
  private resolveKey(key: RoofMaterialKey): RoofPartKey {
    if (this.activeKey) return this.activeKey
    return key in FAMILY_TO_PART ? FAMILY_TO_PART[key as RoofFamilyKey] : (key as RoofPartKey)
  }

  private canAfford(triangles: number): boolean {
    if (this.triangles + triangles <= this.budget) return true
    this.clamped = true
    return false
  }

  private pushTriangle(key: RoofMaterialKey, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, normal: THREE.Vector3): void {
    const bucket = this.buckets[this.resolveKey(key)]
    const base = bucket.positions.length / 3
    const faceNormal = new THREE.Vector3().crossVectors(
      new THREE.Vector3().subVectors(b, a),
      new THREE.Vector3().subVectors(c, a),
    )
    const points = faceNormal.dot(normal) < 0 ? [a, c, b] : [a, b, c]
    const n = normal.clone().normalize()
    for (const p of points) {
      bucket.positions.push(p.x, p.y, p.z)
      bucket.normals.push(normal.x, normal.y, normal.z)
      const [u, v] = planarUV(n, p)
      bucket.uvs.push(u, v)
    }
    bucket.indices.push(base, base + 1, base + 2)
    this.triangles += 1
  }

  /**
   * 平滑三角面：按顶点传入法线，自动修正绕序。
   * 旋转体、球冠与墙面凸台等曲面必须走这里，才能保证圆周方向法线连续、不出现棱面。
   */
  private pushSmoothTriangle(
    key: RoofMaterialKey,
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    na: THREE.Vector3,
    nb: THREE.Vector3,
    nc: THREE.Vector3,
    ref: THREE.Vector3,
  ): void {
    const bucket = this.buckets[this.resolveKey(key)]
    const face = new THREE.Vector3().crossVectors(
      new THREE.Vector3().subVectors(b, a),
      new THREE.Vector3().subVectors(c, a),
    )
    const flip = face.dot(ref) < 0
    const pts = flip ? [a, c, b] : [a, b, c]
    const nrm = flip ? [na, nc, nb] : [na, nb, nc]
    const base = bucket.positions.length / 3
    for (let k = 0; k < 3; k++) {
      const p = pts[k]
      const nor = nrm[k].clone().normalize()
      bucket.positions.push(p.x, p.y, p.z)
      bucket.normals.push(nor.x, nor.y, nor.z)
      const [u, v] = planarUV(nor, p)
      bucket.uvs.push(u, v)
    }
    bucket.indices.push(base, base + 1, base + 2)
    this.triangles += 1
  }

  /**
   * 旋转体（Lathe）：把 (半径, 高度) 母线轮廓绕竖直轴旋转成曲面。
   *
   * - 圆周按 `sides` 细分（默认 40 段），配合逐顶点法线，圆形轮廓平滑且没有棱面；
   * - 顶点法线取相邻母线段法线的平均值，母线折点处也是连续着色；
   * - 轮廓按从下到上给出；`caps` 控制是否补水平端盖（半径需大于 0）。
   */
  addRevolution(
    key: RoofMaterialKey,
    cx: number,
    cz: number,
    profile: ReadonlyArray<readonly [number, number]>,
    sides = 40,
    caps: { top?: boolean; bottom?: boolean } = {},
  ): void {
    const n = Math.max(8, Math.round(sides))
    const m = profile.length
    if (m < 2) return
    const capCost = (caps.bottom ? n * 2 : 0) + (caps.top ? n * 2 : 0)
    if (!this.canAfford((m - 1) * n * 2 + capCost)) return
    // 母线段法线：切线 (dr, dy) 的垂线 (dy, -dr) 指向外侧
    const segNormals: Array<[number, number]> = []
    for (let i = 0; i < m - 1; i++) {
      const dr = profile[i + 1][0] - profile[i][0]
      const dy = profile[i + 1][1] - profile[i][1]
      const len = Math.hypot(dr, dy) || 1
      segNormals.push([dy / len, -dr / len])
    }
    // 轮廓顶点法线 = 前后两段法线的平均，折点处不会出现硬边
    const vertexNormals: Array<[number, number]> = profile.map((_, i) => {
      if (i === 0) return segNormals[0]
      if (i === m - 1) return segNormals[m - 2]
      const prev = segNormals[i - 1]
      const next = segNormals[i]
      const len = Math.hypot(prev[0] + next[0], prev[1] + next[1]) || 1
      return [(prev[0] + next[0]) / len, (prev[1] + next[1]) / len]
    })
    const point = (i: number, a: number): THREE.Vector3 =>
      new THREE.Vector3(cx + Math.cos(a) * profile[i][0], profile[i][1], cz + Math.sin(a) * profile[i][0])
    const normalAt = (i: number, a: number): THREE.Vector3 => {
      const [nr, ny] = vertexNormals[i]
      return new THREE.Vector3(Math.cos(a) * nr, ny, Math.sin(a) * nr)
    }
    for (let i = 0; i < m - 1; i++) {
      for (let j = 0; j < n; j++) {
        const a0 = (j / n) * Math.PI * 2
        const a1 = ((j + 1) / n) * Math.PI * 2
        const p00 = point(i, a0)
        const p01 = point(i, a1)
        const p10 = point(i + 1, a0)
        const p11 = point(i + 1, a1)
        const n00 = normalAt(i, a0)
        const n01 = normalAt(i, a1)
        const n10 = normalAt(i + 1, a0)
        const n11 = normalAt(i + 1, a1)
        // 参考法线取该扇形中点的径向，避免折返母线处绕序判断失败
        const mid = a0 + Math.PI / n
        const ref = new THREE.Vector3(Math.cos(mid), 0, Math.sin(mid))
        this.pushSmoothTriangle(key, p00, p10, p11, n00, n10, n11, ref)
        this.pushSmoothTriangle(key, p00, p11, p01, n00, n11, n01, ref)
      }
    }
    if (caps.bottom && profile[0][0] > 1e-6) {
      this.addCap(key, circleRing(cx, cz, profile[0][0], n), profile[0][1], false)
    }
    if (caps.top && profile[m - 1][0] > 1e-6) {
      this.addCap(key, circleRing(cx, cz, profile[m - 1][0], n), profile[m - 1][1], true)
    }
  }

  /** 四边形，按期望法线自动修正绕序 */
  addQuad(key: RoofMaterialKey, points: [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3], normal: THREE.Vector3): void {
    if (!this.canAfford(2)) return
    const edgeA = new THREE.Vector3().subVectors(points[1], points[0])
    const edgeB = new THREE.Vector3().subVectors(points[2], points[0])
    const faceNormal = new THREE.Vector3().crossVectors(edgeA, edgeB)
    const ordered = faceNormal.dot(normal) < 0 ? [points[0], points[3], points[2], points[1]] : points
    const bucket = this.buckets[this.resolveKey(key)]
    const base = bucket.positions.length / 3
    const n = normal.clone().normalize()
    for (const p of ordered) {
      bucket.positions.push(p.x, p.y, p.z)
      bucket.normals.push(n.x, n.y, n.z)
      const [u, v] = planarUV(n, p)
      bucket.uvs.push(u, v)
    }
    bucket.indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
    this.triangles += 2
  }

  /**
   * 定向盒体：dir 沿边、outward 为外法线，size = [沿边, 高, 进深]。
   * tilt（弧度）让盒体绕「沿边」轴倾斜，用于倾斜百叶与光伏板。
   */
  addOrientedBox(
    key: RoofMaterialKey,
    center: THREE.Vector3,
    size: [number, number, number],
    dir: [number, number],
    outward: [number, number],
    tilt = 0,
  ): void {
    if (!this.canAfford(12)) return
    const u = new THREE.Vector3(dir[0], 0, dir[1]).normalize()
    const wFlat = new THREE.Vector3(outward[0], 0, outward[1]).normalize()
    let yAxis = Y_AXIS
    let w = wFlat
    if (tilt !== 0) {
      const c = Math.cos(tilt)
      const s = Math.sin(tilt)
      yAxis = Y_AXIS.clone().multiplyScalar(c).addScaledVector(wFlat, s)
      w = wFlat.clone().multiplyScalar(c).addScaledVector(Y_AXIS, -s)
    }
    const halfU = size[0] / 2
    const halfY = size[1] / 2
    const halfW = size[2] / 2
    const p = (su: number, sy: number, sw: number): THREE.Vector3 =>
      center.clone().addScaledVector(u, su * halfU).addScaledVector(yAxis, sy * halfY).addScaledVector(w, sw * halfW)

    const faces: Array<{ pts: [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3]; n: THREE.Vector3 }> = [
      { pts: [p(1, -1, -1), p(1, -1, 1), p(1, 1, 1), p(1, 1, -1)], n: u.clone() },
      { pts: [p(-1, -1, 1), p(-1, -1, -1), p(-1, 1, -1), p(-1, 1, 1)], n: u.clone().negate() },
      { pts: [p(-1, -1, 1), p(1, -1, 1), p(1, 1, 1), p(-1, 1, 1)], n: w.clone() },
      { pts: [p(1, -1, -1), p(-1, -1, -1), p(-1, 1, -1), p(1, 1, -1)], n: w.clone().negate() },
      { pts: [p(-1, 1, -1), p(1, 1, -1), p(1, 1, 1), p(-1, 1, 1)], n: yAxis.clone() },
      { pts: [p(-1, -1, 1), p(1, -1, 1), p(1, -1, -1), p(-1, -1, -1)], n: yAxis.clone().negate() },
    ]
    for (const face of faces) this.addQuad(key, face.pts, face.n)
  }

  /** 轴向盒体（屋面设备箱，尺寸 [x, y, z]） */
  addAxisBox(key: RoofMaterialKey, center: THREE.Vector3, size: [number, number, number]): void {
    this.addOrientedBox(key, center, size, [1, 0], [0, 1])
  }

  /** 环的外立面（竖直环带） */
  addRingWall(key: RoofMaterialKey, ring: RingXZ, y0: number, y1: number): void {
    const n = ring.length
    for (let i = 0; i < n; i++) {
      const a = ring[i]
      const b = ring[(i + 1) % n]
      const dx = b[0] - a[0]
      const dz = b[1] - a[1]
      const len = Math.hypot(dx, dz)
      if (len < 1e-9) continue
      const outward = new THREE.Vector3(dz / len, 0, -dx / len)
      this.addQuad(
        key,
        [
          new THREE.Vector3(a[0], y0, a[1]),
          new THREE.Vector3(b[0], y0, b[1]),
          new THREE.Vector3(b[0], y1, b[1]),
          new THREE.Vector3(a[0], y1, a[1]),
        ],
        outward,
      )
    }
  }

  /** 环之间的水平面 */
  addRingHorizontal(key: RoofMaterialKey, inner: RingXZ, outer: RingXZ, y: number, up: boolean): void {
    const n = Math.min(inner.length, outer.length)
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      this.addQuad(
        key,
        [
          new THREE.Vector3(outer[i][0], y, outer[i][1]),
          new THREE.Vector3(outer[j][0], y, outer[j][1]),
          new THREE.Vector3(inner[j][0], y, inner[j][1]),
          new THREE.Vector3(inner[i][0], y, inner[i][1]),
        ],
        new THREE.Vector3(0, up ? 1 : -1, 0),
      )
    }
  }

  /** 封顶：把环三角化成水平板（朝上或朝下） */
  addCap(key: RoofMaterialKey, ring: RingXZ, y: number, up: boolean): void {
    if (ring.length < 3) return
    if (!this.canAfford((ring.length - 2) * 3)) return
    const contour = ring.map(([x, z]) => new THREE.Vector2(x, z))
    // 三角化要求轮廓为逆时针；XZ 平面下逆时针与 ShapeUtils 的约定相反
    const oriented = signedAreaXZ(ring) > 0 ? contour : [...contour].reverse()
    const faces = THREE.ShapeUtils.triangulateShape(oriented, [])
    const normal = new THREE.Vector3(0, up ? 1 : -1, 0)
    for (const face of faces) {
      this.pushTriangle(
        key,
        new THREE.Vector3(oriented[face[0]].x, y, oriented[face[0]].y),
        new THREE.Vector3(oriented[face[1]].x, y, oriented[face[1]].y),
        new THREE.Vector3(oriented[face[2]].x, y, oriented[face[2]].y),
        normal,
      )
    }
  }

  /** 竖直方柱 */
  addColumn(key: RoofMaterialKey, x: number, z: number, y0: number, height: number, size: number): void {
    this.addAxisBox(key, new THREE.Vector3(x, y0 + height / 2, z), [size, height, size])
  }

  /** 竖直多棱柱（冷却塔筒身 / 风机筒身），带顶底盖 */
  addPrism(key: RoofMaterialKey, cx: number, cz: number, radius: number, y0: number, y1: number, sides = 12): void {
    const n = Math.max(3, Math.round(sides))
    const ring: RingXZ = []
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2
      ring.push([cx + Math.cos(a) * radius, cz + Math.sin(a) * radius])
    }
    this.addRingWall(key, ring, y0, y1)
    this.addCap(key, ring, y1, true)
    this.addCap(key, ring, y0, false)
  }

  /** 竖直棱台（水箱收口 / 排风筒收口 / 避雷尖）：底半径 r0、顶半径 r1 */
  addTaperPrism(
    key: RoofMaterialKey,
    cx: number,
    cz: number,
    r0: number,
    r1: number,
    y0: number,
    y1: number,
    sides = 12,
  ): void {
    const n = Math.max(3, Math.round(sides))
    const bottom: RingXZ = []
    const top: RingXZ = []
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2
      bottom.push([cx + Math.cos(a) * r0, cz + Math.sin(a) * r0])
      top.push([cx + Math.cos(a) * r1, cz + Math.sin(a) * r1])
    }
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      const mid = ((i + 0.5) / n) * Math.PI * 2
      this.addQuad(
        key,
        [
          new THREE.Vector3(bottom[i][0], y0, bottom[i][1]),
          new THREE.Vector3(bottom[j][0], y0, bottom[j][1]),
          new THREE.Vector3(top[j][0], y1, top[j][1]),
          new THREE.Vector3(top[i][0], y1, top[i][1]),
        ],
        new THREE.Vector3(Math.cos(mid), 0, Math.sin(mid)),
      )
    }
    this.addCap(key, top, y1, true)
    this.addCap(key, bottom, y0, false)
  }

  /**
   * 墙面压花圆圈：环形侧壁 + 微拱顶，用于不锈钢水箱等的面板凸起。
   * center 为圆圈贴墙面的中心，normal 为外法线。
   * 侧壁与拱顶均使用逐顶点径向法线（平滑着色），配合 24 段细分呈真正的圆形。
   */
  addBoss(key: RoofMaterialKey, center: THREE.Vector3, radius: number, depth: number, normal: THREE.Vector3, sides = 24): void {
    const n = Math.max(8, Math.round(sides))
    if (!this.canAfford(n * 3)) return
    const outward = normal.clone().normalize()
    const tangent = new THREE.Vector3().crossVectors(Y_AXIS, outward)
    if (tangent.lengthSq() < 1e-8) tangent.set(1, 0, 0)
    tangent.normalize()
    const up = new THREE.Vector3().crossVectors(outward, tangent).normalize()
    const angle = (i: number): number => (i / n) * Math.PI * 2
    const radial = (a: number): THREE.Vector3 =>
      tangent.clone().multiplyScalar(Math.cos(a)).addScaledVector(up, Math.sin(a))
    const point = (d: number, a: number): THREE.Vector3 =>
      center
        .clone()
        .addScaledVector(tangent, Math.cos(a) * radius)
        .addScaledVector(up, Math.sin(a) * radius)
        .addScaledVector(outward, d)
    const apex = center.clone().addScaledVector(outward, depth + radius * 0.16)
    for (let i = 0; i < n; i++) {
      const a0 = angle(i)
      const a1 = angle(i + 1)
      const r0 = radial(a0)
      const r1 = radial(a1)
      const mid = r0.clone().add(r1).normalize()
      const p00 = point(0, a0)
      const p01 = point(0, a1)
      const p10 = point(depth, a0)
      const p11 = point(depth, a1)
      // 环形侧壁：顶点法线沿圆周平滑过渡
      this.pushSmoothTriangle(key, p00, p10, p11, r0, r0, r1, mid)
      this.pushSmoothTriangle(key, p00, p11, p01, r0, r1, r1, mid)
      // 微拱顶：边缘法线按各自圆周角度计算，相邻扇形共享同一法线，避免出现放射状硬边
      const rim0 = r0.clone().multiplyScalar(0.55).addScaledVector(outward, 0.85).normalize()
      const rim1 = r1.clone().multiplyScalar(0.55).addScaledVector(outward, 0.85).normalize()
      this.pushSmoothTriangle(key, p10, p11, apex, rim0, rim1, outward, outward)
    }
  }

  toGeometry(key: RoofMaterialKey): THREE.BufferGeometry | null {
    const bucket = this.buckets[key]
    if (bucket.indices.length === 0) return null
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3))
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.normals, 3))
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uvs, 2))
    geometry.setIndex(bucket.indices)
    geometry.computeBoundingSphere()
    return geometry
  }

  get drawCalls(): number {
    return (Object.keys(this.buckets) as RoofMaterialKey[]).filter((key) => this.buckets[key].indices.length > 0).length
  }
}

/* -------------------------------------------------------------------------- */
/* 材质：按颜色签名共享                                                          */
/* -------------------------------------------------------------------------- */

const materialCache = new Map<string, THREE.MeshStandardMaterial>()
const MATERIAL_CACHE_LIMIT = 48

/**
 * 构件深度的屏幕空间偏移（1 = 1 个深度缓冲最小单位）。
 *
 * 屋面板只比建筑顶面高 2cm，相机拉远后两者深度分不开，会交替显示成泛白闪烁。
 * 屋面板统一相对建筑本体前移一档；其上的构件再深一档，保证压在屋面板之上。
 */
const ROOF_PART_DEPTH_BIAS: Record<RoofPartKey, number> = {
  deck: -1,
  cornice: -2,
  parapet: -2,
  crown: -2,
  penthouse: -2,
  skylight: -2,
  skylightFrame: -2,
  equipment: -2,
  solar: -2,
  silverMetal: -2,
  paintedWhite: -2,
  zonePad: -2,
  infrastructure: -2,
}

/**
 * 使用米白花岗岩的屋顶墙体构件：
 * 檐口、女儿墙、机房与设备平台统一石材，避免屋顶出现两种墙体质感。
 */
const ROOF_GRANITE_PARTS = new Set<RoofPartKey>(['cornice', 'parapet', 'penthouse', 'zonePad'])

/**
 * 按构件材质的颜色/金属度/粗糙度签名共享基础材质（贴图由场景层另行克隆补挂）。
 *
 * ★ 缓存键包含 `detailKey`：同一个颜色的屋面板在「开启/关闭砾石细节」下必须是
 *   两个不同材质实例，否则切换开关后旧材质会带着细节贴图被复用（导出供单测校验）。
 */
export function getRoofMaterial(spec: PartMaterialConfig, depthBias = 0, detailKey = 'off'): THREE.MeshStandardMaterial {
  const cacheKey = `${spec.color}|${spec.roughness}|${spec.metalness}|${depthBias}|${detailKey}`
  const hit = materialCache.get(cacheKey)
  if (hit) {
    materialCache.delete(cacheKey)
    materialCache.set(cacheKey, hit)
    return hit
  }
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color(spec.color),
    roughness: spec.roughness,
    metalness: spec.metalness,
  })
  if (depthBias !== 0) {
    material.polygonOffset = true
    material.polygonOffsetFactor = depthBias
    material.polygonOffsetUnits = depthBias
  }
  // ★ 屋面板细节：砾石 albedo + 粗糙度；用户已选贴图时只叠加粗糙度
  if (detailKey === 'roof-ballast') {
    const maps = getRoofSurfaceMaps()
    material.roughnessMap = maps.roughnessMap
    if (!spec.textureId && !spec.textureUrl) {
      material.map = maps.map
      markMaterialDetailAlbedo(material)
    }
    material.needsUpdate = true
  }
  // ★ 屋顶墙体统一米白花岗岩（檐口/女儿墙/机房/设备平台）：与屋面细节开关无关，
  //   保证所有屋顶类型观感一致；用户已选贴图时只保留花岗岩粗糙度，albedo 交给用户贴图
  if (detailKey === 'roof-granite') {
    const maps = getParapetGraniteMaps()
    material.roughnessMap = maps.roughnessMap
    if (!spec.textureId && !spec.textureUrl) {
      material.map = maps.map
      markMaterialDetailAlbedo(material)
    }
    material.needsUpdate = true
  }
  // ★ 光伏板：深蓝黑电池片 + 细银栅线，由贴图给出真实组件观感
  if (detailKey === 'roof-solar') {
    const maps = getSolarPanelMaps()
    material.roughnessMap = maps.roughnessMap
    if (!spec.textureId && !spec.textureUrl) {
      material.map = maps.map
      markMaterialDetailAlbedo(material)
    }
    material.needsUpdate = true
  }
  // ★ 银色金属件（不锈钢水箱 / 光伏支架）：拉丝贴图 + 强环境反射。
  //   粗糙度贴图会与材质 roughness 相乘，因此这里把基值设为 1，实际粗糙度由贴图给出。
  if (detailKey === 'roof-metal') {
    const maps = getBrushedMetalMaps()
    material.roughness = 1
    material.roughnessMap = maps.roughnessMap
    material.envMapIntensity = 1.4
    if (!spec.textureId && !spec.textureUrl) {
      material.map = maps.map
      markMaterialDetailAlbedo(material)
    }
    material.needsUpdate = true
  }
  // ★ 白色漆面件（冷却塔塔身 / 风机筒）：漆面有柔和高光，略提高环境反射
  if (detailKey === 'roof-painted') {
    material.roughness = Math.min(material.roughness, 0.36)
    material.envMapIntensity = 1.15
    material.needsUpdate = true
  }
  material.userData.__buildingRoofMaterial = true
  materialCache.set(cacheKey, material)
  if (materialCache.size > MATERIAL_CACHE_LIMIT) {
    const oldest = materialCache.keys().next().value
    if (oldest !== undefined) materialCache.delete(oldest)
  }
  return material
}

/* -------------------------------------------------------------------------- */
/* 距离 LOD 注册表                                                              */
/* -------------------------------------------------------------------------- */

const roofGroups = new Set<THREE.Group>()

export function updateBuildingRoofLod(camera: THREE.Camera): void {
  if (roofGroups.size === 0) return
  const cameraPos = new THREE.Vector3()
  camera.getWorldPosition(cameraPos)
  const world = new THREE.Vector3()
  for (const group of Array.from(roofGroups)) {
    if (!group.parent) {
      roofGroups.delete(group)
      continue
    }
    const center = group.userData.__reliefCenter as THREE.Vector3 | undefined
    if (!center) continue
    const limit = Number(group.userData.__reliefLodDistance) || 140
    world.copy(center).applyMatrix4(group.matrixWorld)
    group.visible = cameraPos.distanceTo(world) <= limit
  }
}

export function clearBuildingRoofRegistry(): void {
  roofGroups.clear()
}

export function disposeBuildingRoofGroup(group: THREE.Object3D | null | undefined): void {
  if (!group) return
  disposePartTextures(group)
  group.traverse((node) => {
    const mesh = node as THREE.Mesh
    if ((mesh as unknown as { isMesh?: boolean }).isMesh && mesh.geometry) mesh.geometry.dispose()
  })
  group.removeFromParent()
  if (group instanceof THREE.Group) roofGroups.delete(group)
}

export function disposeBuildingRoofMaterialCache(): void {
  for (const material of materialCache.values()) material.dispose()
  materialCache.clear()
}

/* -------------------------------------------------------------------------- */
/* 各类屋顶构件                                                                  */
/* -------------------------------------------------------------------------- */

/** 压顶板（屋面板）+ 可选挑檐线脚 */
function addDeckAndCornice(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  builder.addCap('deck', ring, 0.02, true)
  if (cfg.corniceOffset > 0.05) {
    const outer = offsetRingXZ(ring, cfg.corniceOffset)
    const y0 = -cfg.corniceThickness
    builder.withPart('cornice', () => {
      builder.addRingWall('wall', outer, y0, 0)
      builder.addRingHorizontal('wall', ring, outer, 0, true)
      builder.addRingHorizontal('wall', ring, outer, y0, false)
    })
  }
}

/** 女儿墙：外立面 + 内立面 + 压顶环带 */
function addParapet(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig, height = cfg.parapetHeight): void {
  if (height < 0.05 || cfg.parapetThickness < 0.03) return
  const half = cfg.parapetThickness / 2
  const outer = offsetRingXZ(ring, half)
  const inner = offsetRingXZ(ring, -half)
  builder.withPart('parapet', () => {
    builder.addRingWall('wall', outer, 0, height)
    builder.addRingWall('wall', [...inner].reverse(), 0, height)
    builder.addRingHorizontal('wall', inner, outer, height, true)
  })
}

/** 屋面设备：按种类细化的机组建模（确定性布置，互不重叠） */
type EquipmentKind = RoofEquipmentKind

interface EquipmentFrame {
  x: number
  z: number
  size: number
  height: number
  /** 沿正面方向的单位向量 */
  u: [number, number]
  /** 外法线单位向量 */
  w: [number, number]
}

/** 设备统一落在屋面板上（屋面板顶面约 y = 0.02） */
const EQUIP_Y = 0.02

function vec3(x: number, y: number, z: number): THREE.Vector3 {
  return new THREE.Vector3(x, y, z)
}

/** 空调机组：混凝土基础 + 分缝机柜 + 倾斜检修百叶 + 侧挂控制箱 + 顶部排风筒与防雨帽 */
function addAhu(builder: RoofBuilder, f: EquipmentFrame): void {
  const { x, z, size, u, w } = f
  const h = Math.max(1.1, f.height)
  const d = size * 0.72
  const baseY = EQUIP_Y + 0.2
  builder.addOrientedBox('wall', vec3(x, EQUIP_Y + 0.1, z), [size * 1.14, 0.2, d * 1.14], u, w)
  builder.addOrientedBox('metal', vec3(x, baseY + h / 2, z), [size, h, d], u, w)
  // 顶部压边，避免整块平板顶面
  builder.addOrientedBox('metal', vec3(x, baseY + h + 0.05, z), [size * 1.04, 0.1, d * 1.04], u, w)

  // 外侧面板分缝
  for (const t of [-0.36, 0.02, 0.4]) {
    builder.addOrientedBox(
      'metal',
      vec3(
        x + u[0] * size * t + w[0] * (d / 2 + 0.015),
        baseY + h * 0.52,
        z + u[1] * size * t + w[1] * (d / 2 + 0.015),
      ),
      [0.05, h * 0.84, 0.03],
      u,
      w,
    )
  }

  // 外侧检修百叶：倾斜叶片
  const slats = Math.max(3, Math.min(10, Math.round(h / 0.3)))
  const lx = x + w[0] * (d / 2 + 0.05)
  const lz = z + w[1] * (d / 2 + 0.05)
  for (let i = 0; i < slats; i++) {
    const y = EQUIP_Y + 0.34 + ((h - 0.36) * (i + 0.5)) / slats
    builder.addOrientedBox('metal', vec3(lx, y, lz), [size * 0.82, 0.04, 0.11], u, w, 0.5)
  }

  // 侧挂控制箱：贴住机身侧面，不留悬空缝
  builder.addOrientedBox(
    'metal',
    vec3(x + u[0] * (size / 2 + 0.05), baseY + h * 0.86, z + u[1] * (size / 2 + 0.05)),
    [0.16, 0.44, 0.3],
    u,
    w,
  )

  // 顶部排风筒（收口）+ 防雨帽
  const sx = x - u[0] * size * 0.26
  const sz = z - u[1] * size * 0.26
  const stackY = baseY + h + 0.1
  const stackH = Math.max(0.5, h * 0.26)
  builder.addTaperPrism('metal', sx, sz, size * 0.16, size * 0.13, stackY, stackY + stackH, 8)
  builder.addTaperPrism('metal', sx, sz, size * 0.13, size * 0.23, stackY + stackH, stackY + stackH + 0.1, 8)

  // 第二排风筒：双风机机组常见布局
  const sx2 = x + u[0] * size * 0.27
  const sz2 = z + u[1] * size * 0.27
  const stackH2 = stackH * 0.72
  builder.addTaperPrism('metal', sx2, sz2, size * 0.11, size * 0.09, stackY, stackY + stackH2, 8)
  builder.addTaperPrism('metal', sx2, sz2, size * 0.09, size * 0.15, stackY + stackH2, stackY + stackH2 + 0.08, 8)

  // 四角减振垫脚
  for (const su of [-1, 1]) {
    for (const sw of [-1, 1]) {
      builder.addOrientedBox(
        'metal',
        vec3(
          x + u[0] * size * 0.46 * su + w[0] * d * 0.46 * sw,
          EQUIP_Y + 0.035,
          z + u[1] * size * 0.46 * su + w[1] * d * 0.46 * sw,
        ),
        [0.18, 0.07, 0.18],
        u,
        w,
      )
    }
  }

  // 端面检修门：门扇贴面安装 + 把手 + 上下铰链
  const doorH = h * 0.62
  const doorY = baseY + h * 0.42
  const doorU = size / 2 + 0.025
  builder.addOrientedBox('metal', vec3(x + u[0] * doorU, doorY, z + u[1] * doorU), [0.05, doorH, d * 0.56], u, w)
  builder.addOrientedBox(
    'metal',
    vec3(x + u[0] * (doorU + 0.035), doorY, z + u[1] * (doorU + 0.035)),
    [0.03, 0.05, 0.18],
    u,
    w,
  )
  for (const dy of [-0.32, 0.32]) {
    builder.addOrientedBox(
      'metal',
      vec3(x + u[0] * (doorU + 0.025), doorY + doorH * dy, z + u[1] * (doorU + 0.025)),
      [0.03, 0.12, 0.05],
      u,
      w,
    )
  }

  // 冷凝水排水管：立管从机身底部落到屋面，再由落地弯头排出
  const drainX = x - u[0] * (size / 2 + 0.08)
  const drainZ = z - u[1] * (size / 2 + 0.08)
  const drainBottom = EQUIP_Y + 0.12
  const drainH = Math.max(0.3, baseY + h * 0.55 - drainBottom)
  builder.addOrientedBox('metal', vec3(drainX, drainBottom + drainH / 2, drainZ), [0.06, drainH, 0.06], u, w)
  builder.addOrientedBox('metal', vec3(drainX + w[0] * 0.18, EQUIP_Y + 0.09, drainZ + w[1] * 0.18), [0.06, 0.06, 0.36], u, w)
}

/**
 * 冷却塔：白色漆面圆形塔身 + 底部进风百叶 + 支腿 + 顶部风机筒与风机。
 *
 * 塔身用旋转体生成，圆周 24 段并逐顶点平滑法线，圆形轮廓无棱面；
 * 竖向板缝、百叶片与顶部法兰分别用回转薄环 / 薄板叠加，避免与塔身曲面穿插。
 */
function addCoolingTower(builder: RoofBuilder, f: EquipmentFrame): void {
  const { x, z, size, u, w } = f
  const bodyH = Math.max(1.2, f.height * 0.82)
  const r = size * 0.44
  const padH = 0.16
  builder.addOrientedBox('wall', vec3(x, EQUIP_Y + padH / 2, z), [size * 1.12, padH, size * 1.12], u, w)
  const padTop = EQUIP_Y + padH

  // 支腿：四根向内收的钢支腿，托住塔身
  const legH = Math.max(0.3, bodyH * 0.14)
  const shellBottom = padTop + legH
  builder.withPart('infrastructure', () => {
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      builder.addOrientedBox(
        'metal',
        vec3(x + ca * r * 0.86, padTop + legH / 2, z + sa * r * 0.86),
        [0.09, legH, 0.09],
        [-sa, ca],
        [ca, sa],
        -0.22,
      )
    }
    // 支腿之间的水平拉杆，形成底部的环形桁架
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      builder.addOrientedBox(
        'metal',
        vec3(x + ca * r * 0.86, padTop + legH * 0.35, z + sa * r * 0.86),
        [r * 1.2, 0.05, 0.05],
        [-sa, ca],
        [ca, sa],
      )
    }
    // 支腿底部加强环梁
    builder.addRevolution('metal', x, z, [
      [r * 0.76, padTop + 0.02],
      [r * 0.76, padTop + 0.09],
    ], 24)
  })

  const louverH = bodyH * 0.28
  const louverTop = shellBottom + louverH
  const shellTop = shellBottom + bodyH
  const ductR = r * 0.62
  const ductH = Math.max(0.28, bodyH * 0.15)
  const ductTop = shellTop + ductH
  const yBarrel = shellBottom + bodyH * 0.74
  const yShoulder0 = shellBottom + bodyH * 0.8
  const yShoulder1 = shellBottom + bodyH * 0.88
  const yShoulder2 = shellBottom + bodyH * 0.95

  builder.withPart('paintedWhite', () => {
    // 进风段内筒：挡住塔内视线，底口封板
    builder.addRevolution('metal', x, z, [
      [r * 0.9, shellBottom],
      [r * 0.9, louverTop],
    ], 20, { bottom: true })
    // 进风段顶部环形台肩，封闭内筒与塔身之间的缝隙
    builder.addRingHorizontal('metal', circleRing(x, z, r * 0.9, 20), circleRing(x, z, r, 20), louverTop, true)

    // 塔身：直筒 → 圆角收肩 → 风机筒，一次旋转成型
    builder.addRevolution('metal', x, z, [
      [r, louverTop],
      [r, yBarrel],
      [r * 0.99, yShoulder0],
      [r * 0.9, yShoulder1],
      [ductR * 1.12, yShoulder2],
      [ductR, shellTop],
      [ductR, ductTop],
    ], 24)

    // 顶部法兰圈：风机筒外翻包边
    builder.addRevolution('metal', x, z, [
      [ductR, ductTop - 0.05],
      [ductR * 1.08, ductTop - 0.035],
      [ductR * 1.08, ductTop],
      [ductR * 0.96, ductTop + 0.02],
    ], 24)

    // 进风百叶：一圈向内下斜的薄叶片，叶间留缝形成进风带
    const slats = 4
    for (let i = 0; i < slats; i++) {
      const y0 = shellBottom + 0.04 + ((louverH - 0.1) * i) / slats
      builder.addRevolution('metal', x, z, [
        [r * 0.99, y0],
        [r * 0.9, y0 + 0.04],
      ], 20)
    }
    // 百叶带竖向分隔杆：立在塔身外表面之外，不与筒壁穿插
    const mullions = 8
    for (let i = 0; i < mullions; i++) {
      const a = (i / mullions) * Math.PI * 2 + Math.PI / mullions
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      builder.addOrientedBox(
        'metal',
        vec3(x + ca * (r * 0.98 + 0.02), shellBottom + louverH / 2, z + sa * (r * 0.98 + 0.02)),
        [0.06, louverH, 0.05],
        [-sa, ca],
        [ca, sa],
      )
    }

    // 塔身竖向板缝：贴在直筒段外表面（半径恒定），上下不越过曲面收肩
    const seams = 10
    const seamH = yBarrel - louverTop - 0.04
    for (let i = 0; i < seams; i++) {
      const a = (i / seams) * Math.PI * 2
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      builder.addOrientedBox(
        'metal',
        vec3(x + ca * (r + 0.012), louverTop + 0.02 + seamH / 2, z + sa * (r + 0.012)),
        [0.05, seamH, 0.024],
        [-sa, ca],
        [ca, sa],
      )
    }

    // 顶部轴流风机：轮毂 + 五片倾斜叶片
    const yFan = shellTop + ductH * 0.5
    builder.addPrism('metal', x, z, ductR * 0.2, yFan - 0.04, yFan + 0.04, 12)
    const bladeW = ductR * 0.42
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2 + 0.35
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      builder.addOrientedBox(
        'metal',
        vec3(x + ca * ductR * 0.52, yFan, z + sa * ductR * 0.52),
        [ductR * 0.66, 0.03, bladeW],
        [ca, sa],
        [-sa, ca],
        0.38,
      )
    }
  })

  // 风机筒顶部护网：两根交叉扁钢
  const guardY = ductTop + 0.05
  builder.withPart('silverMetal', () => {
    builder.addOrientedBox('metal', vec3(x, guardY, z), [ductR * 2.02, 0.03, 0.04], [1, 0], [0, 1])
    builder.addOrientedBox('metal', vec3(x, guardY, z), [ductR * 2.02, 0.03, 0.04], [0, 1], [1, 0])
  })
}

/**
 * 屋顶风机：无动力旋转风帽（不锈钢方形底座 + 圆形转接筒 + 竖向叶片风轮 + 浅穹顶）。
 *
 * 转接筒、箍带、风轮底环与穹顶都由旋转体生成，圆周 24 段并逐顶点平滑法线，
 * 圆形是真圆；叶片是带迎风角、上收下张的扭曲薄板，正反两面与两侧板边都有面，
 * 近距离查看不会漏面，轮廓也更接近真实风帽的裙摆。
 */
function addRoofFan(builder: RoofBuilder, f: EquipmentFrame): void {
  const { x, z, size, u, w } = f
  const s = size * 0.86
  const plateH = 0.1
  const plateTop = EQUIP_Y + plateH
  const neckR = s * 0.3
  const transH = 0.17
  const transTop = plateTop + transH
  const neckTop = transTop + 0.22
  const R = s * 0.47
  const vaneH = Math.max(0.4, Math.min(R * 0.55, f.height * 0.3))
  const cageBottom = neckTop + 0.04
  const cageTop = cageBottom + vaneH
  const domeH = R * 0.24
  const seg = 24

  // 风帽整体为不锈钢拉丝面：银色金属件统一挂拉丝贴图并提高环境反射
  builder.withPart('silverMetal', () => {
    // 方形底座：薄钢板 + 上折边
    builder.addOrientedBox('metal', vec3(x, EQUIP_Y + plateH / 2, z), [s, plateH, s], u, w)
    builder.addOrientedBox('metal', vec3(x, plateTop + 0.012, z), [s * 0.9, 0.024, s * 0.9], u, w)
    // 方形口到圆形的折板过渡：24 段，沿方角方向折起
    const sqHalf = s * 0.42
    const transitionSlope = (sqHalf - neckR) / transH
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2
      const a1 = ((i + 1) / seg) * Math.PI * 2
      const mid = (a0 + a1) / 2
      const squareAt = (a: number): THREE.Vector3 => {
        const c = Math.cos(a)
        const si = Math.sin(a)
        const t = sqHalf / Math.max(Math.abs(c), Math.abs(si))
        return vec3(x + c * t, plateTop + 0.024, z + si * t)
      }
      const circleAt = (a: number): THREE.Vector3 =>
        vec3(x + Math.cos(a) * neckR, transTop, z + Math.sin(a) * neckR)
      builder.addQuad(
        'metal',
        [squareAt(a0), squareAt(a1), circleAt(a1), circleAt(a0)],
        new THREE.Vector3(Math.cos(mid), transitionSlope, Math.sin(mid)).normalize(),
      )
    }
    // 圆形颈筒：底部法兰圈 + 筒身 + 顶部箍带
    builder.addRevolution('metal', x, z, [
      [neckR * 1.1, transTop - 0.02],
      [neckR * 1.1, transTop + 0.02],
      [neckR, transTop + 0.05],
      [neckR, cageBottom],
    ], seg)
    builder.addRevolution('metal', x, z, [
      [neckR * 1.07, neckTop - 0.05],
      [neckR * 1.07, neckTop - 0.015],
    ], seg)

    // 风轮底盘：颈筒到叶片环的环形底板（从下方看是封底的）
    builder.addRingHorizontal(
      'metal',
      circleRing(x, z, neckR, seg),
      circleRing(x, z, R * 1.16, seg),
      cageBottom,
      false,
    )
    // 底环与顶环：收住叶片两端，形成风帽的上下箍
    builder.addRevolution('metal', x, z, [
      [R * 1.16, cageBottom - 0.02],
      [R * 1.16, cageBottom + 0.035],
    ], seg)
    builder.addRevolution('metal', x, z, [
      [R * 1.02, cageTop - 0.03],
      [R * 1.02, cageTop + 0.02],
    ], seg)

    // 风轮叶片：20 片竖向薄板，带迎风角与轻微扭转，底张顶收
    const vanes = 20
    const pitch = 0.6
    const halfChord = ((Math.PI * 2 * R) / vanes) * 0.33
    const halfThick = 0.014
    const vanePoint = (a: number, vaneT: number, cu: number, side: number): THREE.Vector3 => {
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      const tx = -sa
      const tz = ca
      const twist = pitch + 0.16 * vaneT
      const dx = tx * Math.cos(twist) + ca * Math.sin(twist)
      const dz = tz * Math.cos(twist) + sa * Math.sin(twist)
      const rr = R * (1.04 - 0.07 * vaneT) + side * halfThick
      return vec3(x + ca * rr + dx * cu, cageBottom + vaneH * vaneT, z + sa * rr + dz * cu)
    }
    const vaneNormal = (a: number, vaneT: number): THREE.Vector3 => {
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      const tx = -sa
      const tz = ca
      const twist = pitch + 0.16 * vaneT
      const dx = tx * Math.cos(twist) + ca * Math.sin(twist)
      const dz = tz * Math.cos(twist) + sa * Math.sin(twist)
      // 水平法线 = cross(Y, 弦向)
      return new THREE.Vector3(dz, 0, -dx)
    }
    const chordNormal = (a: number, vaneT: number, sign: number): THREE.Vector3 => {
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      const twist = pitch + 0.16 * vaneT
      const dx = -sa * Math.cos(twist) + ca * Math.sin(twist)
      const dz = ca * Math.cos(twist) + sa * Math.sin(twist)
      return new THREE.Vector3(dx * sign, 0, dz * sign)
    }
    for (let v = 0; v < vanes; v++) {
      const a = (v / vanes) * Math.PI * 2
      for (let i = 0; i < 2; i++) {
        const t0 = i / 2
        const t1 = (i + 1) / 2
        // 正面 / 背面
        for (const side of [1, -1]) {
          builder.addQuad(
            'metal',
            [
              vanePoint(a, t0, -halfChord, side),
              vanePoint(a, t0, halfChord, side),
              vanePoint(a, t1, halfChord, side),
              vanePoint(a, t1, -halfChord, side),
            ],
            vaneNormal(a, (t0 + t1) / 2).multiplyScalar(side),
          )
        }
        // 两侧板边：给出板厚，避免叶片像纸片
        for (const cu of [-halfChord, halfChord]) {
          builder.addQuad(
            'metal',
            [
              vanePoint(a, t0, cu, 1),
              vanePoint(a, t0, cu, -1),
              vanePoint(a, t1, cu, -1),
              vanePoint(a, t1, cu, 1),
            ],
            chordNormal(a, (t0 + t1) / 2, cu > 0 ? 1 : -1),
          )
        }
      }
    }

    // 穹顶盖：帽檐外扩到叶片之外，形成风帽的压顶轮廓
    builder.addRevolution('metal', x, z, [
      [R * 1.16, cageTop - 0.04],
      [R * 1.16, cageTop + 0.02],
      [R * 1.06, cageTop + 0.07],
      [R * 0.82, cageTop + 0.13],
      [R * 0.55, cageTop + 0.18],
      [R * 0.28, cageTop + domeH],
      [R * 0.13, cageTop + domeH + 0.02],
    ], seg)
    // 顶部轴承帽 + 小圆球顶饰
    builder.addPrism('metal', x, z, R * 0.13, cageTop + domeH + 0.02, cageTop + domeH + 0.06, 16)
    builder.addRevolution('metal', x, z, [
      [R * 0.095, cageTop + domeH + 0.06],
      [R * 0.075, cageTop + domeH + 0.085],
      [R * 0.035, cageTop + domeH + 0.105],
    ], 16, { top: true })
  })
}

/** 管道组：双管 + 法兰 + 管卡支架 + 端部立管与防雨帽 */
function addDuctRun(builder: RoofBuilder, f: EquipmentFrame, halfLen: number): void {
  const { x, z, size, u, w } = f
  const y = Math.max(0.3, f.height * 0.22)
  const pipe = Math.max(0.14, size * 0.1)
  for (const k of [-1, 1]) {
    const off = k * Math.max(0.28, size * 0.19)
    builder.addOrientedBox(
      'metal',
      vec3(x + w[0] * off, y, z + w[1] * off),
      [halfLen * 2, pipe * 2, pipe * 2],
      u,
      w,
    )
    // 法兰
    for (const t of [-0.52, 0.52]) {
      builder.addOrientedBox(
        'metal',
        vec3(x + u[0] * halfLen * t + w[0] * off, y, z + u[1] * halfLen * t + w[1] * off),
        [0.06, pipe * 2.6, pipe * 2.6],
        u,
        w,
      )
    }
  }
  // 管卡支架
  for (const t of [-0.62, 0, 0.62]) {
    builder.addOrientedBox(
      'metal',
      vec3(x + u[0] * halfLen * t, y / 2, z + u[1] * halfLen * t),
      [0.1, y, Math.max(0.4, size * 0.6)],
      u,
      w,
    )
  }
  // 端部立管 + 防雨帽
  const ex = x + u[0] * halfLen
  const ez = z + u[1] * halfLen
  const riserH = Math.max(0.5, y + 0.6)
  builder.addOrientedBox('metal', vec3(ex, y + riserH / 2, ez), [pipe * 2.2, riserH, pipe * 2.2], u, w)
  builder.addOrientedBox('metal', vec3(ex, y + riserH + 0.04, ez), [pipe * 3.0, 0.08, pipe * 3.0], u, w)
  // 管道加强环 + 立管阀门手柄
  for (const k of [-1, 1]) {
    const off = k * Math.max(0.28, size * 0.19)
    for (const t of [-0.12, 0.12]) {
      builder.addOrientedBox(
        'metal',
        vec3(x + u[0] * halfLen * t + w[0] * off, y, z + u[1] * halfLen * t + w[1] * off),
        [0.05, pipe * 2.3, pipe * 2.3],
        u,
        w,
      )
    }
  }
  builder.addOrientedBox('metal', vec3(ex, y + riserH * 0.55, ez), [0.05, 0.05, pipe * 3.4], u, w)
}

/** 太阳能板阵列：银色铝支架 + 带银色边框的深色光伏组件 */
function addSolarArray(builder: RoofBuilder, f: EquipmentFrame): void {
  const { x, z, size, u, w } = f
  const cols = 3
  const rows = 2
  const tilt = 0.42
  const panelU = (size / cols) * 0.94
  const panelD = size * 0.46
  const c = Math.cos(tilt)
  const s = Math.sin(tilt)

  // 支架（银色阳极氧化铝）：纵向滑轨 + 横向立柱
  builder.withPart('silverMetal', () => {
    for (const k of [-1, 1]) {
      builder.addOrientedBox(
        'metal',
        vec3(x + w[0] * k * size * 0.24, EQUIP_Y + 0.09, z + w[1] * k * size * 0.24),
        [size * 1.02, 0.12, 0.14],
        u,
        w,
      )
    }
    for (const cu of [-0.32, 0, 0.32]) {
      builder.addOrientedBox(
        'metal',
        vec3(x + u[0] * size * cu, EQUIP_Y + 0.28, z + u[1] * size * cu),
        [0.1, 0.44, size * 0.56],
        u,
        w,
      )
    }
  })

  // 光伏板：2 排 3 列，向正面方向倾斜；银色边框略大于深色玻璃面
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      const offU = (col - (cols - 1) / 2) * (size / cols)
      const offW = (r - (rows - 1) / 2) * size * 0.52
      const cx = x + u[0] * offU + w[0] * offW
      const cz = z + u[1] * offU + w[1] * offW
      const cy = EQUIP_Y + 0.58
      builder.withPart('silverMetal', () => {
        builder.addOrientedBox('metal', vec3(cx, cy, cz), [panelU * 1.06, 0.05, panelD * 1.06], u, w, tilt)
      })
      // 玻璃面沿板面法线抬起，压在银色边框之上
      const lift = 0.055
      builder.addOrientedBox(
        'glass',
        vec3(cx + w[0] * s * lift, cy + c * lift, cz + w[1] * s * lift),
        [panelU * 0.97, 0.06, panelD * 0.97],
        u,
        w,
        tilt,
      )
    }
  }
}

/** 水箱：混凝土基础 + 槽钢底架 + 银色不锈钢长方体箱体（面板压花圆圈）+ 检修梯与管口 */
function addWaterTank(builder: RoofBuilder, f: EquipmentFrame): void {
  const { x, z, size, u, w } = f
  const bodyW = size
  const bodyD = size * 0.66
  const bodyH = Math.max(1.8, f.height * 0.9)
  // 混凝土基础
  builder.addOrientedBox('wall', vec3(x, EQUIP_Y + 0.1, z), [bodyW * 1.16, 0.2, bodyD * 1.16], u, w)
  const base = EQUIP_Y + 0.2
  // 槽钢底架：沿四边一圈，托住箱体
  builder.withPart('infrastructure', () => {
    for (const k of [-1, 1]) {
      builder.addOrientedBox(
        'metal',
        vec3(x + w[0] * k * bodyD * 0.5, base + 0.07, z + w[1] * k * bodyD * 0.5),
        [bodyW * 1.02, 0.14, 0.1],
        u,
        w,
      )
      builder.addOrientedBox(
        'metal',
        vec3(x + u[0] * k * bodyW * 0.5, base + 0.07, z + u[1] * k * bodyW * 0.5),
        [0.1, 0.14, bodyD * 1.02],
        u,
        w,
      )
    }
  })
  const bottom = base + 0.14
  const top = bottom + bodyH
  const rows = 3
  const panelH = bodyH / rows

  // 不锈钢箱体：银灰色板材 + 每个面板中心的压花圆圈
  builder.withPart('silverMetal', () => {
    builder.addOrientedBox('metal', vec3(x, bottom + bodyH / 2, z), [bodyW, bodyH, bodyD], u, w)
    // 顶部包边
    for (const k of [-1, 1]) {
      builder.addOrientedBox('metal', vec3(x + w[0] * k * bodyD * 0.5, top - 0.03, z + w[1] * k * bodyD * 0.5), [bodyW, 0.06, 0.06], u, w)
      builder.addOrientedBox('metal', vec3(x + u[0] * k * bodyW * 0.5, top - 0.03, z + u[1] * k * bodyW * 0.5), [0.06, 0.06, bodyD], u, w)
    }
    // 四个立面按「3 行 × 若干列」铺压花圆圈，列数保证面板接近正方形
    const faces: Array<{ nx: number; nz: number; span: number; offset: number; ax: number; az: number; outlets: boolean }> = []
    for (const side of [-1, 1]) {
      faces.push({ nx: w[0] * side, nz: w[1] * side, span: bodyW, offset: bodyD / 2, ax: u[0], az: u[1], outlets: side === 1 })
      faces.push({ nx: u[0] * side, nz: u[1] * side, span: bodyD, offset: bodyW / 2, ax: w[0], az: w[1], outlets: false })
    }
    for (const face of faces) {
      // 列数上限 4：水箱再大也保持照片里每个面板一个压花圆圈的比例，同时控制三角面
      const cols = Math.min(4, Math.max(1, Math.round(face.span / panelH)))
      const panelW = face.span / cols
      const radius = Math.min(panelW, panelH) * 0.33
      const depth = 0.05 + radius * 0.06
      // 出水口占用正面底排靠边的两列：该处改放管嘴，不再生成压花圆圈，避免两者互相穿插
      const outletCols = new Set<number>()
      if (face.outlets) {
        for (const ratio of [-0.3, 0.3]) {
          let best = 0
          let bestDist = Infinity
          for (let c = 0; c < cols; c++) {
            const d = Math.abs(-face.span / 2 + (c + 0.5) * panelW - ratio * bodyW)
            if (d < bestDist) {
              bestDist = d
              best = c
            }
          }
          outletCols.add(best)
        }
      }
      const faceNormal = new THREE.Vector3(face.nx, 0, face.nz)
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const off = -face.span / 2 + (c + 0.5) * panelW
          const px = x + face.ax * off + face.nx * face.offset
          const pz = z + face.az * off + face.nz * face.offset
          const py = bottom + (r + 0.5) * panelH
          if (r === 0 && outletCols.has(c)) {
            builder.addBoss('metal', vec3(px, py, pz), 0.11, 0.22, faceNormal, 16)
          } else {
            builder.addBoss('metal', vec3(px, py, pz), radius, depth, faceNormal)
          }
        }
      }
    }
    // 检修梯：双立杆 + 踏棍，贴着背面
    const lz0 = -bodyD / 2 - 0.03
    for (const k of [-1, 1]) {
      const off = k * 0.2
      builder.addOrientedBox(
        'metal',
        vec3(x + u[0] * off + w[0] * lz0, bottom + bodyH * 0.45, z + u[1] * off + w[1] * lz0),
        [0.04, bodyH * 0.86, 0.04],
        u,
        w,
      )
    }
    for (let i = 0; i < 6; i++) {
      builder.addOrientedBox(
        'metal',
        vec3(x + w[0] * lz0, bottom + 0.2 + ((bodyH - 0.4) * i) / 5, z + w[1] * lz0),
        [0.44, 0.035, 0.035],
        u,
        w,
      )
    }
    // 顶部人孔 + 进水管
    builder.addOrientedBox('metal', vec3(x - u[0] * bodyW * 0.28, top + 0.04, z - u[1] * bodyW * 0.28), [0.6, 0.08, 0.5], u, w)
    const inletX = x + u[0] * bodyW * 0.3
    const inletZ = z + u[1] * bodyW * 0.3
    builder.addPrism('metal', inletX, inletZ, 0.09, top, top + 0.3, 8)
    builder.addPrism('metal', inletX, inletZ, 0.12, top + 0.3, top + 0.34, 8)
  })
}

/** 天线杆：配重底座 + 细杆 + 横臂 + 三面扇区天线 + 避雷尖 */
function addAntennaMast(builder: RoofBuilder, f: EquipmentFrame): void {
  const { x, z, size, u, w } = f
  const h = Math.max(2.6, f.height * 1.35)
  const pad = Math.max(0.7, size * 0.42)
  builder.addOrientedBox('wall', vec3(x, EQUIP_Y + 0.12, z), [pad, 0.24, pad], u, w)
  const base = EQUIP_Y + 0.24
  const r = Math.max(0.07, size * 0.055)
  builder.addPrism('metal', x, z, r, base, base + h, 6)
  // 横臂
  for (const t of [0.56, 0.76]) {
    builder.addOrientedBox('metal', vec3(x, base + h * t, z), [Math.max(0.6, size * 0.52), 0.05, 0.05], u, w)
  }
  // 扇区天线：贴杆安装，避免与杆身之间留空
  const ar = Math.max(0.1, size * 0.09)
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.6
    const ca = Math.cos(a)
    const sa = Math.sin(a)
    builder.addOrientedBox(
      'metal',
      vec3(x + ca * ar, base + h * 0.68, z + sa * ar),
      [0.24, 0.55, 0.06],
      [-sa, ca],
      [ca, sa],
    )
  }
  // 避雷尖
  builder.addTaperPrism('metal', x, z, 0.04, 0.006, base + h, base + h + Math.max(0.35, h * 0.12), 4)
  // 杆底设备柜落在屋面上 + 顶盖 + 馈线管
  const cabinetX = x + u[0] * Math.max(0.5, size * 0.4)
  const cabinetZ = z + u[1] * Math.max(0.5, size * 0.4)
  const cabinetH = 0.85
  const cabinetBottom = EQUIP_Y + 0.02
  const cabinetTop = cabinetBottom + cabinetH
  builder.addOrientedBox('metal', vec3(cabinetX, cabinetBottom + cabinetH / 2, cabinetZ), [0.5, cabinetH, 0.36], u, w)
  builder.addOrientedBox('metal', vec3(cabinetX, cabinetTop + 0.025, cabinetZ), [0.54, 0.05, 0.4], u, w)
  builder.addColumn('metal', x + u[0] * Math.max(0.28, size * 0.22), z + u[1] * Math.max(0.28, size * 0.22), base, h * 0.42, 0.05)
}

/** 屋面分区平台：贴合轮廓的分层薄板 + 边缘矮挡边 */
function addZonePad(
  builder: RoofBuilder,
  ring: RingXZ,
  frame: NonNullable<ReturnType<typeof faceFrameXZ>>,
  d0: number,
  d1: number,
  plateKey: RoofMaterialKey,
  withFrontCurb: boolean,
): void {
  const depth = d1 - d0
  if (depth < 1.0) return
  const u = frame.dir
  const w = frame.outward
  const half = ringPerimeter(ring) * 0.5 + 4
  const strips = Math.max(1, Math.ceil(depth / 1.6))
  const strip = depth / strips

  for (let i = 0; i < strips; i++) {
    const d = d0 + strip * (i + 0.5)
    const ox = frame.mid[0] - w[0] * d
    const oz = frame.mid[1] - w[1] * d
    for (const [t0, t1] of clipLineToRing(ring, ox, oz, u, -half, half)) {
      const len = t1 - t0
      if (len < 0.9) continue
      const tc = (t0 + t1) / 2
      builder.addOrientedBox(
        plateKey,
        vec3(ox + u[0] * tc, EQUIP_Y + 0.01, oz + u[1] * tc),
        [len, 0.04, strip * 0.96],
        u,
        w,
      )
      // 行端挡边，随轮廓形成阶梯边
      for (const t of [t0 + 0.06, t1 - 0.06]) {
        builder.addOrientedBox(
          'metal',
          vec3(ox + u[0] * t, EQUIP_Y + 0.09, oz + u[1] * t),
          [0.1, 0.16, strip * 0.96],
          u,
          w,
        )
      }
    }
  }

  // 分区边界矮挡边（前后各一道，避免与相邻分区重复绘制）
  const curbAt = (d: number): void => {
    const ox = frame.mid[0] - w[0] * d
    const oz = frame.mid[1] - w[1] * d
    for (const [t0, t1] of clipLineToRing(ring, ox, oz, u, -half, half)) {
      const len = t1 - t0
      if (len < 0.9) continue
      const tc = (t0 + t1) / 2
      builder.addOrientedBox('metal', vec3(ox + u[0] * tc, EQUIP_Y + 0.09, oz + u[1] * tc), [len, 0.16, 0.1], u, w)
    }
  }
  if (withFrontCurb) curbAt(d0 + 0.05)
  curbAt(d1 - 0.05)
}

/**
 * 单台设备的独立平台：面板 + 四周金属收边。
 * 用于无法确定正面、无法按分区铺设整片平台的手动放置场景。
 */
function addPlacedPad(
  builder: RoofBuilder,
  x: number,
  z: number,
  side: number,
  u: [number, number],
  w: [number, number],
): void {
  const half = side / 2
  builder.addOrientedBox('wall', vec3(x, EQUIP_Y + 0.02, z), [side, 0.04, side], u, w)
  const y = EQUIP_Y + 0.1
  const rim = 0.08
  builder.addOrientedBox('metal', vec3(x + u[0] * (half - rim / 2), y, z + u[1] * (half - rim / 2)), [rim, 0.16, side], u, w)
  builder.addOrientedBox('metal', vec3(x - u[0] * (half - rim / 2), y, z - u[1] * (half - rim / 2)), [rim, 0.16, side], u, w)
  builder.addOrientedBox('metal', vec3(x + w[0] * (half - rim / 2), y, z + w[1] * (half - rim / 2)), [side, 0.16, rim], u, w)
  builder.addOrientedBox('metal', vec3(x - w[0] * (half - rim / 2), y, z - w[1] * (half - rim / 2)), [side, 0.16, rim], u, w)
}

/**
 * 屋面设备：按分区确定性布置（正面通道之后依次为设备区与光伏区），
 * 分区平台只为实际用到的类型铺设，设备之间做最小间距避让。
 */
function addEquipment(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  const count = Math.round(cfg.equipmentCount)
  if (count <= 0) return
  const bounds = ringBoundsXZ(ring)
  const rand = mulberry32(cfg.seed * 977 + 13)
  const margin = Math.max(cfg.equipmentSize * 0.7, 0.8)
  const innerRing = offsetRingXZ(ring, -margin * 0.6)
  const spanX = bounds.maxX - bounds.minX
  const spanZ = bounds.maxZ - bounds.minZ

  const frontIndex = resolveFrontFaceIndex(ring, cfg.frontFace)
  const frame = frontIndex == null ? null : faceFrameXZ(ring, frontIndex)
  const u: [number, number] = frame ? frame.dir : [1, 0]
  const w: [number, number] = frame ? frame.outward : [0, 1]
  const mid = frame ? frame.mid : null

  // 分区：正面留通道，其后按「设备区 → 光伏区」沿进深方向切分
  interface Zone {
    kind: 'mech' | 'solar'
    d0: number
    d1: number
  }
  const zones: Zone[] = []
  if (frame && mid && Math.min(spanX, spanZ) >= 5.5) {
    let maxDepth = 0
    for (const [x, z] of ring) {
      const d = -((x - mid[0]) * w[0] + (z - mid[1]) * w[1])
      if (d > maxDepth) maxDepth = d
    }
    const access = Math.max(0.9, cfg.parapetThickness + 0.75) + 1.25
    const rear = maxDepth - 0.45
    const usable = rear - access
    if (usable > 3.4) {
      // 设备数够多且光伏配额不为 0 时才拆「设备区 / 光伏区」
      if (count >= 3 && cfg.solarZoneQuota > 0.01) {
        const split = access + usable * Math.min(0.85, Math.max(0.3, cfg.mechZoneRatio))
        zones.push({ kind: 'mech', d0: access, d1: split })
        zones.push({ kind: 'solar', d0: split, d1: rear })
      } else {
        zones.push({ kind: 'mech', d0: access, d1: rear })
      }
    }
  }
  const allowSolar = zones.some((zn) => zn.kind === 'solar')

  // 按分区配额确定类型：光伏区只放光伏板，设备区混合机组（数量够时含一根天线杆）
  const plans: Array<{ zone: 'mech' | 'solar'; target: number }> = []
  if (allowSolar && count >= 3) {
    const quota = Math.min(0.8, Math.max(0, cfg.solarZoneQuota))
    const solarTarget = Math.min(count - 1, Math.max(1, Math.round(count * quota)))
    plans.push({ zone: 'solar', target: solarTarget })
    plans.push({ zone: 'mech', target: count - solarTarget })
  } else {
    plans.push({ zone: 'mech', target: count })
  }
  const pickMechKind = (): EquipmentKind => {
    const r = rand()
    return r < 0.34 ? 'ahu' : r < 0.62 ? 'tower' : r < 0.82 ? 'fan' : r < 0.93 ? 'duct' : 'tank'
  }

  const placed: Array<{ x: number; z: number; r: number; zone: 'mech' | 'solar' }> = []
  for (const plan of plans) {
    const zone = zones.find((zn) => zn.kind === plan.zone)
    let mastUsed = false
    let done = 0
    for (let i = 0; i < plan.target * 40 && done < plan.target; i++) {
      let kind: EquipmentKind = plan.zone === 'solar' ? 'solar' : pickMechKind()
      if (plan.zone === 'mech' && !mastUsed && count >= 5) {
        kind = 'mast'
        mastUsed = true
      }
      const size = cfg.equipmentSize * (0.8 + rand() * 0.4)
      const height = cfg.equipmentHeight * (0.75 + rand() * 0.5)
      const x = bounds.minX + margin + rand() * Math.max(0.01, spanX - margin * 2)
      const z = bounds.minZ + margin + rand() * Math.max(0.01, spanZ - margin * 2)
      if (!pointInRing(innerRing, x, z)) continue

      if (zone && mid) {
        const d = -((x - mid[0]) * w[0] + (z - mid[1]) * w[1])
        if (d < zone.d0 + 0.2 || d > zone.d1 - 0.2) continue
      }

      let radius = size * 0.62
      let halfLen = 0
      if (kind === 'duct') {
        halfLen = Math.min(size * 2.2, 6) / 2
        // 管道两端都必须落在轮廓内，否则这一轮换点重试
        const endsInside =
          pointInRing(innerRing, x + u[0] * halfLen, z + u[1] * halfLen) &&
          pointInRing(innerRing, x - u[0] * halfLen, z - u[1] * halfLen)
        if (!endsInside) continue
        radius = Math.max(size * 0.3, halfLen)
      } else if (kind === 'solar') {
        radius = size * 0.66
      } else if (kind === 'tank') {
        radius = size * 0.48
      } else if (kind === 'tower') {
        radius = size * 0.56
      } else if (kind === 'fan') {
        radius = size * 0.5
      } else if (kind === 'mast') {
        radius = Math.max(0.45, size * 0.3)
      }

      const clash = placed.some((p) => Math.hypot(p.x - x, p.z - z) < (p.r + radius) * 0.92)
      if (clash) continue

      placed.push({ x, z, r: radius, zone: plan.zone })
      const ef: EquipmentFrame = { x, z, size, height, u, w }
      if (kind === 'ahu') builder.withPart('equipment', () => addAhu(builder, ef))
      else if (kind === 'tower') builder.withPart('equipment', () => addCoolingTower(builder, ef))
      else if (kind === 'fan') builder.withPart('equipment', () => addRoofFan(builder, ef))
      else if (kind === 'solar') builder.withPart('solar', () => addSolarArray(builder, ef))
      else if (kind === 'tank') builder.withPart('equipment', () => addWaterTank(builder, ef))
      else if (kind === 'mast') builder.withPart('equipment', () => addAntennaMast(builder, ef))
      else builder.withPart('infrastructure', () => addDuctRun(builder, ef, halfLen))
      done++
    }
  }

  // 分区平台：只为实际放了设备的分区铺设，相邻分区共用一条挡边
  if (frame) {
    let curbDrawn = false
    for (const zone of zones) {
      if (!placed.some((p) => p.zone === zone.kind)) continue
      builder.withPart('zonePad', () =>
        addZonePad(builder, ring, frame, zone.d0, zone.d1, zone.kind === 'solar' ? 'metal' : 'wall', !curbDrawn),
      )
      curbDrawn = true
    }
  }
}

/**
 * 手动放置的屋面设备：按点击位置逐个生成，无数量上限。
 * 位置为建筑局部 XZ（场景米），落在轮廓外时跳过。
 */
function addPlacedEquipment(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  const items: RoofEquipmentPlacement[] = cfg.equipment ?? []
  if (!items.length) return
  const margin = Math.max(cfg.equipmentSize * 0.35, 0.4)
  const innerRing = offsetRingXZ(ring, -margin)
  const frontIndex = resolveFrontFaceIndex(ring, cfg.frontFace)
  const frame = frontIndex == null ? null : faceFrameXZ(ring, frontIndex)
  const u: [number, number] = frame ? frame.dir : [1, 0]
  const w: [number, number] = frame ? frame.outward : [0, 1]
  const mid = frame ? frame.mid : null
  const size = Math.max(0.5, cfg.equipmentSize)
  const height = Math.max(0.5, cfg.equipmentHeight)
  const placed: Array<{ x: number; z: number; d: number | null }> = []

  for (const item of items) {
    if (!Number.isFinite(item.x) || !Number.isFinite(item.z)) continue
    if (innerRing.length >= 3 && !pointInRing(innerRing, item.x, item.z)) continue
    const ef: EquipmentFrame = { x: item.x, z: item.z, size, height, u, w }
    if (item.kind === 'ahu') builder.withPart('equipment', () => addAhu(builder, ef))
    else if (item.kind === 'tower') builder.withPart('equipment', () => addCoolingTower(builder, ef))
    else if (item.kind === 'fan') builder.withPart('equipment', () => addRoofFan(builder, ef))
    else if (item.kind === 'solar') builder.withPart('solar', () => addSolarArray(builder, ef))
    else if (item.kind === 'tank') builder.withPart('equipment', () => addWaterTank(builder, ef))
    else if (item.kind === 'mast') builder.withPart('equipment', () => addAntennaMast(builder, ef))
    else {
      builder.withPart('infrastructure', () =>
        addDuctRun(builder, ef, Math.min(size * 2.2, 6) / 2),
      )
    }
    placed.push({
      x: item.x,
      z: item.z,
      d: mid ? -((item.x - mid[0]) * w[0] + (item.z - mid[1]) * w[1]) : null,
    })
  }

  // 设备区平台：与自动布置一致，按手动设备的实际进深范围铺设 zonePad 平台（含金属挡边）
  if (frame && mid && placed.length) {
    const depths = placed.map((p) => p.d).filter((d): d is number => d != null)
    if (depths.length) {
      const padMargin = Math.max(0.6, size * 0.4)
      const d0 = Math.max(0.35, Math.min(...depths) - padMargin)
      const d1 = Math.max(...depths) + padMargin
      if (d1 - d0 >= 0.8) {
        builder.withPart('zonePad', () => addZonePad(builder, ring, frame, d0, d1, 'wall', true))
      }
    }
  } else if (placed.length) {
    // 无法确定正面时按单台设备铺小平台，保证「设备区平台」不缺失
    const pad = Math.max(1.4, size * 1.6)
    for (const p of placed) {
      builder.withPart('zonePad', () => addPlacedPad(builder, p.x, p.z, pad, u, w))
    }
  }
}

/** 屋面设备入口：有手动放置列表时逐个生成，否则回退旧版确定性布置 */
function addRoofEquipment(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  if ((cfg.equipment ?? []).length) addPlacedEquipment(builder, ring, cfg)
  else addEquipment(builder, ring, cfg)
}

/** 透气管：细筒 + 横弯头 + 防雨帽 */
function addVentPipe(builder: RoofBuilder, x: number, z: number, cfg: RoofConfig): void {
  const h = 0.7 + (cfg.seed % 5) * 0.08
  builder.addPrism('metal', x, z, 0.085, EQUIP_Y, EQUIP_Y + h, 6)
  builder.addOrientedBox('metal', vec3(x, EQUIP_Y + h + 0.04, z), [0.4, 0.1, 0.1], [1, 0], [0, 1])
  builder.addPrism('metal', x, z, 0.13, EQUIP_Y + h, EQUIP_Y + h + 0.06, 6)
}

/**
 * 屋面基础设施：正面检修步道 + 内侧护栏 + 透气管 + 检修口 + 避雷针。
 * 步道与配件都按轮廓裁剪/校验，任何轮廓都不会伸到屋面之外。
 */
function addRoofInfrastructure(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  const bounds = ringBoundsXZ(ring)
  const spanX = bounds.maxX - bounds.minX
  const spanZ = bounds.maxZ - bounds.minZ
  if (Math.min(spanX, spanZ) < 5.5) return

  const frontIndex = resolveFrontFaceIndex(ring, cfg.frontFace)
  const frame = frontIndex == null ? null : faceFrameXZ(ring, frontIndex)
  if (!frame) return

  const u = frame.dir
  const w = frame.outward
  const inset = Math.max(0.9, cfg.parapetThickness + 0.75)
  const ox = frame.mid[0] - w[0] * inset
  const oz = frame.mid[1] - w[1] * inset
  const half = frame.width / 2 + inset
  const railOff = 0.55
  // 护栏位于步道内侧（远离女儿墙），并按「女儿墙内表面再内缩」的轮廓裁剪，
  // 端头立柱与横杆都不会插进墙体
  const railInset = inset + railOff
  const railOx = frame.mid[0] - w[0] * railInset
  const railOz = frame.mid[1] - w[1] * railInset
  const railRing = offsetRingXZ(ring, -(cfg.parapetThickness + 0.2))

  // 检修步道：沿正面内侧，逐段裁剪到轮廓内
  const intervals = clipLineToRing(ring, ox, oz, u, -half, half)
  for (const [t0, t1] of intervals) {
    const len = t1 - t0
    const segs = Math.max(1, Math.ceil(len / 2.2))
    const seg = len / segs
    for (let i = 0; i < segs; i++) {
      const tc = t0 + seg * (i + 0.5)
      const cx = ox + u[0] * tc
      const cz = oz + u[1] * tc
      builder.addOrientedBox('metal', vec3(cx, EQUIP_Y + 0.06, cz), [seg - 0.06, 0.1, 1.0], u, w)
    }
  }

  // 内侧护栏：立柱 + 双横杆，沿步道内侧连续布置
  for (const [t0, t1] of clipLineToRing(railRing, railOx, railOz, u, -half, half)) {
    const len = t1 - t0
    const segs = Math.max(1, Math.ceil(len / 2.2))
    const seg = len / segs
    for (let i = 0; i < segs; i++) {
      const tc = t0 + seg * (i + 0.5)
      const rx = railOx + u[0] * tc
      const rz = railOz + u[1] * tc
      for (const t of [tc - seg / 2 + 0.05, tc + seg / 2 - 0.05]) {
        builder.addColumn('metal', railOx + u[0] * t, railOz + u[1] * t, EQUIP_Y + 0.11, 0.92, 0.06)
      }
      for (const y of [0.58, 0.88]) {
        builder.addOrientedBox('metal', vec3(rx, EQUIP_Y + 0.11 + y, rz), [seg - 0.04, 0.045, 0.045], u, w)
      }
    }
  }

  // 透气管：避开正面步道，确定性落点
  const rand = mulberry32(cfg.seed * 313 + 7)
  let pipes = 0
  for (let attempt = 0; attempt < 10 && pipes < 2; attempt++) {
    const px = bounds.minX + 1.1 + rand() * Math.max(0.01, spanX - 2.2)
    const pz = bounds.minZ + 1.1 + rand() * Math.max(0.01, spanZ - 2.2)
    if (!pointInRing(ring, px, pz)) continue
    const inward = -((px - frame.mid[0]) * w[0] + (pz - frame.mid[1]) * w[1])
    if (inward < inset + 1.2) continue
    addVentPipe(builder, px, pz, cfg)
    pipes++
  }

  // 检修口：步道端头的方形上翻框
  const hatchT = intervals[0] ? (intervals[0][0] + intervals[0][1]) / 2 : 0
  const hx = ox + u[0] * hatchT - w[0] * 1.1
  const hz = oz + u[1] * hatchT - w[1] * 1.1
  if (pointInRing(ring, hx, hz)) {
    builder.addOrientedBox('metal', vec3(hx, EQUIP_Y + 0.12, hz), [1.0, 0.2, 0.78], u, w)
    builder.addOrientedBox('metal', vec3(hx, EQUIP_Y + 0.24, hz), [1.12, 0.06, 0.9], u, w)
  }

  // 避雷针：落在最外侧轮廓折点内侧
  const ccx = bounds.cx
  const ccz = bounds.cz
  let bx = ring[0][0]
  let bz = ring[0][1]
  let best = -1
  for (const [x, z] of ring) {
    const d = (x - ccx) ** 2 + (z - ccz) ** 2
    if (d > best) {
      best = d
      bx = x
      bz = z
    }
  }
  const dl = Math.hypot(ccx - bx, ccz - bz) || 1
  // 沿角平分线后退：矩形转角处到两侧墙面的距离约为 0.707×offset，
  // 因此 offset 需大于 (女儿墙厚 + 安全距) / 0.707，避雷针才不会站进墙里
  const offset = Math.max(0.9, cfg.parapetThickness * 2 + 0.4)
  const mx = bx + ((ccx - bx) / dl) * offset
  const mz = bz + ((ccz - bz) / dl) * offset
  builder.addColumn('metal', mx, mz, EQUIP_Y + 0.02, 1.1, 0.08)
  builder.addTaperPrism('metal', mx, mz, 0.045, 0.004, EQUIP_Y + 1.12, EQUIP_Y + 1.5, 4)
}

/**
 * 架空格栅冠：贴合轮廓的外圈梁 + 环顶点立柱 + 仅落在轮廓内的井字梁。
 * 所有梁都按轮廓裁剪，非矩形/凹多边形也不会伸出屋顶。
 */
function addLatticeCrown(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  const height = Math.max(0.6, cfg.crownHeight)
  const bar = Math.max(0.12, cfg.crownThickness)
  const yTop = height - bar / 2
  const n = ring.length

  // 外圈梁与立柱：女儿墙存在时整体退到其内表面之后，
  // 避免立柱从女儿墙中穿出（有女儿墙时不再追求与轮廓齐平）
  const crownInset = cfg.parapetHeight >= 0.05 ? cfg.parapetThickness + bar / 2 + 0.1 : bar / 2
  const beamRing = offsetRingXZ(ring, -crownInset)
  for (let i = 0; i < n; i++) {
    const a = beamRing[i]
    const b = beamRing[(i + 1) % n]
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const len = Math.hypot(dx, dz)
    if (len < 1e-6) continue
    builder.addOrientedBox(
      'metal',
      new THREE.Vector3((a[0] + b[0]) / 2, yTop, (a[1] + b[1]) / 2),
      [len, bar, bar],
      [dx / len, dz / len],
      [dz / len, -dx / len],
    )
  }

  // 立柱：落在外圈梁的每个折点上
  for (const [x, z] of beamRing) builder.addColumn('metal', x, z, 0, height, bar)

  // 井字梁：按正面方向建立局部轴，逐条线裁剪到轮廓内
  const bounds = ringBoundsXZ(ring)
  const frontIndex = resolveFrontFaceIndex(ring, cfg.frontFace)
  const frame = frontIndex == null ? null : faceFrameXZ(ring, frontIndex)
  const u: [number, number] = frame ? frame.dir : [1, 0]
  const w: [number, number] = frame ? frame.outward : [0, 1]
  const mid: [number, number] = frame ? frame.mid : [bounds.cx, bounds.cz]

  let minU = Infinity
  let maxU = -Infinity
  let minW = Infinity
  let maxW = -Infinity
  for (const [x, z] of ring) {
    const px = x - mid[0]
    const pz = z - mid[1]
    const pu = px * u[0] + pz * u[1]
    const pw = px * w[0] + pz * w[1]
    if (pu < minU) minU = pu
    if (pu > maxU) maxU = pu
    if (pw < minW) minW = pw
    if (pw > maxW) maxW = pw
  }

  const crownCount = Math.max(1, Math.round(cfg.crownCount))
  for (let i = 1; i < crownCount; i++) {
    const t = i / crownCount
    // 沿 u 方向、固定 w 偏移的梁
    const offsetW = minW + (maxW - minW) * t
    const oxU = mid[0] + w[0] * offsetW
    const ozU = mid[1] + w[1] * offsetW
    for (const [a, b] of clipLineToRing(ring, oxU, ozU, u, minU, maxU)) {
      const len = b - a - bar
      if (len < 0.5) continue
      const c = (a + b) / 2
      builder.addOrientedBox(
        'metal',
        new THREE.Vector3(oxU + u[0] * c, yTop, ozU + u[1] * c),
        [len, bar, bar],
        u,
        w,
      )
    }

    // 沿 w 方向、固定 u 偏移的梁
    const offsetU = minU + (maxU - minU) * t
    const oxW = mid[0] + u[0] * offsetU
    const ozW = mid[1] + u[1] * offsetU
    for (const [a, b] of clipLineToRing(ring, oxW, ozW, w, minW, maxW)) {
      const len = b - a - bar
      if (len < 0.5) continue
      const c = (a + b) / 2
      builder.addOrientedBox(
        'metal',
        new THREE.Vector3(oxW + w[0] * c, yTop, ozW + w[1] * c),
        [len, bar, bar],
        w,
        u,
      )
    }
  }
}

/** 偏置屋顶机房：贴在正面一侧，向内延伸 */
function addPenthouse(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  const frontIndex = resolveFrontFaceIndex(ring, cfg.frontFace)
  const frame = frontIndex == null ? null : faceFrameXZ(ring, frontIndex)
  if (!frame) return
  const bounds = ringBoundsXZ(ring)
  const depthLimit = Math.min(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ)
  const width = Math.min(Math.max(3, frame.width * cfg.penthouseWidthRatio), frame.width * 0.92)
  const depth = Math.min(Math.max(2, depthLimit * cfg.penthouseDepthRatio), Math.max(2, depthLimit - 1.2))
  const u = frame.dir
  const w = frame.outward
  const height = cfg.penthouseHeight
  const center = new THREE.Vector3(
    frame.mid[0] - w[0] * (cfg.penthouseInset + depth / 2),
    0,
    frame.mid[1] - w[1] * (cfg.penthouseInset + depth / 2),
  )
  /** 机房局部坐标（沿开间 du、沿进深 dw）→ 世界 XZ */
  const local = (du: number, dw: number): [number, number] => [
    center.x + u[0] * du + w[0] * dw,
    center.z + u[1] * du + w[1] * dw,
  ]

  // 机房墙体：米白花岗岩（外层的 withPart('penthouse') 已指定基材）
  builder.addOrientedBox('wall', vec3(center.x, height / 2, center.z), [width, height, depth], u, w)

  // 顶部结构板：深色屋面卷材 + 金属滴水压顶，形成真实的机房收头
  builder.withPart('deck', () => {
    builder.addOrientedBox('deck', vec3(center.x, height + 0.09, center.z), [width + 0.4, 0.18, depth + 0.4], u, w)
  })
  builder.withPart('crown', () => {
    builder.addOrientedBox('metal', vec3(center.x, height + 0.2, center.z), [width + 0.5, 0.06, depth + 0.5], u, w)
  })

  // 门、百叶、排风筒：金属设备材质，与花岗岩墙体分层，避免整间都是石材
  builder.withPart('equipment', () => {
    const face = depth / 2
    // 门扇
    const [dx, dz] = local(0, face + 0.03)
    builder.addOrientedBox('metal', vec3(dx, 1.05, dz), [0.92, 2.1, 0.05], u, w)
    // 门框：两侧竖梃 + 上槛
    for (const du of [-0.5, 0.5]) {
      const [fx, fz] = local(du, face + 0.06)
      builder.addOrientedBox('metal', vec3(fx, 1.1, fz), [0.08, 2.2, 0.09], u, w)
    }
    const [lx, lz] = local(0, face + 0.06)
    builder.addOrientedBox('metal', vec3(lx, 2.2, lz), [1.08, 0.08, 0.09], u, w)
    // 门把手
    const [hx, hz] = local(-0.33, face + 0.08)
    builder.addOrientedBox('metal', vec3(hx, 1.02, hz), [0.12, 0.05, 0.06], u, w)
    // 门头雨棚 + 支架
    const [cx, cz] = local(0, face + 0.3)
    builder.addOrientedBox('metal', vec3(cx, 2.42, cz), [1.3, 0.07, 0.62], u, w)
    for (const du of [-0.55, 0.55]) {
      const [bx, bz] = local(du, face + 0.12)
      builder.addOrientedBox('metal', vec3(bx, 2.3, bz), [0.05, 0.06, 0.4], u, w)
    }

    // 侧面通风百叶：竖向边框 + 横向叶片
    const side = width / 2 + 0.025
    const louverH = Math.min(1.4, height * 0.42)
    const louverD = Math.min(1.8, depth * 0.6)
    const louverY = height * 0.54
    const [vx, vz] = local(side, 0)
    builder.addOrientedBox('metal', vec3(vx, louverY, vz), [0.05, louverH, louverD], u, w)
    const slats = 6
    for (let i = 0; i < slats; i++) {
      const [sx, sz] = local(side + 0.025, 0)
      builder.addOrientedBox(
        'metal',
        vec3(sx, louverY - louverH / 2 + 0.12 + (i * (louverH - 0.24)) / (slats - 1), sz),
        [0.04, 0.05, louverD - 0.1],
        u,
        w,
      )
    }

    // 屋顶排风筒 + 防雨帽
    const [rx, rz] = local(-width * 0.22, -depth * 0.18)
    const ventBase = height + 0.29
    builder.addPrism('metal', rx, rz, 0.16, ventBase, ventBase + 0.5, 8)
    builder.addTaperPrism('metal', rx, rz, 0.16, 0.24, ventBase + 0.5, ventBase + 0.58, 8)
  })
}

/**
 * 分格天窗带：沿正面方向的等距条带，每条都裁剪到轮廓内部，
 * 长条在凹多边形里会自动断成多段，不会探出屋顶。
 */
function addSkylights(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  const count = Math.round(cfg.skylightCount)
  if (count <= 0) return
  const bounds = ringBoundsXZ(ring)
  const frontIndex = resolveFrontFaceIndex(ring, cfg.frontFace)
  const frame = frontIndex == null ? null : faceFrameXZ(ring, frontIndex)
  const u: [number, number] = frame ? frame.dir : [1, 0]
  const w: [number, number] = frame ? frame.outward : [0, 1]
  const mid: [number, number] = frame ? frame.mid : [bounds.cx, bounds.cz]

  let minU = Infinity
  let maxU = -Infinity
  let minW = Infinity
  let maxW = -Infinity
  for (const [x, z] of ring) {
    const px = x - mid[0]
    const pz = z - mid[1]
    const pu = px * u[0] + pz * u[1]
    const pw = px * w[0] + pz * w[1]
    if (pu < minU) minU = pu
    if (pu > maxU) maxU = pu
    if (pw < minW) minW = pw
    if (pw > maxW) maxW = pw
  }
  const spanW = maxW - minW
  if (spanW < 1.2) return

  const endMargin = 0.7
  const stripWidth = Math.max(0.4, Math.min(cfg.skylightWidth, (spanW / count) * 0.7))
  const height = Math.max(0.05, cfg.skylightHeight)

  for (let i = 0; i < count; i++) {
    const t = count === 1 ? 0.5 : (i + 0.5) / count
    const offsetW = minW + spanW * t
    const ox = mid[0] + w[0] * offsetW
    const oz = mid[1] + w[1] * offsetW
    for (const [a, b] of clipLineToRing(ring, ox, oz, u, minU, maxU)) {
      const len = b - a - endMargin * 2
      if (len < 1.2) continue
      const c = (a + b) / 2
      const cx = ox + u[0] * c
      const cz = oz + u[1] * c
      builder.withPart('skylight', () =>
        builder.addOrientedBox('glass', new THREE.Vector3(cx, height / 2, cz), [len, height, stripWidth], u, w),
      )
      builder.withPart('skylightFrame', () =>
        builder.addOrientedBox(
          'metal',
          new THREE.Vector3(cx, height + 0.06, cz),
          [len + 0.16, 0.1, stripWidth + 0.16],
          u,
          w,
        ),
      )
    }
  }
}

/** 悬挑薄檐口：外挑压顶板 + 檐下阴影线 */
function addEave(builder: RoofBuilder, ring: RingXZ, cfg: RoofConfig): void {
  if (cfg.eaveOffset < 0.05) return
  const outer = offsetRingXZ(ring, cfg.eaveOffset)
  const y0 = -cfg.eaveThickness
  builder.addRingWall('wall', outer, y0, 0)
  builder.addRingHorizontal('wall', ring, outer, 0, true)
  builder.addRingHorizontal('wall', ring, outer, y0, false)
}

/* -------------------------------------------------------------------------- */
/* 主入口                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 构建建筑屋顶（y 基准为建筑顶面，group 由调用方定位）。
 *
 * @param ringXZ 建筑轮廓环（本地场景 XZ，米）
 * @param config 屋顶配置
 * @param options 正面 faceIndex / 三角面预算
 */
export function buildBuildingRoof(
  ringXZ: RingXZ,
  config: RoofConfig,
  options: RoofBuildOptions = {},
): RoofBuildResult | null {
  const cfg = normalizeRoofConfig(config)
  if (!cfg || !cfg.enabled) return null

  const ring = decimateRing(normalizeRingXZ(ringXZ), MAX_RING_POINTS)
  if (ring.length < 3) return null
  if (cfg.frontFace == null && options.frontFaceIndex != null) cfg.frontFace = options.frontFaceIndex

  const builder = new RoofBuilder(options.triangleBudget ?? ROOF_TRIANGLE_BUDGET)
  // 基础设施默认按外轮廓布置；椭圆屋顶改到内圈，避免步道/护栏穿过内檐墙
  let infrastructureRing = ring

  switch (cfg.type) {
    case 'lattice': {
      addDeckAndCornice(builder, ring, cfg)
      addParapet(builder, ring, cfg)
      builder.withPart('crown', () => addLatticeCrown(builder, ring, cfg))
      addRoofEquipment(builder, ring, cfg)
      break
    }
    case 'oval_rim': {
      // 贴合轮廓的环形压顶：外圈挑檐 + 女儿墙 + 同心内檐圈
      builder.addCap('deck', ring, 0.02, true)
      if (cfg.corniceOffset > 0.05) {
        const outer = offsetRingXZ(ring, cfg.corniceOffset)
        builder.withPart('cornice', () => {
          builder.addRingWall('wall', outer, -cfg.corniceThickness, 0)
          builder.addRingHorizontal('wall', ring, outer, 0, true)
          builder.addRingHorizontal('wall', ring, outer, -cfg.corniceThickness, false)
        })
      }
      addParapet(builder, ring, cfg)

      const rb = ringBoundsXZ(ring)
      const minDim = Math.min(rb.maxX - rb.minX, rb.maxZ - rb.minZ)
      const inset = Math.min(Math.max(0.9, cfg.parapetThickness + 1.0), Math.max(0.4, minDim * 0.32))
      const inner = offsetRingXZ(ring, -inset)
      if (inner.length === ring.length) {
        const rimHeight = Math.max(0.3, cfg.parapetHeight * 0.5)
        const rimOuter = offsetRingXZ(ring, -cfg.parapetThickness * 0.5)
        builder.withPart('parapet', () => {
          builder.addRingWall('wall', inner, 0, rimHeight)
          builder.addRingHorizontal('wall', inner, rimOuter, rimHeight, true)
        })
        addRoofEquipment(builder, inner, cfg)
        infrastructureRing = inner
      } else {
        addRoofEquipment(builder, ring, cfg)
      }
      break
    }
    case 'penthouse': {
      addDeckAndCornice(builder, ring, cfg)
      addParapet(builder, ring, cfg)
      builder.withPart('penthouse', () => addPenthouse(builder, ring, cfg))
      addRoofEquipment(builder, ring, cfg)
      break
    }
    case 'skylight': {
      addDeckAndCornice(builder, ring, cfg)
      addParapet(builder, ring, cfg)
      addSkylights(builder, ring, cfg)
      addRoofEquipment(builder, ring, cfg)
      break
    }
    case 'eave': {
      builder.addCap('deck', ring, 0.02, true)
      builder.withPart('cornice', () => addEave(builder, ring, cfg))
      addParapet(builder, ring, cfg)
      addRoofEquipment(builder, ring, cfg)
      break
    }
    default: {
      addDeckAndCornice(builder, ring, cfg)
      addParapet(builder, ring, cfg)
      addRoofEquipment(builder, ring, cfg)
      break
    }
  }

  // 屋面基础设施（步道/护栏/透气管/检修口/避雷针）对所有类型统一追加
  builder.withPart('infrastructure', () => addRoofInfrastructure(builder, infrastructureRing, cfg))

  if (builder.triangles === 0) return null

  const group = new THREE.Group()
  group.name = ROOF_GROUP_NAME
  group.userData.isBuildingRoof = true
  for (const key of ROOF_PART_KEYS) {
    const geometry = builder.toGeometry(key)
    if (!geometry) continue
    // 屋顶墙体构件统一米白花岗岩；光伏板挂电池片贴图；银色金属件挂拉丝贴图；
    // 屋面板砾石细节仍受「材质细节」开关控制
    const detailKey = ROOF_GRANITE_PARTS.has(key)
      ? 'roof-granite'
      : key === 'solar'
        ? 'roof-solar'
        : key === 'silverMetal'
          ? 'roof-metal'
          : key === 'paintedWhite'
            ? 'roof-painted'
            : options.materialDetail && key === 'deck'
              ? 'roof-ballast'
              : 'off'
    const material = getRoofMaterial(cfg.parts[key], ROOF_PART_DEPTH_BIAS[key], detailKey)
    const mesh = new THREE.Mesh(geometry, material)
    mesh.name = `${ROOF_GROUP_NAME}:${key}`
    mesh.userData.isBuildingRoof = true
    mesh.userData.__buildingRoofSharedMaterial = true
    mesh.userData.__buildingPart = key
    mesh.userData.__partBaseMaterial = material
    mesh.castShadow = false
    mesh.receiveShadow = true
    mesh.raycast = () => {}
    group.add(mesh)
  }
  if (group.children.length === 0) return null

  const bounds = ringBoundsXZ(ring)
  const radius = Math.max(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ) * 0.75
  group.userData.__reliefCenter = new THREE.Vector3(bounds.cx, Math.max(1, cfg.parapetHeight), bounds.cz)
  group.userData.__reliefLodDistance = Math.max(90, radius * 14)
  roofGroups.add(group)

  return {
    group,
    stats: {
      triangles: builder.triangles,
      drawCalls: builder.drawCalls,
      clamped: builder.clamped,
    },
  }
}

/** 供外部使用的环周长工具（测试/布局） */
export function roofRingPerimeter(ring: RingXZ): number {
  return ringPerimeter(normalizeRingXZ(ring))
}
