/**
 * 立面窗洞槽位解析（纯计算，无 DOM / 无 three 依赖）
 *
 * 立面贴图分区、几何附件（窗套 / 窗台 / 阳台）与透射玻璃面片必须共用同一份窗洞矩形，
 * 否则贴图上的窗格与真实玻璃会错位。这里把槽位计算从 facadeRelief 抽出，
 * 供几何附件与玻璃面片共用，并可单独单测。
 */
import type { FacadeFaceConfig } from '../../shared/types'
import { resolveFacadeModuleGrid } from './facadeFaceTiling'
import { facadeModuleMetrics } from './facadeTexture'

/** 一个窗洞（墙面局部坐标：X 沿墙、Y 向上，单位米） */
export interface FacadeWindowSlot {
  /** 窗洞中心距墙起点（米） */
  cx: number
  width: number
  /** 窗洞下沿距墙底（米） */
  bottom: number
  height: number
}

/**
 * 按立面档案解析整面墙的窗洞槽位。
 *
 * ★ 窗洞比例必须与贴图 tile 严格一致：
 *   贴图按「配置开间 × 配置层高」绘制，铺到墙面上时被拉伸成 grid 的实际开间，
 *   因此这里也按同一比例换算窗宽 / 窗高 / 窗台。此前直接用配置尺寸，
 *   墙面宽度不是开间整数倍时（例如侧墙 8m / 开间 3m → 实际开间 2.67m），
 *   边缘开间会因为窗洞越出角部内缩而被整列跳过，
 *   玻璃面片缺失后就只剩贴图画出来的深色窗背景（看起来像「窗材质变了」）。
 *
 * 贴图 tile 在每一开间里都画了窗，所以几何侧也必须为每个开间生成窗洞，
 * 不能按角部内缩裁剪，否则贴图与玻璃永远对不上。
 *
 * @param wallWidth 墙面宽度（米）
 * @param wallHeight 墙面高度（米）
 * @param config 立面档案
 * @param baseHeight 底座覆盖高度（米）：完全落在该高度以下的整排窗跳过，避免在底座上开口
 */
export function resolveFacadeWindowSlots(
  wallWidth: number,
  wallHeight: number,
  config: FacadeFaceConfig,
  baseHeight = 0,
): FacadeWindowSlot[] {
  const metrics = facadeModuleMetrics(config)
  const grid = resolveFacadeModuleGrid(wallWidth, wallHeight, config)
  const skipBelow = Math.max(0, Math.min(baseHeight, wallHeight * 0.75))

  // 窗墙比为 0：整面墙不开窗，不生成任何窗洞
  if (metrics.windowWidth <= 0 || metrics.windowHeight <= 0) return []

  // 窗洞在 tile 内的相对比例（0~1），换算到实际开间 / 层高
  const widthRatio = Math.min(0.92, metrics.windowWidth / metrics.bayWidth)
  const heightRatio = metrics.windowHeight / metrics.floorHeight
  const bottomRatio = metrics.windowBottom / metrics.floorHeight

  // 窗宽同时受开间与档案窗墙比约束；窗高不超过层高减 0.2m 的构造余量
  const windowW = widthRatio * grid.bayWidth
  const windowH = Math.min(grid.floorHeight - 0.2, heightRatio * grid.floorHeight)
  if (windowW <= 0 || windowH <= 0) return []

  const bottom = Math.min(bottomRatio * grid.floorHeight, grid.floorHeight - windowH - 0.1)

  const slots: FacadeWindowSlot[] = []
  for (let floor = 0; floor < grid.floors; floor++) {
    const floorBottom = floor * grid.floorHeight + bottom
    if (floorBottom < skipBelow + 0.02) continue
    for (let bay = 0; bay < grid.bays; bay++) {
      slots.push({ cx: (bay + 0.5) * grid.bayWidth, width: windowW, bottom: floorBottom, height: windowH })
    }
  }
  return slots
}
