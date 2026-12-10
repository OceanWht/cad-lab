/**
 * 程序化石材表面（立面墙饰）
 *
 * 一个贴图 tile = 一个开间 × 一个层高，因此所有纹理必须在 u / v 方向严格可平铺：
 * 噪声格子数取整数、块材按 tile 宽度归一化、边缘扰动使用周期性采样。
 *
 * 四种石材分别对应参考图的观感：
 * - `granite_white`：米白细颗粒花岗岩（图 2），暖白底 + 密集黑色矿点 + 米褐色云斑；
 * - `granite_gray`：芝麻灰花岗岩（图 3），中性灰底 + 高密度黑白细斑点；
 * - `slate_ledger`：深炭灰劈裂板岩文化石（图 1），横向错缝条石 + 浅米色宽勾缝 + 劈裂崩边；
 * - `crazy_paving`：米色乱形碎拼，不规则多边形 + 宽浅色勾缝。
 *
 * 输出颜色 / 高度 / 粗糙度 / AO 四组平面数据，供 facadeTexture 分别写入
 * color、normal（高度图派生）与 ORM（G=roughness、R=AO）通道，保证三者逐像素对齐。
 *
 * 全部采样只依赖确定性哈希（禁止 Math.random），同 seed 同参数结果完全一致。
 */
import type { FacadeStonePattern } from '../../shared/types'

export interface StoneSurfaceInput {
  /** 贴图边长（像素） */
  size: number
  /** 开间（真实米） */
  bayWidth: number
  /** 层高（真实米） */
  floorHeight: number
  /** 确定性种子 */
  seed: number
  /** 墙面色：作为石材基底的轻微着色，保留面板颜色控件的意义 */
  wallColor: string
  /** 石块尺寸倍数（1 为默认；仅板岩生效，0.5 更碎、10 更大块） */
  stoneScale?: number
}

/** 石材表面逐像素数据（长度均为 size×size，rgb 为 size×size×3） */
export interface StoneSurface {
  size: number
  rgb: Uint8ClampedArray
  /** 高度 0~255，200 附近为墙面基准面 */
  height: Uint8Array
  /** 粗糙度 0~255 */
  roughness: Uint8Array
  /** 环境光遮蔽 0~255 */
  ao: Uint8Array
}

type Rgb = [number, number, number]

/** 整数坐标哈希 → 0~1（确定性，无 Math.random） */
function hashInt(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1274126177)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

function wrapIndex(value: number, period: number): number {
  const m = value % period
  return m < 0 ? m + period : m
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

function smoothStep(t: number): number {
  return t * t * (3 - 2 * t)
}

/** 从 from 到 to 的平滑斜坡：value 越过 to 时为 1 */
function ramp(value: number, from: number, to: number): number {
  if (from === to) return value >= from ? 1 : 0
  return smoothStep(clamp01((value - from) / (to - from)))
}

/** 周期性值噪声：格子数必须为整数，保证 tile 边界连续 */
function valueNoise(px: number, py: number, periodX: number, periodY: number, seed: number): number {
  const x0 = Math.floor(px)
  const y0 = Math.floor(py)
  const fx = smoothStep(px - x0)
  const fy = smoothStep(py - y0)
  const cx0 = wrapIndex(x0, periodX)
  const cy0 = wrapIndex(y0, periodY)
  const cx1 = wrapIndex(x0 + 1, periodX)
  const cy1 = wrapIndex(y0 + 1, periodY)
  const v00 = hashInt(cx0, cy0, seed)
  const v10 = hashInt(cx1, cy0, seed)
  const v01 = hashInt(cx0, cy1, seed)
  const v11 = hashInt(cx1, cy1, seed)
  const top = v00 + (v10 - v00) * fx
  const bottom = v01 + (v11 - v01) * fx
  return top + (bottom - top) * fy
}

function hexToRgb(hex: string): Rgb {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (!m) return [142, 139, 132]
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

function createSurface(size: number): StoneSurface {
  const count = size * size
  return {
    size,
    rgb: new Uint8ClampedArray(count * 3),
    height: new Uint8Array(count),
    roughness: new Uint8Array(count),
    ao: new Uint8Array(count),
  }
}

/** 统一写回一个像素，避免三个通道各自再算一遍采样 */
function writePixel(
  surface: StoneSurface,
  index: number,
  r: number,
  g: number,
  b: number,
  height: number,
  roughness: number,
  ao: number,
): void {
  surface.rgb[index * 3] = r
  surface.rgb[index * 3 + 1] = g
  surface.rgb[index * 3 + 2] = b
  surface.height[index] = Math.min(255, Math.max(0, height * 255))
  surface.roughness[index] = Math.min(255, Math.max(0, roughness * 255))
  surface.ao[index] = Math.min(255, Math.max(0, ao * 255))
}

/** 花岗岩变体参数：两套花色只在底色 / 斑点密度 / 暖斑强度上不同 */
interface GraniteVariant {
  /** 石材底色 */
  base: Rgb
  /** 暖色云斑（米褐 / 浅灰褐） */
  warm: Rgb
  /** 与面板墙面色混合比例，保留颜色控件的轻微影响 */
  wallMix: number
  /** 暖色云斑最大混合强度 */
  warmStrength: number
  /** 暖斑噪声触发阈值 */
  warmFrom: number
  warmTo: number
  /** 低频云斑 / 中频明暗幅度 */
  cloudAmp: number
  midAmp: number
  /** 深色矿点（黑云母）触发区间与压暗幅度 */
  darkFrom: number
  darkTo: number
  darkMul: number
  /** 矿点成簇程度：中频噪声偏移触发阈值，避免均匀噪点 */
  clusterAmp: number
  /** 亮色晶体（长石 / 石英）触发区间与提亮幅度 */
  lightFrom: number
  lightTo: number
  lightAdd: number
  /** 板缝颜色 */
  joint: Rgb
  /** 表面粗糙度基准 */
  roughness: number
}

const GRANITE_VARIANTS: Record<'white' | 'gray', GraniteVariant> = {
  // 图 2：暖白底、密集黑色矿点、成片的米褐色斑块，颗粒感强
  white: {
    base: [232, 228, 221],
    warm: [204, 190, 170],
    wallMix: 0.12,
    warmStrength: 0.34,
    warmFrom: 0.56,
    warmTo: 0.88,
    cloudAmp: 0.055,
    midAmp: 0.045,
    darkFrom: 0.7,
    darkTo: 0.84,
    darkMul: 0.56,
    clusterAmp: 0.16,
    lightFrom: 0.9,
    lightTo: 0.98,
    lightAdd: 12,
    joint: [168, 164, 158],
    roughness: 0.62,
  },
  // 图 3：中性偏暖灰底、黑白细斑点更密、几乎没有大块色差
  gray: {
    base: [182, 182, 177],
    warm: [152, 149, 142],
    wallMix: 0.1,
    warmStrength: 0.22,
    warmFrom: 0.56,
    warmTo: 0.86,
    cloudAmp: 0.055,
    midAmp: 0.045,
    darkFrom: 0.64,
    darkTo: 0.8,
    darkMul: 0.54,
    clusterAmp: 0.16,
    lightFrom: 0.86,
    lightTo: 0.97,
    lightAdd: 16,
    joint: [140, 142, 144],
    roughness: 0.55,
  },
}

/**
 * 花岗岩（细颗粒）：大板按 1.5m × 1.8m 左右分格，细窄深缝，
 * 逐像素矿点 + 低频云斑模拟真实花岗岩的颗粒与色差。
 */
function fillGranite(surface: StoneSurface, input: StoneSurfaceInput, variant: 'white' | 'gray'): void {
  const { size, bayWidth, floorHeight, seed } = input
  const cfg = GRANITE_VARIANTS[variant]
  const wall = hexToRgb(input.wallColor)
  const cols = clampInt(bayWidth / 1.5, 1, 4)
  const rows = clampInt(floorHeight / 1.8, 1, 4)
  const cellW = bayWidth / cols
  const cellH = floorHeight / rows
  /** 干挂板缝宽度（米）：花岗岩板材缝很窄，以细线为主 */
  const jointM = 0.004
  const base = mixRgb(cfg.base, wall, cfg.wallMix)

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size
    const cv = v * rows
    const row = Math.floor(cv)
    const fv = cv - row
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size
      const cu = u * cols
      const col = Math.floor(cu)
      const fu = cu - col
      // 到板缝的最近距离（米）
      const dist = Math.min(Math.min(fu, 1 - fu) * cellW, Math.min(fv, 1 - fv) * cellH)

      // 低频云斑（米褐色斑块）+ 中频明暗 + 逐像素矿点
      const warmPatch = ramp(
        valueNoise(u * 5, v * 5, 5, 5, seed + 15),
        cfg.warmFrom,
        cfg.warmTo,
      )
      const cloud = valueNoise(u * 6, v * 6, 6, 6, seed + 16) - 0.5
      const mid = valueNoise(u * 40, v * 40, 40, 40, seed + 17) - 0.5
      // 矿点成簇：用中频噪声偏移黑色矿点的触发阈值，避免均匀噪点感
      const cluster = valueNoise(u * 16, v * 16, 16, 16, seed + 20) - 0.5
      // 每块板材略有不同的整体色温
      const panel = (hashInt(wrapIndex(col, cols), wrapIndex(row, rows), seed + 21) - 0.5) * 0.035
      const fleck = hashInt(x, y, seed + 18)
      const crystal = hashInt(x, y, seed + 19)

      const stone = mixRgb(base, cfg.warm, warmPatch * cfg.warmStrength)
      const brightness = 1 + cloud * cfg.cloudAmp + mid * cfg.midAmp + panel
      const darkFrom = cfg.darkFrom + cluster * cfg.clusterAmp
      const dark = ramp(fleck, darkFrom, darkFrom + (cfg.darkTo - cfg.darkFrom))
      const light = ramp(crystal, cfg.lightFrom, cfg.lightTo) * cfg.lightAdd

      let r = stone[0] * brightness * (1 - dark * cfg.darkMul) + light
      let g = stone[1] * brightness * (1 - dark * cfg.darkMul) + light
      let b = stone[2] * brightness * (1 - dark * cfg.darkMul) + light

      // 花岗岩磨光面：高度基本齐平，只有中频起伏；矿点略微影响光泽
      let height = 0.8 + mid * 0.03
      let roughness = cfg.roughness + mid * 0.06 + dark * 0.08
      let ao = 1

      if (dist < jointM) {
        // 板缝：中心略深，边缘与板面自然过渡，整体保持克制
        const t = dist / jointM
        const js = 0.86 + 0.14 * t
        r = cfg.joint[0] * js
        g = cfg.joint[1] * js
        b = cfg.joint[2] * js
        height = 0.46
        roughness = 0.92
        ao = 0.86
      } else {
        // 板边倒角：轻微下沉 + 接触阴影
        const bevel = 1 - ramp(dist, jointM, jointM + 0.012)
        height -= bevel * 0.03
        ao = 1 - 0.16 * bevel
      }

      writePixel(surface, y * size + x, r, g, b, height, roughness, ao)
    }
  }
}

/**
 * 米色乱形碎拼：
 * 周期性 Voronoi 生成不规则多边形石板，宽浅色勾缝，石板表面有天然劈裂起伏与块间色差。
 */
function fillCrazyPaving(surface: StoneSurface, input: StoneSurfaceInput): void {
  const { size, bayWidth, floorHeight, seed } = input
  const wall = hexToRgb(input.wallColor)
  // 每块石板约 0.5m，格子数取整保证平铺
  const gx = clampInt(bayWidth / 0.55, 3, 10)
  const gy = clampInt(floorHeight / 0.6, 3, 10)
  /** 勾缝半宽（Voronoi 边界距离，单位：格） */
  const jointEdge = 0.075

  // 站点：每格内抖动 0.16~0.84，跨 tile 取周期邻居
  const siteX = new Float32Array(gx * gy)
  const siteY = new Float32Array(gx * gy)
  for (let cy = 0; cy < gy; cy++) {
    for (let cx = 0; cx < gx; cx++) {
      const i = cy * gx + cx
      siteX[i] = cx + 0.16 + 0.68 * hashInt(cx, cy, seed + 41)
      siteY[i] = cy + 0.16 + 0.68 * hashInt(cx, cy, seed + 42)
    }
  }

  const stoneLight = mixRgb([236, 228, 212], wall, 0.08)
  const stoneDark = mixRgb([204, 188, 163], wall, 0.08)
  const jointRgb: Rgb = [236, 233, 226]

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size
    const sy = v * gy
    const iy = Math.floor(sy)
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size
      const sx = u * gx
      const ix = Math.floor(sx)

      let f1 = Number.POSITIVE_INFINITY
      let f2 = Number.POSITIVE_INFINITY
      let nearest = 0
      for (let oy = -1; oy <= 1; oy++) {
        const cellY = iy + oy
        const wy = wrapIndex(cellY, gy)
        for (let ox = -1; ox <= 1; ox++) {
          const cellX = ix + ox
          const wx = wrapIndex(cellX, gx)
          const cell = wy * gx + wx
          // 把站点展开到当前 tile 的连续坐标系，保证跨接缝距离连续
          const px = siteX[cell] + (cellX - wx)
          const py = siteY[cell] + (cellY - wy)
          const d = Math.hypot(px - sx, py - sy)
          if (d < f1) {
            f2 = f1
            f1 = d
            nearest = cell
          } else if (d < f2) {
            f2 = d
          }
        }
      }

      // f2 - f1 与到 Voronoi 边界的距离成正比
      const edge = f2 - f1
      const cleft = valueNoise(u * 44, v * 44, 44, 44, seed + 44) - 0.5
      const fine = valueNoise(u * 150, v * 150, 150, 150, seed + 45) - 0.5
      const stoneT = hashInt(nearest % gx, Math.floor(nearest / gx), seed + 43)
      const stone = mixRgb(stoneLight, stoneDark, stoneT)

      let r = stone[0] * (0.98 + cleft * 0.06 + fine * 0.03)
      let g = stone[1] * (0.98 + cleft * 0.06 + fine * 0.03)
      let b = stone[2] * (0.98 + cleft * 0.06 + fine * 0.03)

      // 天然劈裂面：面内起伏 + 边缘磨圆
      const faceHeight = 0.76 + cleft * 0.1 + fine * 0.02
      const bevel = ramp(edge, jointEdge, jointEdge + 0.12)
      let height = 0.43 + (faceHeight - 0.43) * (0.3 + 0.7 * bevel)
      let roughness = 0.78 + (cleft + 0.5) * 0.08
      let ao = 1 - 0.4 * (1 - bevel)

      if (edge < jointEdge) {
        // 宽浅色勾缝：缝内与板面齐平略低，颜色明显更浅
        const t = edge / jointEdge
        r = jointRgb[0] * (0.94 + t * 0.06)
        g = jointRgb[1] * (0.94 + t * 0.06)
        b = jointRgb[2] * (0.94 + t * 0.06)
        height = 0.42
        roughness = 0.94
        ao = 0.62
      }

      writePixel(surface, y * size + x, r, g, b, height, roughness, ao)
    }
  }
}

/** 单层条石的逐列块边界（归一化 u，允许跨接缝回绕）与块标识 */
interface LedgerRow {
  /** 每像素列所属块的左边界 */
  left: Float32Array
  /** 每像素列所属块的右边界 */
  right: Float32Array
  /** 每像素列所属块的色差标识 0~1 */
  id: Float32Array
}

/** 单次面片采样的输出（复用同一对象，避免逐像素分配） */
export interface FacetSample {
  /** 面片相对高度等级 0~1：棱口两侧在最近 / 次近面片之间平滑过渡，形成锐利劈痕 */
  level: number
  /** 面片平面在该点的倾斜量（已乘坡度哈希，单位与 tiltAmp 相乘即为高度） */
  slope: number
  /** 面片内部度：0 在棱口，1 在面片内部 */
  inner: number
}

/** 劈裂面片采样器：预生成站点参数，逐像素只做 3×3 邻域比较 */
interface FacetGrid {
  sample(u: number, v: number, out: FacetSample): void
}

/**
 * 抖动网格 Voronoi 劈裂面片。
 *
 * 真实劈裂石板是一块块「有自己朝向的平整劈裂面」拼起来的：
 * - 每个站点有一个高度等级 + 一个平面倾角，面片内部沿倾角线性起伏；
 * - 棱口附近在最近 / 次近两块面片之间过渡，形成一条锐利的劈裂台阶，
 *   而不是噪声等值线那种闭合「等高线圈」（石块放大后尤其明显）；
 * - 站点位置 / 参数只由环绕后的格索引哈希，格数取整数保证 tile 无缝。
 */
function buildFacetGrid(cellsU: number, cellsV: number, seed: number, crevice: number): FacetGrid {
  const count = cellsU * cellsV
  const siteX = new Float32Array(count)
  const siteY = new Float32Array(count)
  const siteLevel = new Float32Array(count)
  const siteTiltX = new Float32Array(count)
  const siteTiltY = new Float32Array(count)
  for (let cy = 0; cy < cellsV; cy++) {
    for (let cx = 0; cx < cellsU; cx++) {
      const i = cy * cellsU + cx
      siteX[i] = cx + 0.15 + 0.7 * hashInt(cx, cy, seed)
      siteY[i] = cy + 0.15 + 0.7 * hashInt(cx, cy, seed + 1)
      siteLevel[i] = hashInt(cx, cy, seed + 2)
      // 倾角取 ±0.4：面片整体朝某一方向微微掀起，受光后各面片明暗方位不同
      siteTiltX[i] = (hashInt(cx, cy, seed + 3) - 0.5) * 0.8
      siteTiltY[i] = (hashInt(cx, cy, seed + 4) - 0.5) * 0.8
    }
  }

  return {
    sample(u: number, v: number, out: FacetSample): void {
      const gx = u * cellsU
      const gy = v * cellsV
      const ix = Math.floor(gx)
      const iy = Math.floor(gy)
      let best = Number.POSITIVE_INFINITY
      let second = Number.POSITIVE_INFINITY
      let bestLevel = 0
      let secondLevel = 0
      let bestSlope = 0
      let secondSlope = 0
      for (let oy = -1; oy <= 1; oy++) {
        const cy = iy + oy
        const wy = wrapIndex(cy, cellsV)
        for (let ox = -1; ox <= 1; ox++) {
          const cx = ix + ox
          const wx = wrapIndex(cx, cellsU)
          const cell = wy * cellsU + wx
          // 站点展开到当前 tile 的连续坐标系，跨接缝距离仍然连续
          const dx = gx - (siteX[cell] + (cx - wx))
          const dy = gy - (siteY[cell] + (cy - wy))
          const d = Math.sqrt(dx * dx + dy * dy)
          // 该面片平面在采样点的相对高度：倾角 × 到站点偏移
          const slope = siteTiltX[cell] * dx + siteTiltY[cell] * dy
          if (d < best) {
            second = best
            secondLevel = bestLevel
            secondSlope = bestSlope
            best = d
            bestLevel = siteLevel[cell]
            bestSlope = slope
          } else if (d < second) {
            second = d
            secondLevel = siteLevel[cell]
            secondSlope = slope
          }
        }
      }
      const inner = ramp(second - best, 0, crevice)
      out.level = secondLevel + (bestLevel - secondLevel) * inner
      out.slope = secondSlope + (bestSlope - secondSlope) * inner
      out.inner = inner
    },
  }
}


/**
 * 预生成某一层的错缝条石布局。
 * 块材在 {0,1} 上环形排列：跨过 u=0/1 接缝的块左右两侧取同一 id，
 * 避免每个开间边界出现一条贯穿全高的对齐竖缝。
 */
function buildLedgerRow(size: number, bayWidth: number, seed: number, row: number, scale = 1): LedgerRow {
  // 目标块宽 0.42~0.72m：贴近参考图中长宽比约 2.5:1 的条石
  const targetW = (0.42 + 0.3 * hashInt(row, 0, seed + 51)) * scale
  // count 最小 1：石块尺寸拉到 10× 时一个开间就是一整块大石板
  const count = clampInt(bayWidth / targetW, 1, 24)
  const weights: number[] = []
  let sum = 0
  for (let i = 0; i < count; i++) {
    const w = 0.55 + 0.9 * hashInt(i, row, seed + 52)
    weights.push(w)
    sum += w
  }
  // 累积边界 cum[0]=0 … cum[count]=1
  const cum: number[] = [0]
  for (let i = 0; i < count; i++) cum.push(cum[i] + weights[i] / sum)
  cum[count] = 1

  // 每层随机错缝偏移，块宽不同 + 偏移不同 → 竖缝自然错开
  const offset = hashInt(row, 2, seed + 58)
  const left = new Float32Array(size)
  const right = new Float32Array(size)
  const id = new Float32Array(size)
  let block = 0
  let prevRel = -1
  for (let t = 0; t < size; t++) {
    const u = (t + 0.5) / size
    const rel = (u - offset + 1) % 1
    // rel 在 u 跨过 offset 时回绕，块指针需要重置
    if (rel < prevRel) block = 0
    prevRel = rel
    while (block < count - 1 && rel >= cum[block + 1]) block++
    left[t] = (cum[block] + offset) % 1
    right[t] = (cum[block + 1] + offset) % 1
    id[t] = hashInt(block, row, seed + 53)
  }
  return { left, right, id }
}

/** 三通道归一化（烘焙方向光用） */
function normalize3(x: number, y: number, z: number): Rgb {
  const len = Math.hypot(x, y, z) || 1
  return [x / len, y / len, z / len]
}

/**
 * 深青灰劈裂板岩文化石（参考实物图）：
 * - 横向错缝条石，块宽 0.42~0.72m、层高约 0.2m；
 * - 每块石板前后落差明显，四周 3~4px 倒角，缝槽深、露浆线细（约 12mm）；
 * - 石面是若干块「劈裂面片」（抖动网格 Voronoi）：每块面片有自己的高度等级与平面倾角，
 *   面片内部沿倾角平整起伏、棱口是锐利台阶；石块尺寸放大时面片随之下调密度，
 *   并同步加强倾角 / 倒角 / 烘焙斜率，保证大石板依然有清晰的劈裂凸起；
 * - 颜色分两遍生成：第一遍写反照率与高度，第二遍用高度图求局部坡度做方向光烘焙。
 *   远景 mipmap 会抹平法线贴图，但烘焙进色图的受光 / 自阴影能保留石板的体积感。
 */
function fillSlateLedger(surface: StoneSurface, input: StoneSurfaceInput): void {
  const { size, bayWidth, floorHeight, seed } = input
  /** 石块尺寸倍数：1 为默认（层高约 0.2m、块宽 0.42~0.72m），面板滑块可实时调整到 10× */
  const scale = Math.min(10, Math.max(0.5, Number(input.stoneScale) || 1))
  /** 层高约 0.2m × 尺寸倍数；行数上限按每行至少 10px 计算，避免小石块被挤成一条缝 */
  const rows = clampInt(floorHeight / (0.2 * scale), 2, Math.max(8, Math.floor(size / 10)))
  const rowH = floorHeight / rows
  /** 放大倍数归一化到 0~1（1× → 0，10× → 1），用于同步强化起伏 */
  const reliefT = clamp01(Math.log2(scale) / Math.log2(10))
  /** 劈裂面片格数随石块尺寸反向缩放，但保留下限：大石板内部仍有足够的劈裂面坡度 */
  const facetU = clampInt(Math.round(46 / Math.pow(scale, 0.55)), 14, 64)
  const facetV = clampInt(Math.round(40 / Math.pow(scale, 0.55)), 12, 56)
  /**
   * 面片棱口宽度（格为单位）：edge 以「格」计，按固定约 2.5px 换算成格宽，
   * 保证石块放大后面片变大、棱口仍是一条细锐劈痕，不会被一起拉宽成沟。
   */
  const facetCrevice = Math.min(0.4, (2.5 * facetU) / size)
  /** 面片整体高度摆幅：放大石块时同步抬高，避免大石板内部显得平整 */
  const facetAmp = 0.18 + 0.06 * reliefT
  /** 面片平面倾角幅度：放大石块时明显加强，大石板的每块劈裂面才有独立朝向 */
  const facetTilt = 0.24 + 0.26 * reliefT
  /** 露浆缝宽度（米）：按贴图分辨率保证约 1.3px，太细会在 mipmap 里断成虚线 */
  const pxPerMeter = size / Math.max(bayWidth, floorHeight)
  const jointM = Math.min(rowH * 0.18, Math.max(0.012, 1.3 / pxPerMeter))
  /** 石板倒角宽度（米）：放大石块时加宽倒角，大石板的边缘才有分量 */
  const bevelM = Math.max(0.025, (3.5 + 4 * reliefT) / pxPerMeter)

  const rowData: LedgerRow[] = []
  for (let row = 0; row < rows; row++) rowData.push(buildLedgerRow(size, bayWidth, seed, row, scale))
  // 劈裂面片网格 + 复用采样对象（避免逐像素分配）
  const facets = buildFacetGrid(facetU, facetV, seed + 64, facetCrevice)
  const facet: FacetSample = { level: 0, slope: 0, inner: 0 }

  // 深青灰石面色阶（参考图：亮面偏青灰、暗面接近黑色，块间明度差明显）
  const paletteLight: Rgb = [140, 148, 156]
  const paletteMid: Rgb = [110, 118, 127]
  const paletteDark: Rgb = [66, 74, 83]
  // 少量风化偏暖的条石
  const paletteWarm: Rgb = [116, 108, 98]
  /** 勾缝（露浆）颜色：浅米灰 */
  const mortar: Rgb = [204, 196, 182]
  /** 缝像素掩码：第二遍烘焙时勾缝不受邻石陡坡影响，保持浅色露浆 */
  const jointMask = new Uint8Array(size * size)

  // ── 第一遍：反照率 + 高度 + 粗糙度 / AO
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size
    const fy = v * rows
    const row = Math.min(rows - 1, Math.floor(fy))
    const frac = fy - row
    const rowInfo = rowData[row]
    // 画布 y 向下 = 世界向下（canvas 纹理默认 flipY），所以 frac=0 一侧是石板顶边
    const toTopEdge = frac * rowH
    const toBottomEdge = (1 - frac) * rowH

    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size
      // 左右边界按环形距离计算，跨接缝的块两侧仍取到同一条缝
      const dl = Math.abs(u - rowInfo.left[x])
      const dr = Math.abs(u - rowInfo.right[x])
      const dLeft = Math.min(dl, 1 - dl) * bayWidth
      const dRight = Math.min(dr, 1 - dr) * bayWidth
      const dist = Math.min(dLeft, dRight, toTopEdge, toBottomEdge)

      const id = rowInfo.id[x]
      // 块间色差：大部分落在中深灰，少量偏亮或偏暖
      let color: Rgb
      if (id > 0.9) color = mixRgb(paletteMid, paletteWarm, 0.4)
      else if (id > 0.55) color = mixRgb(paletteMid, paletteLight, (id - 0.55) * 1.4)
      else color = mixRgb(paletteDark, paletteMid, id * 1.8)

      // 劈裂面片：每块石板由若干带各自朝向的平整劈裂面拼成，面片交界是锐利台阶
      facets.sample(u, v, facet)
      /** 面片高度等级：每个面片落在不同高度，形成前后错落 */
      const levelT = facet.level

      // 层理劈痕 + 中频起伏 + 凿面颗粒 + 逐像素颗粒
      // ridge 沿层理方向（v 高频、u 低频）生成水平条纹，这是劈裂板岩最典型的表面特征；
      // chisel 是高频凿痕：格宽约 4px，任何缩放倍数下都能提供细碎的凸起
      const ridge = valueNoise(u * 14, v * 96, 14, 96, seed + 61) - 0.5
      const fine = valueNoise(u * 34, v * 34, 34, 34, seed + 62) - 0.5
      const chisel = valueNoise(u * 128, v * 128, 128, 128, seed + 67) - 0.5
      const grain = hashInt(x, y, seed + 63) - 0.5

      // 每块石头凸出的厚度不同；放大石块时前后落差同步加大，大石板之间层次更明显
      const stoneDepth = (id - 0.5) * (0.12 + 0.08 * reliefT)

      // 石面高度：面片等级 + 面片自身倾角 + 棱口凹陷 + 细碎起伏
      // 倾角让每块劈裂面有独立朝向，放大后能看出「一块块面」而不是平贴色块
      const faceHeight =
        0.34 -
        0.03 * reliefT +
        stoneDepth +
        levelT * facetAmp +
        facet.slope * facetTilt -
        (1 - facet.inner) * 0.025 +
        fine * 0.045 +
        ridge * 0.04 +
        chisel * 0.03 +
        grain * 0.008

      // 崩边：噪声扰动缝线，让石面边缘不规则并露出浅色露浆
      // 扰动幅度小于 tile 边界像素到缝心的距离，保证左右边界仍可无缝拼接
      const chip = valueNoise(u * 240, v * 240, 240, 240, seed + 65)
      const eroded = dist + (chip - 0.5) * 0.007
      const bevel = ramp(eroded, jointM, jointM + bevelM)
      const height = 0.2 + (faceHeight - 0.2) * bevel

      // 反照率：面片明暗 + 颗粒；方向光与自阴影在第二遍按高度图统一烘焙
      // 面片明暗只保留少量（几何倾角已提供主要对比），否则会叠成花斑
      const tone = 1 + (levelT - 0.5) * 0.16 + fine * 0.045 + ridge * 0.05 + chisel * 0.02 + grain * 0.03
      let r = color[0] * tone
      let g = color[1] * tone
      let b = color[2] * tone

      let roughness = 0.86 + (ridge + 0.5) * 0.07 + (levelT - 0.5) * 0.05
      const contact = 1 - ramp(dist, jointM, jointM + 0.02)
      let ao = 1 - 0.45 * contact

      const index = y * size + x
      if (eroded < jointM) {
        // 浅米色露浆缝：缝底最深，中心最暗、靠近石面渐亮（关于缝心对称，保证平铺连续）
        const t = clamp01(eroded / jointM)
        const mortarShade = 0.62 + 0.32 * t
        r = mortar[0] * mortarShade
        g = mortar[1] * mortarShade
        b = mortar[2] * mortarShade
        roughness = 0.97
        ao = 0.3
        jointMask[index] = 1
      }

      surface.rgb[index * 3] = r
      surface.rgb[index * 3 + 1] = g
      surface.rgb[index * 3 + 2] = b
      surface.height[index] = Math.min(255, Math.max(0, height * 255))
      surface.roughness[index] = Math.min(255, Math.max(0, roughness * 255))
      surface.ao[index] = Math.min(255, Math.max(0, ao * 255))
    }
  }

  // ── 第二遍：用高度图求局部坡度做方向光烘焙
  // 与法线贴图同源、同向，保证色图上的受光面与材质实际受光一致；
  // 光照从左上偏上打来，石板顶边倒角受光、底边倒角与缝口形成自阴影。
  // 放大石块时面片变宽、坡度变缓，同步提高斜率放大系数，保证大石板仍有清晰起伏。
  const kBake = 6 + 8 * reliefT
  const light = normalize3(-0.42, 0.62, 0.66)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const index = y * size + x
      // 与 heightToNormalCanvas 同一约定：nx 沿 u（画布向右）、ny 沿 v（世界向上）
      const hL = surface.height[y * size + wrapIndex(x - 1, size)] / 255
      const hR = surface.height[y * size + wrapIndex(x + 1, size)] / 255
      const hUp = surface.height[wrapIndex(y - 1, size) * size + x] / 255
      const hDown = surface.height[wrapIndex(y + 1, size) * size + x] / 255
      const nx = hL - hR
      const ny = hDown - hUp
      const nz = 1 / kBake
      const len = Math.hypot(nx, ny, nz)
      const lambert = Math.max(
        0,
        (nx / len) * light[0] + (ny / len) * light[1] + (nz / len) * light[2],
      )
      // 勾缝在邻石陡坡之间，用固定亮度避免被算成侧壁
      const shade = jointMask[index] ? 1 : 0.58 + 0.72 * lambert
      const ao = jointMask[index] ? 0.92 : 0.72 + 0.28 * (surface.ao[index] / 255)
      const gain = shade * ao
      surface.rgb[index * 3] = surface.rgb[index * 3] * gain
      surface.rgb[index * 3 + 1] = surface.rgb[index * 3 + 1] * gain
      surface.rgb[index * 3 + 2] = surface.rgb[index * 3 + 2] * gain
    }
  }
}

/**
 * 生成石材表面数据；`none` 返回 null（调用方沿用纯色墙面逻辑）。
 */
export function createStoneSurface(pattern: FacadeStonePattern, input: StoneSurfaceInput): StoneSurface | null {
  if (pattern === 'none') return null
  const surface = createSurface(input.size)
  if (pattern === 'granite_white') fillGranite(surface, input, 'white')
  else if (pattern === 'granite_gray') fillGranite(surface, input, 'gray')
  else if (pattern === 'slate_ledger') fillSlateLedger(surface, input)
  else fillCrazyPaving(surface, input)
  return surface
}
