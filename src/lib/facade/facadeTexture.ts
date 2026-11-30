/**
 * 程序化立面贴图生成
 *
 * 一个模块 tile 覆盖「一个开间 × 一个层高」，配合平铺参数在整栋建筑上重复，
 * 即可在任意长度的墙面上保持真实比例（窗格不随墙长拉伸）。
 *
 * 输出通道（与 design.md 的通道打包约定一致）：
 * - color：墙板、窗框、玻璃、竖梃投影、楼层腰线与窗台
 * - normal：由高度图 Sobel 梯度得到的窗框凹凸（强度与 revealDepth 联动）
 * - emissive：按 seed 稳定点亮的窗格（仅 emissiveIntensity > 0 时生成）
 * - orm：R = AO（窗洞内凹 / 楼层交界 / 角部）、G = roughness、B = metalness
 *
 * 另生成元素 trimsheet（2×2 atlas：金属框 / 石材带 / 百叶 / 玻璃），
 * 供 facadeRelief 的几何附件按 UV 分区取样，避免为附件额外加载位图资产。
 *
 * 生成逻辑只依赖 Canvas 2D，编辑器与 standalone-engine 共用同一份实现。
 */
import type { FacadeFaceConfig, FacadeStyle } from '../../shared/types'
import {
  FACADE_CACHE_LIMIT,
  FACADE_TEXTURE_SIZE,
  facadeCacheKey,
  normalizeFacadeConfig,
  normalizeFacadeProfile,
} from './facadeTypes'
import { applySurfaceGrain } from '../view3d/materials/detail/surfaceGrain'
import { hashLattice, sampleNoise } from '../view3d/materials/detail/noise'
import { createStoneSurface, type StoneSurface } from './facadeStone'

export interface FacadeCanvases {
  color: HTMLCanvasElement
  normal: HTMLCanvasElement | null
  emissive: HTMLCanvasElement | null
  /** ORM 打包：R=AO、G=roughness、B=metalness */
  orm: HTMLCanvasElement
  /** 清漆遮罩（clearcoatMap 的 R 通道）：玻璃区 1，其余 0 */
  coat: HTMLCanvasElement
  /** 元素 trimsheet（几何附件取样） */
  trimsheet: FacadeTrimsheet
}

export interface FacadeTrimsheet {
  color: HTMLCanvasElement
  /** 与主立面同格式的 ORM（R=AO、G=roughness、B=metalness） */
  orm: HTMLCanvasElement
}

/** trimsheet 分区：2×2 atlas，按 UV 坐标（v 向上）声明 */
export type FacadeTrimKey = 'metal' | 'stone' | 'louver' | 'glass'

export interface FacadeTrimRegion {
  u0: number
  v0: number
  size: number
}

export const FACADE_TRIM_REGIONS: Record<FacadeTrimKey, FacadeTrimRegion> = {
  metal: { u0: 0, v0: 0.5, size: 0.5 },
  stone: { u0: 0.5, v0: 0.5, size: 0.5 },
  louver: { u0: 0, v0: 0, size: 0.5 },
  glass: { u0: 0.5, v0: 0, size: 0.5 },
}

interface FacadeStyleShape {
  /** 窗格横向分格数 */
  cols: number
  /** 窗格纵向分格数 */
  rows: number
  /** 窗框厚度（相对窗洞短边） */
  frameRatio: number
  /** 窗顶距本层顶部（真实米） */
  headGap: number
  /** 楼板带高度（相对层高，档案缺省时回退） */
  slabBand: number
  /** 亮窗概率 */
  litChance: number
}

const STYLE_SHAPES: Record<FacadeStyle, FacadeStyleShape> = {
  factory: { cols: 3, rows: 2, frameRatio: 0.09, headGap: 0.6, slabBand: 0.08, litChance: 0.35 },
  residential: { cols: 2, rows: 1, frameRatio: 0.1, headGap: 0.5, slabBand: 0.06, litChance: 0.5 },
  office: { cols: 1, rows: 1, frameRatio: 0.045, headGap: 0.35, slabBand: 0.14, litChance: 0.42 },
  hospital: { cols: 2, rows: 2, frameRatio: 0.075, headGap: 0.55, slabBand: 0.05, litChance: 0.4 },
  curtain_wall: { cols: 1, rows: 1, frameRatio: 0.04, headGap: 0.25, slabBand: 0.1, litChance: 0.4 },
  concrete_punched: { cols: 2, rows: 1, frameRatio: 0.08, headGap: 0.6, slabBand: 0.12, litChance: 0.4 },
  brutalist_banded: { cols: 2, rows: 1, frameRatio: 0.06, headGap: 0.5, slabBand: 0.2, litChance: 0.42 },
  brick_apartment: { cols: 2, rows: 1, frameRatio: 0.1, headGap: 0.5, slabBand: 0.06, litChance: 0.5 },
  stone_office: { cols: 2, rows: 1, frameRatio: 0.07, headGap: 0.45, slabBand: 0.12, litChance: 0.42 },
}

/** 模块尺寸（真实米）：纹理分区与几何附件共用同一套计算，避免各自取整 */
export interface FacadeModuleMetrics {
  bayWidth: number
  floorHeight: number
  windowWidth: number
  windowHeight: number
  windowBottom: number
  windowTop: number
  headGap: number
  cols: number
  rows: number
}

export function facadeModuleMetrics(config: FacadeFaceConfig): FacadeModuleMetrics {
  const shape = STYLE_SHAPES[config.style] ?? STYLE_SHAPES.office
  const bayWidth = Math.max(0.4, Number(config.bayWidth) || 3)
  const floorHeight = Math.max(0.4, Number(config.floorHeight) || 3)
  // 窗墙比 0 = 整面墙不开窗（面板允许的最小值），此时窗宽窗高均为 0
  const ratioRaw = Number(config.windowRatio)
  const windowRatio = Number.isFinite(ratioRaw) ? Math.max(0, Math.min(0.8, ratioRaw)) : 0.5
  const windowWidth = windowRatio <= 0 ? 0 : Math.min(bayWidth * 0.92, Math.max(0.3, windowRatio * bayWidth))
  const windowBottom = Math.max(0, Math.min(Number(config.sillHeight) || 0, floorHeight - 0.4))
  const windowHeight = windowWidth <= 0 ? 0 : Math.max(0.3, floorHeight - windowBottom - shape.headGap)
  return {
    bayWidth,
    floorHeight,
    windowWidth,
    windowHeight,
    windowBottom,
    windowTop: windowBottom + windowHeight,
    headGap: shape.headGap,
    cols: shape.cols,
    rows: shape.rows,
  }
}

function createCanvas(size = FACADE_TEXTURE_SIZE): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  return canvas
}

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (!m) return [255, 255, 255]
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function rgbToCss(r: number, g: number, b: number, alpha = 1): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v)))
  return alpha >= 1 ? `rgb(${c(r)}, ${c(g)}, ${c(b)})` : `rgba(${c(r)}, ${c(g)}, ${c(b)}, ${alpha})`
}

/** ratio > 0 提亮，< 0 压暗 */
function shade(hex: string, ratio: number): string {
  const [r, g, b] = hexToRgb(hex)
  if (ratio >= 0) {
    return rgbToCss(r + (255 - r) * ratio, g + (255 - g) * ratio, b + (255 - b) * ratio)
  }
  const k = 1 + ratio
  return rgbToCss(r * k, g * k, b * k)
}

/**
 * 窗后室内色：无论档案里的窗色多亮，都压到深蓝灰区间。
 *
 * 参考真实街景，透过幕墙看到的是偏冷的室内纵深，而不是档案里那种浅蓝平涂。
 * 这里同时兜底历史工程里保存的浅色窗配置（预设改动不会回溯已存场景）。
 */
function glassInteriorRgb(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb(hex)
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  const maxLuminance = 0.26
  const k = luminance <= maxLuminance ? 1 : maxLuminance / Math.max(0.001, luminance)
  // 压暗后向冷蓝灰靠拢：保留一点原色相，同时避免整面窗变成中性灰
  const coldMix = 0.4
  return [
    (r * k) * (1 - coldMix) + 66 * coldMix,
    (g * k) * (1 - coldMix) + 90 * coldMix,
    (b * k) * (1 - coldMix) + 104 * coldMix,
  ]
}

function mulberry32(seed: number): () => number {
  let t = seed >>> 0
  return () => {
    t += 0x6d2b79f5
    let r = Math.imul(t ^ (t >>> 15), t | 1)
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61)
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
}

interface FacadeLayout {
  size: number
  pxPerMeterX: number
  pxPerMeterY: number
  /** 是否有窗（窗墙比 0 时整面墙不开窗） */
  hasWindow: boolean
  mullionPx: number
  windowX: number
  windowY: number
  windowW: number
  windowH: number
  framePx: number
  glassX: number
  glassY: number
  glassW: number
  glassH: number
  sillPx: number
}

function computeLayout(config: FacadeFaceConfig, size = FACADE_TEXTURE_SIZE): FacadeLayout {
  const metrics = facadeModuleMetrics(config)
  const pxPerMeterX = size / metrics.bayWidth
  const pxPerMeterY = size / metrics.floorHeight

  const hasWindow = metrics.windowWidth > 0 && metrics.windowHeight > 0
  const windowW = hasWindow ? Math.max(4, metrics.windowWidth * pxPerMeterX) : 0
  const windowH = hasWindow ? Math.max(4, metrics.windowHeight * pxPerMeterY) : 0
  const windowX = (size - windowW) / 2
  // 以层底为基准：窗底 = sillHeight，窗顶 = 层高 - headGap
  const windowY = hasWindow ? Math.max(1, size - metrics.windowTop * pxPerMeterY) : 0

  const framePx = hasWindow
    ? Math.max(1.5, STYLE_SHAPES[config.style].frameRatio * Math.min(windowW, windowH))
    : 0
  const profile = normalizeFacadeProfile(config, config.style)
  return {
    size,
    pxPerMeterX,
    pxPerMeterY,
    hasWindow,
    mullionPx: Math.max(1, Math.min(size * 0.2, profile.mullionWidth * pxPerMeterX)),
    windowX,
    windowY,
    windowW,
    windowH,
    framePx,
    glassX: windowX + framePx,
    glassY: windowY + framePx,
    glassW: hasWindow ? Math.max(1, windowW - framePx * 2) : 0,
    glassH: hasWindow ? Math.max(1, windowH - framePx * 2) : 0,
    sillPx: hasWindow ? Math.max(2, Math.min(pxPerMeterY * 0.14, windowY + windowH)) : 0,
  }
}

/**
 * 无窗时的金属板墙：玻璃幕墙 / 写字楼
 *
 * 窗墙比 0 时这两类风格不会退化成石材或涂料墙，而是一整面金属板（铝板 / 氟碳喷涂）。
 * 金属板的质感必须由 metalness + 低粗糙度 + 环境反射承担：
 * 沿用涂料的 0.92 粗糙度、0 金属度，无论颜色多亮都只会像一块水泥腻子。
 * 石材样式优先于金属板（用户显式选了石材花色时按石材走）。
 */
function isMetalPanelWall(config: FacadeFaceConfig, layout: FacadeLayout, stone: StoneSurface | null): boolean {
  if (stone || layout.hasWindow) return false
  return config.style === 'curtain_wall' || config.style === 'office'
}

/** 玻璃分格（mullion）线位置，供颜色图 / 高度图 / ORM 共用 */
function mullionPositions(start: number, length: number, count: number): number[] {
  const out: number[] = []
  for (let i = 1; i < count; i++) out.push(start + (length * i) / count)
  return out
}

function drawColorCanvas(
  config: FacadeFaceConfig,
  layout: FacadeLayout,
  detail: boolean,
  stone: StoneSurface | null,
): HTMLCanvasElement {
  const canvas = createCanvas(layout.size)
  const ctx = canvas.getContext('2d')!
  const shape = STYLE_SHAPES[config.style]
  const { size } = layout

  // 墙面底色：石材样式直接铺逐像素石材颜色，否则用纯色墙板
  if (stone) {
    paintStoneColor(ctx, stone)
  } else {
    ctx.fillStyle = config.wallColor
    ctx.fillRect(0, 0, size, size)
  }

  // 竖梃投影：跨 tile 接缝，左右各画一半，相邻 tile 拼接成完整竖梃
  const halfMullion = layout.mullionPx / 2
  ctx.fillStyle = stone ? 'rgba(0, 0, 0, 0.06)' : shade(config.wallColor, -0.1)
  ctx.fillRect(0, 0, halfMullion, size)
  ctx.fillRect(size - halfMullion, 0, halfMullion, size)

  // 工厂：底部踢脚线，增强工业感
  if (config.style === 'factory') {
    ctx.fillStyle = shade(config.wallColor, -0.1)
    ctx.fillRect(0, size - Math.max(2, size * 0.03), size, Math.max(2, size * 0.03))
  }
  // 居民楼 / 医院：底部踢脚线
  if (config.style === 'residential' || config.style === 'hospital') {
    ctx.fillStyle = shade(config.wallColor, -0.1)
    ctx.fillRect(0, size - Math.max(2, size * 0.03), size, Math.max(2, size * 0.03))
  }

  // 窗洞（窗框）：窗墙比为 0 时整面墙不开窗，只保留石材 / 墙板
  if (layout.hasWindow) {
    ctx.fillStyle = config.frameColor
    ctx.fillRect(layout.windowX, layout.windowY, layout.windowW, layout.windowH)

    // 玻璃：这里只画「窗后的室内背景」。
    // 真实玻璃的明暗来自环境反射与透射，贴图里再画反光条会随视角穿帮，
    // 因此保持深色，仅保留一点室内进深渐变。
    const interiorRgb = glassInteriorRgb(config.glassColor)
    const [ir, ig, ib] = interiorRgb
    const interior = ctx.createLinearGradient(0, layout.glassY, 0, layout.glassY + layout.glassH)
    interior.addColorStop(0, rgbToCss(ir * 1.18, ig * 1.18, ib * 1.18))
    interior.addColorStop(0.45, rgbToCss(ir, ig, ib))
    interior.addColorStop(1, rgbToCss(ir * 0.55, ig * 0.55, ib * 0.55))
    ctx.fillStyle = interior
    ctx.fillRect(layout.glassX, layout.glassY, layout.glassW, layout.glassH)

    // 分格（mullion）：按档案的竖梃宽度绘制
    ctx.fillStyle = config.frameColor
    const lineW = Math.max(1, layout.mullionPx)
    for (const x of mullionPositions(layout.glassX, layout.glassW, shape.cols)) {
      ctx.fillRect(x - lineW / 2, layout.glassY, lineW, layout.glassH)
    }
    for (const y of mullionPositions(layout.glassY, layout.glassH, shape.rows)) {
      ctx.fillRect(layout.glassX, y - lineW / 2, layout.glassW, lineW)
    }

    // 窗台（下方浅色压边）
    ctx.fillStyle = shade(config.frameColor, 0.35)
    ctx.fillRect(layout.windowX - layout.framePx, layout.windowY + layout.windowH, layout.windowW + layout.framePx * 2, layout.sillPx)

    // 窗洞内凹阴影（顶部与两侧）：石材上固定用黑色阴影，避免被墙面色染色
    ctx.fillStyle = stone ? 'rgba(0, 0, 0, 0.22)' : rgbToCss(...hexToRgb(config.wallColor), 0.22)
    ctx.fillRect(layout.windowX, layout.windowY, layout.windowW, Math.max(1, layout.framePx * 0.8))
    ctx.fillRect(layout.windowX, layout.windowY, Math.max(1, layout.framePx * 0.6), layout.windowH)
  }

  // ★ 近景写实：叠加细砂颗粒与雨水冲刷痕，避免墙面在近景下仍是纯色平涂
  if (detail) {
    const colorImage = ctx.getImageData(0, 0, size, size)
    applySurfaceGrain(colorImage.data, size, size, {
      strength: 0.05,
      streak: 0.05,
      patchCycles: 4,
      seed: config.seed,
    })
    ctx.putImageData(colorImage, 0, 0)
  }

  return canvas
}

function drawHeightCanvas(config: FacadeFaceConfig, layout: FacadeLayout, stone: StoneSurface | null): HTMLCanvasElement {
  const canvas = createCanvas(layout.size)
  const ctx = canvas.getContext('2d')!
  const shape = STYLE_SHAPES[config.style]
  const { size } = layout

  // 墙板：石材铺逐像素高度（板块起伏 / 勾缝凹陷直接进入法线），否则用平面高值
  if (stone) {
    paintStoneHeight(ctx, stone)
  } else {
    ctx.fillStyle = 'rgb(200, 200, 200)'
    ctx.fillRect(0, 0, size, size)
  }
  // 竖梃投影：略高
  const halfMullion = layout.mullionPx / 2
  ctx.fillStyle = 'rgb(215, 215, 215)'
  ctx.fillRect(0, 0, halfMullion, size)
  ctx.fillRect(size - halfMullion, 0, halfMullion, size)

  if (layout.hasWindow) {
    // 窗框：略高于墙面
    ctx.fillStyle = 'rgb(170, 170, 170)'
    ctx.fillRect(layout.windowX, layout.windowY, layout.windowW, layout.windowH)
    // 玻璃：低值（凹陷）
    ctx.fillStyle = 'rgb(28, 28, 28)'
    ctx.fillRect(layout.glassX, layout.glassY, layout.glassW, layout.glassH)

    // 分格线：凸起
    ctx.fillStyle = 'rgb(190, 190, 190)'
    const lineW = Math.max(1, layout.mullionPx)
    for (const x of mullionPositions(layout.glassX, layout.glassW, shape.cols)) {
      ctx.fillRect(x - lineW / 2, layout.glassY, lineW, layout.glassH)
    }
    for (const y of mullionPositions(layout.glassY, layout.glassH, shape.rows)) {
      ctx.fillRect(layout.glassX, y - lineW / 2, layout.glassW, lineW)
    }

    // 窗台：最高
    ctx.fillStyle = 'rgb(232, 232, 232)'
    ctx.fillRect(layout.windowX - layout.framePx, layout.windowY + layout.windowH, layout.windowW + layout.framePx * 2, layout.sillPx)
  }
  return canvas
}

/**
 * 高度图 → 切线空间法线（Sobel 梯度，环绕采样避免平铺接缝）
 *
 * `reliefScale` 是「归一化高度 → 切线空间斜率」的放大系数：高度图是无量纲的 0~1 数据，
 * 平直勾缝的花岗岩用 1 即可；劈裂板岩这类整面起伏的石材，石面内部坡度只有几度，
 * 不放大在材质球上几乎看不出凹凸，因此按石材样式给 1.4~2.6 的系数。
 */
function heightToNormalCanvas(height: HTMLCanvasElement, strength: number, reliefScale = 1): HTMLCanvasElement {
  const size = height.width
  const srcCtx = height.getContext('2d')!
  const src = srcCtx.getImageData(0, 0, size, size).data
  const canvas = createCanvas(size)
  const ctx = canvas.getContext('2d')!
  const out = ctx.createImageData(size, size)
  const k = (1 + Math.max(0, Math.min(1, strength)) * 5) * reliefScale

  const at = (x: number, y: number) => {
    const xi = ((x % size) + size) % size
    const yi = ((y % size) + size) % size
    return src[(yi * size + xi) * 4] / 255
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // 法线约定：切线空间 u→右、v→上（画布 y 向下，v 与画布 y 相反）。
      // 高度 h 的法线是 (-∂h/∂u, -∂h/∂v, 1)，
      // 因此 x 方向直接用差分、y 方向取反；两者都反会把石板变成「凹陷」，凸起感全失。
      const dx = (at(x - 1, y) - at(x + 1, y)) * k
      const dy = (at(x, y - 1) - at(x, y + 1)) * k
      let nx = dx
      let ny = -dy
      let nz = 1
      const len = Math.hypot(nx, ny, nz) || 1
      nx /= len
      ny /= len
      nz /= len
      const i = (y * size + x) * 4
      out.data[i] = (nx * 0.5 + 0.5) * 255
      out.data[i + 1] = (ny * 0.5 + 0.5) * 255
      out.data[i + 2] = (nz * 0.5 + 0.5) * 255
      out.data[i + 3] = 255
    }
  }
  ctx.putImageData(out, 0, 0)
  return canvas
}

function drawEmissiveCanvas(config: FacadeFaceConfig, layout: FacadeLayout): HTMLCanvasElement {
  const canvas = createCanvas(layout.size)
  const ctx = canvas.getContext('2d')!
  const shape = STYLE_SHAPES[config.style]
  const rng = mulberry32(config.seed * 977 + 13)

  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, layout.size, layout.size)

  // 无窗（窗墙比 0）时不亮灯
  if (!layout.hasWindow) return canvas

  const cellW = layout.glassW / shape.cols
  const cellH = layout.glassH / shape.rows
  const inset = Math.max(1, layout.framePx * 0.6)

  for (let row = 0; row < shape.rows; row++) {
    for (let col = 0; col < shape.cols; col++) {
      if (rng() > shape.litChance) continue
      const brightness = 0.72 + rng() * 0.28
      ctx.fillStyle = rgbToCss(255, 243, 214, brightness)
      ctx.fillRect(
        layout.glassX + col * cellW + inset,
        layout.glassY + row * cellH + inset,
        Math.max(1, cellW - inset * 2),
        Math.max(1, cellH - inset * 2),
      )
    }
  }
  return canvas
}

/** 点到矩形内部边界的距离（在矩形外返回负值） */
function innerEdgeDistance(px: number, py: number, rx: number, ry: number, rw: number, rh: number): number {
  return Math.min(px - rx, rx + rw - px, py - ry, ry + rh - py)
}

/**
 * ORM 打包（R=AO / G=roughness / B=metalness）。
 *
 * AO：窗洞内凹边缘、楼层腰线交界与 tile 角部；强度由档案 `aoStrength` 控制。
 * roughness / metalness 按材质区域填充，材质标量固定为 1，由贴图决定最终值。
 */
function drawOrmCanvas(
  config: FacadeFaceConfig,
  layout: FacadeLayout,
  detail: boolean,
  stone: StoneSurface | null,
): HTMLCanvasElement {
  const profile = normalizeFacadeProfile(config, config.style)
  const shape = STYLE_SHAPES[config.style]
  const size = layout.size
  const canvas = createCanvas(size)
  const ctx = canvas.getContext('2d')!
  const image = ctx.createImageData(size, size)
  const data = image.data

  const aoK = Math.max(0, Math.min(1, profile.aoStrength))
  const pxY = Math.max(1, layout.pxPerMeterY)
  const falloffReveal = 0.12 * pxY
  const falloffCorner = Math.max(2, 0.06 * pxY)
  // 窗墙比 0 的幕墙 / 写字楼：整面金属板，粗糙度低、金属度高才会映出环境
  const metalWall = isMetalPanelWall(config, layout, stone)

  const lineW = Math.max(1, layout.mullionPx)
  const mullionsX = mullionPositions(layout.glassX, layout.glassW, shape.cols)
  const mullionsY = mullionPositions(layout.glassY, layout.glassH, shape.rows)
  const sillY = layout.windowY + layout.windowH

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inGlass = x >= layout.glassX && x < layout.glassX + layout.glassW && y >= layout.glassY && y < layout.glassY + layout.glassH
      const inWindow = x >= layout.windowX && x < layout.windowX + layout.windowW && y >= layout.windowY && y < layout.windowY + layout.windowH
      const inSill = x >= layout.windowX - layout.framePx && x < layout.windowX + layout.windowW + layout.framePx && y >= sillY && y < sillY + layout.sillPx
      let onGrid = false
      if (inGlass) {
        for (const gx of mullionsX) if (Math.abs(x - gx) <= lineW / 2) { onGrid = true; break }
        if (!onGrid) for (const gy of mullionsY) if (Math.abs(y - gy) <= lineW / 2) { onGrid = true; break }
      }

      // 金属板墙走缎面铝板（金属度 0.85 / 粗糙度 0.3），其余墙面保持涂料或石材
      let roughness = metalWall ? 0.3 : 0.92
      let metalness = metalWall ? 0.85 : 0
      if (stone) {
        // 石材：墙面逐像素粗糙度，窗框 / 窗台 / 玻璃仍按材质分区覆盖
        roughness = stone.roughness[y * size + x] / 255
      }
      if (inGlass) {
        // 镜面玻璃：粗糙度压到 0.05 以下，反射必须是清晰的（不再叠加粗糙度噪声）
        roughness = Math.min(0.05, Math.max(0.01, profile.glassRoughness))
        // 玻璃的反射强度由金属度承担（three 会用 scene.environmentIntensity 覆盖逐材质 envMapIntensity）：
        // 0.3 用于模拟镀膜玻璃，远端没有透射面片时也能映出天空/街景；
        // 上限 0.3 是为了兜底历史工程里保存的高金属度窗色配置，避免又变回金属漆。
        metalness = Math.min(0.3, profile.glassMetalness)
      } else if (inWindow) {
        roughness = 0.42
        metalness = config.windowFrameMetalness
      }
      if (onGrid) {
        roughness = 0.38
        metalness = config.windowFrameMetalness
      }
      if (inSill) {
        roughness = 0.55
        metalness = config.windowFrameMetalness * 0.45
      }

      // AO：石材自身的缝内遮蔽作为基底，再叠加窗洞 / 角部遮蔽
      let ao = stone ? stone.ao[y * size + x] / 255 : 1
      const glassEdge = innerEdgeDistance(x, y, layout.glassX, layout.glassY, layout.glassW, layout.glassH)
      if (inGlass) {
        ao *= 1 - aoK * 0.4 * Math.exp(-Math.max(0, glassEdge) / falloffReveal)
      } else if (inWindow) {
        ao *= 1 - aoK * 0.3 * Math.exp(-Math.max(0, glassEdge) / falloffReveal)
      } else if (layout.hasWindow) {
        // 窗洞外围的接触阴影
        const dy = Math.max(0, layout.windowY - y, y - sillY)
        const dx = Math.max(0, layout.windowX - x, x - (layout.windowX + layout.windowW))
        const d = Math.max(dx, dy)
        if (d < falloffReveal * 3) ao *= 1 - aoK * 0.3 * Math.exp(-d / (falloffReveal * 1.5))
      }
      // AO：tile 左右角部（随平铺周期重复，形成竖向转角阴影）
      const cornerDist = Math.min(x, size - 1 - x)
      ao *= 1 - aoK * 0.28 * Math.exp(-cornerDist / falloffCorner)

      // ★ 微表面粗糙度起伏：墙面/石材比玻璃更明显，避免整面墙同一粗糙度像塑料膜
      //   玻璃区跳过：镜面反射不能被噪声打散成磨砂；石材已有自身粗糙度纹理，不重复叠加；
      //   金属板起伏更小，保持缎面反射的连续高光
      if (detail && !inGlass && !stone) {
        const roughnessNoise = sampleNoise((x / size) * 96, (y / size) * 96, 96) - 0.5
        roughness = Math.min(1, Math.max(0.02, roughness + roughnessNoise * (metalWall ? 0.05 : 0.07)))
      }

      const i = (y * size + x) * 4
      const r = Math.max(0, Math.min(255, ao * 255))
      data[i] = r
      data[i + 1] = Math.max(0, Math.min(255, roughness * 255))
      data[i + 2] = Math.max(0, Math.min(255, metalness * 255))
      data[i + 3] = 255
    }
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

/** 在指定矩形区域按像素生成颜色（u/v 为区域内归一化坐标） */
function paintRegion(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  width: number,
  height: number,
  sample: (u: number, v: number) => [number, number, number],
): void {
  const image = ctx.getImageData(x0, y0, width, height)
  const data = image.data
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = sample(x / width, y / height)
      const i = (y * width + x) * 4
      data[i] = Math.max(0, Math.min(255, Math.round(r)))
      data[i + 1] = Math.max(0, Math.min(255, Math.round(g)))
      data[i + 2] = Math.max(0, Math.min(255, Math.round(b)))
      data[i + 3] = 255
    }
  }
  ctx.putImageData(image, x0, y0)
}

/** 把石材颜色平面写入画布 */
function paintStoneColor(ctx: CanvasRenderingContext2D, stone: StoneSurface): void {
  const { size, rgb } = stone
  const image = ctx.createImageData(size, size)
  const data = image.data
  for (let i = 0, j = 0; j < data.length; i += 3, j += 4) {
    data[j] = rgb[i]
    data[j + 1] = rgb[i + 1]
    data[j + 2] = rgb[i + 2]
    data[j + 3] = 255
  }
  ctx.putImageData(image, 0, 0)
}

/** 把石材高度平面写入灰度画布（法线由高度图 Sobel 推导） */
function paintStoneHeight(ctx: CanvasRenderingContext2D, stone: StoneSurface): void {
  const { size, height } = stone
  const image = ctx.createImageData(size, size)
  const data = image.data
  for (let i = 0, j = 0; i < height.length; i++, j += 4) {
    const h = height[i]
    data[j] = h
    data[j + 1] = h
    data[j + 2] = h
    data[j + 3] = 255
  }
  ctx.putImageData(image, 0, 0)
}

/** 按归一化坐标读取石材颜色（trimsheet 分区复用主立面的石材纹理） */
function stoneRgbAt(stone: StoneSurface, u: number, v: number): [number, number, number] {
  const sx = Math.min(stone.size - 1, Math.floor(u * stone.size))
  const sy = Math.min(stone.size - 1, Math.floor(v * stone.size))
  const i = (sy * stone.size + sx) * 3
  return [stone.rgb[i], stone.rgb[i + 1], stone.rgb[i + 2]]
}

/** 元素 trimsheet：2×2 atlas，四个分区分别对应金属框 / 石材带 / 百叶 / 玻璃 */
function drawTrimsheetColor(
  config: FacadeFaceConfig,
  size: number,
  detail: boolean,
  stone: StoneSurface | null,
): HTMLCanvasElement {
  const canvas = createCanvas(size)
  const ctx = canvas.getContext('2d')!
  const half = Math.round(size / 2)
  const glassRgb = glassInteriorRgb(config.glassColor)

  // 关闭材质细节：退化为四块纯色 + 玻璃渐变
  if (!detail) {
    ctx.fillStyle = '#8f979e'
    ctx.fillRect(0, 0, half, half)
    if (stone) {
      // 石材样式下附件（檐口 / 女儿墙）也要有石材观感，而非纯灰
      paintRegion(ctx, half, 0, half, half, (u, v) => stoneRgbAt(stone, u, v))
    } else {
      ctx.fillStyle = '#cfc8bb'
      ctx.fillRect(half, 0, half, half)
    }
    ctx.fillStyle = '#464e54'
    ctx.fillRect(0, half, half, half)
    const flatGrad = ctx.createLinearGradient(half, half, size, size)
    flatGrad.addColorStop(0, shade(config.glassColor, 0.3))
    flatGrad.addColorStop(0.6, config.glassColor)
    flatGrad.addColorStop(1, shade(config.glassColor, -0.3))
    ctx.fillStyle = flatGrad
    ctx.fillRect(half, half, half, half)
    return canvas
  }

  // 金属框：横向拉丝 + 折边高光（顶左）
  paintRegion(ctx, 0, 0, half, half, (u, v) => {
    const brush = sampleNoise(u * 4, v * 192, 4, 192) - 0.5
    const broad = sampleNoise(u * 2, v * 12, 2, 12) - 0.5
    // 上下边缘的折边高光，模拟型材倒角
    const edge = Math.exp(-Math.min(v, 1 - v) * 14)
    const value = 0.55 + brush * 0.12 + broad * 0.1 + edge * 0.18
    return [value * 250, value * 255, value * 262]
  })

  // 石材带：错缝砌块 + 勾缝 + 块间色差（顶右）；石材样式下直接复用主立面石材
  if (stone) {
    paintRegion(ctx, half, 0, half, half, (u, v) => stoneRgbAt(stone, u, v))
  } else {
    paintRegion(ctx, half, 0, half, half, (u, v) => {
      const rows = 4
      const cols = 3
      const ry = v * rows
      const row = Math.floor(ry)
      const fr = ry - row
      const cx = u * cols + (row % 2 ? 0.5 : 0)
      const col = Math.floor(cx)
      const fu = cx - col
      const dist = Math.min(fu, 1 - fu, fr, 1 - fr)
      const joint = 0.04
      const blockTint = (hashLattice(col, row) - 0.5) * 0.1
      const grain = sampleNoise(u * 96, v * 96, 96) - 0.5
      let value = 0.78 + blockTint + grain * 0.1
      if (dist < joint) value = 0.6 + grain * 0.05
      else if (fr < joint * 2.2) value += 0.05 // 砌块上沿倒角受光
      return [value * 255, value * 250, value * 240]
    })
  }

  // 百叶：每片叶片上暗下亮的渐变（底左）
  paintRegion(ctx, 0, half, half, half, (u, v) => {
    const slatCount = 14
    const phase = (v * slatCount) % 1
    const seam = phase < 0.12 ? 0.18 : 0
    const grain = sampleNoise(u * 96, v * 96, 96) - 0.5
    const value = 0.16 + (1 - phase) * 0.14 + seam + grain * 0.03
    return [value * 236, value * 250, value * 265]
  })

  // 玻璃：室内背景渐变（真实反光由材质的环境反射承担，不在贴图里画死）
  paintRegion(ctx, half, half, half, half, (u, v) => {
    const gradientValue = 0.3 + (1 - v) * 0.16
    const grain = sampleNoise(u * 96, v * 96, 96) - 0.5
    const value = gradientValue + grain * 0.02
    return [glassRgb[0] * value * 1.15, glassRgb[1] * value * 1.15, glassRgb[2] * value * 1.15]
  })

  return canvas
}

function drawTrimsheetOrm(
  config: FacadeFaceConfig,
  size: number,
  detail: boolean,
  stone: StoneSurface | null,
): HTMLCanvasElement {
  const profile = normalizeFacadeProfile(config, config.style)
  const half = size / 2
  const canvas = createCanvas(size)
  const ctx = canvas.getContext('2d')!
  const image = ctx.createImageData(size, size)
  const data = image.data

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const top = y < half
      const left = x < half
      // 拉丝/石材的粗糙度随机起伏，避免同类构件反射完全一致（关闭细节时保持常量）
      const n = detail ? sampleNoise((x / size) * 64, (y / size) * 64, 64) - 0.5 : 0
      let roughness = 0.7
      let metalness = 0
      let aoByte = 255
      if (top && left) {
        roughness = 0.34 + n * 0.1
        metalness = 0.92
      } else if (top && !left) {
        if (stone) {
          // 石材分区：与主立面同源，附件粗糙度 / AO 与墙面一致
          const sx = Math.min(stone.size - 1, Math.floor(((x - half) / half) * stone.size))
          const sy = Math.min(stone.size - 1, Math.floor((y / half) * stone.size))
          const si = sy * stone.size + sx
          roughness = stone.roughness[si] / 255
          metalness = 0.03
          aoByte = stone.ao[si]
        } else {
          roughness = 0.72 + n * 0.1
          metalness = 0.04
        }
      } else if (!top && left) {
        roughness = 0.52 + n * 0.06
        metalness = 0.65
      } else {
        roughness = Math.min(1, Math.max(0.02, profile.glassRoughness + n * 0.03))
        metalness = Math.min(0.12, profile.glassMetalness)
      }
      const i = (y * size + x) * 4
      data[i] = aoByte
      data[i + 1] = Math.max(0, Math.min(255, roughness * 255))
      data[i + 2] = Math.max(0, Math.min(255, metalness * 255))
      data[i + 3] = 255
    }
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

function buildFacadeTrimsheet(
  config: FacadeFaceConfig,
  size: number,
  detail: boolean,
  stone: StoneSurface | null,
): FacadeTrimsheet {
  return {
    color: drawTrimsheetColor(config, size, detail, stone),
    orm: drawTrimsheetOrm(config, size, detail, stone),
  }
}

/**
 * 清漆遮罩：让 clearcoat 只作用在玻璃像素上。
 * 直接给整面墙开 clearcoat 会让混凝土也变成油亮面，因此用一张黑白遮罩隔离。
 * 分辨率取主贴图一半即可，遮罩只有窗洞硬边。
 */
function drawCoatCanvas(config: FacadeFaceConfig, layout: FacadeLayout): HTMLCanvasElement {
  const size = Math.max(128, Math.round(layout.size / 2))
  const canvas = createCanvas(size)
  const ctx = canvas.getContext('2d')!
  const k = size / layout.size
  const shape = STYLE_SHAPES[config.style] ?? STYLE_SHAPES.office

  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, size, size)
  // 玻璃区 = 1
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(layout.glassX * k, layout.glassY * k, layout.glassW * k, layout.glassH * k)
  // 分格是金属型材，不镀清漆
  ctx.fillStyle = '#000000'
  const lineW = Math.max(1, layout.mullionPx * k)
  for (const x of mullionPositions(layout.glassX, layout.glassW, shape.cols)) {
    ctx.fillRect((x - layout.mullionPx / 2) * k, layout.glassY * k, lineW, layout.glassH * k)
  }
  for (const y of mullionPositions(layout.glassY, layout.glassH, shape.rows)) {
    ctx.fillRect(layout.glassX * k, (y - layout.mullionPx / 2) * k, layout.glassW * k, lineW)
  }
  return canvas
}

export function buildFacadeCanvases(config: FacadeFaceConfig, size = FACADE_TEXTURE_SIZE, detail = true): FacadeCanvases {
  const layout = computeLayout(config, size)
  const profile = normalizeFacadeProfile(config, config.style)
  const metrics = facadeModuleMetrics(config)
  // 石材表面只在选择石材样式时生成；颜色 / 高度 / ORM 三张图共用同一份采样
  const stone = createStoneSurface(profile.stonePattern, {
    size,
    bayWidth: metrics.bayWidth,
    floorHeight: metrics.floorHeight,
    seed: config.seed,
    wallColor: config.wallColor,
    stoneScale: profile.stoneScale,
  })
  const color = drawColorCanvas(config, layout, detail, stone)
  const height = drawHeightCanvas(config, layout, stone)
  // ★ 法线强度与 revealDepth 联动：内凹越深，窗洞边缘的明暗过渡越明显
  const effectiveNormal = Math.min(1, Math.max(0, config.normalStrength) * (0.75 + profile.revealDepth * 1.5))
  // 石材法线放大：板岩是真实凹凸，石面内部坡度需要放大才能读出体积；花岗岩磨光面保持原样。
  // 石块尺寸放大后面片变宽、坡度变缓，按倍数继续增强，大石板才不会显得平。
  const stoneReliefT = Math.min(1, Math.log2(Math.max(1, profile.stoneScale)) / Math.log2(10))
  const reliefScale =
    profile.stonePattern === 'slate_ledger'
      ? 2.8 + 3.2 * stoneReliefT
      : profile.stonePattern === 'crazy_paving'
        ? 1.4
        : 1
  const normal = effectiveNormal > 0 ? heightToNormalCanvas(height, effectiveNormal, reliefScale) : null
  const emissive = config.emissiveIntensity > 0 ? drawEmissiveCanvas(config, layout) : null
  const orm = drawOrmCanvas(config, layout, detail, stone)
  const coat = drawCoatCanvas(config, layout)
  return { color, normal, emissive, orm, coat, trimsheet: buildFacadeTrimsheet(config, size, detail, stone) }
}

const canvasCache = new Map<string, FacadeCanvases>()

/**
 * 获取立面整套贴图 Canvas（按参数签名 + 尺寸档位 LRU 缓存）。
 * 相同风格与参数的面复用同一组 Canvas，由调用方各自包装为 THREE.CanvasTexture。
 */
export function getFacadeCanvases(input: FacadeFaceConfig, size = FACADE_TEXTURE_SIZE, detail = true): FacadeCanvases {
  const config = normalizeFacadeConfig(input) ?? input
  const key = `${facadeCacheKey(config)}|${size}|${detail ? 'detail' : 'flat'}`
  const hit = canvasCache.get(key)
  if (hit) {
    // LRU：命中后移到队尾
    canvasCache.delete(key)
    canvasCache.set(key, hit)
    return hit
  }
  const built = buildFacadeCanvases(config, size, detail)
  canvasCache.set(key, built)
  // 1024 档位的单组 Canvas 显存约为 512 的 4 倍，缓存上限同步收紧
  const limit = size >= 1024 ? Math.max(4, Math.floor(FACADE_CACHE_LIMIT / 8)) : FACADE_CACHE_LIMIT
  if (canvasCache.size > limit) {
    const oldest = canvasCache.keys().next().value
    if (oldest !== undefined) canvasCache.delete(oldest)
  }
  return built
}

/** 获取元素 trimsheet（与主立面同签名共享） */
export function getFacadeTrimsheet(input: FacadeFaceConfig, size = FACADE_TEXTURE_SIZE, detail = true): FacadeTrimsheet {
  const canvases = getFacadeCanvases(input, size, detail)
  return canvases.trimsheet
}

/** 清空贴图缓存（场景切换 / 卸载时调用，Canvas 由 GC 回收） */
export function clearFacadeCanvasCache(): void {
  canvasCache.clear()
}
