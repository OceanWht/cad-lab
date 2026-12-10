/**
 * 屋顶光伏板贴图（程序化生成）
 *
 * 参考真实单晶硅组件：深蓝黑电池片 + 细银色栅线 + 暗色片缝，
 * 外框为银色阳极氧化铝（由构件 `silverMetal` 的材质提供）。
 *
 * 屋顶构件的 UV 为米制平面投影（1 单位 = 1 米），贴图覆盖 1.7m × 1.7m：
 * 按 10×10 电池片排布，单片约 170mm，与常见 60 片组件尺寸一致，`repeat = 1 / 1.7`。
 */

import * as THREE from 'three'
import { createDataTexture } from '../textureFactory'
import { getSharedTexture } from '../textureRegistry'

const TEXTURE_SIZE = 256
/** 贴图覆盖的物理尺寸（米）：正方形，保证电池片不被拉伸 */
const TEXTURE_METERS = 1.7
/** 每个方向的电池片数量（10 × 10） */
const CELLS = 10
const TEXTURE_KEY_ALBEDO = 'detail:solar-panel-albedo'
const TEXTURE_KEY_ROUGHNESS = 'detail:solar-panel-roughness'

/** 光伏板逐像素数据（均为 RGBA，长度 size×size×4） */
export interface SolarPanelData {
  albedo: Uint8Array
  roughness: Uint8Array
}

/** 确定性伪随机：电池片逐片亮度差，避免整片死板的纯色 */
function cellNoise(cx: number, cy: number): number {
  const n = Math.sin(cx * 127.1 + cy * 311.7) * 43758.5453
  return n - Math.floor(n)
}

/**
 * 生成光伏板像素：
 * - 电池片底色为深蓝黑，逐片有 ±6% 的亮度差；
 * - 片缝为偏灰的暗线；
 * - 每片电池片四周有一圈 1px 银色导电栅线，远看形成组件网格；
 * - 粗糙度与颜色同源，栅线略高于电池片，模拟金属栅线的反射差异。
 */
export function generateSolarPanelData(size = TEXTURE_SIZE): SolarPanelData {
  const albedo = new Uint8Array(size * size * 4)
  const roughness = new Uint8Array(size * size * 4)
  const cell = size / CELLS

  for (let y = 0; y < size; y++) {
    const cy = Math.floor(y / cell)
    const fy = y - cy * cell
    for (let x = 0; x < size; x++) {
      const offset = (y * size + x) * 4
      const cx = Math.floor(x / cell)
      const fx = x - cx * cell
      // 到电池片四边的最近距离（像素）：0 = 片缝中线
      const edge = Math.min(fx, fy, cell - 1 - fx, cell - 1 - fy)
      let r: number
      let g: number
      let b: number
      let rough: number
      if (edge < 0.7) {
        // 片缝：深灰，弱反射
        r = 24
        g = 27
        b = 31
        rough = 0.52
      } else if (edge < 1.6) {
        // 电池片边缘的银色栅线：细窄高亮
        r = 168
        g = 173
        b = 178
        rough = 0.4
      } else {
        // 单晶硅电池片：深蓝黑，逐片轻微亮度差
        const shade = 0.94 + cellNoise(cx, cy) * 0.12
        r = Math.round(15 * shade)
        g = Math.round(21 * shade)
        b = Math.round(30 * shade)
        rough = 0.12
      }
      albedo[offset] = r
      albedo[offset + 1] = g
      albedo[offset + 2] = b
      albedo[offset + 3] = 255
      const roughByte = Math.round(rough * 255)
      roughness[offset] = roughByte
      roughness[offset + 1] = roughByte
      roughness[offset + 2] = roughByte
      roughness[offset + 3] = 255
    }
  }
  return { albedo, roughness }
}

export interface SolarPanelMaps {
  map: THREE.DataTexture
  roughnessMap: THREE.DataTexture
  /** 贴图平铺系数（米制 UV 下 1 / 覆盖尺寸） */
  repeat: number
}

let cachedData: SolarPanelData | null = null

function getData(): SolarPanelData {
  if (!cachedData) cachedData = generateSolarPanelData(TEXTURE_SIZE)
  return cachedData
}

/** 获取共享的光伏板贴图（颜色 + 粗糙度） */
export function getSolarPanelMaps(): SolarPanelMaps {
  const repeat = 1 / TEXTURE_METERS
  const map = getSharedTexture(TEXTURE_KEY_ALBEDO, () =>
    createDataTexture(getData().albedo, TEXTURE_SIZE, TEXTURE_SIZE, {
      colorSpace: THREE.SRGBColorSpace,
      repeatX: repeat,
      repeatY: repeat,
      mipmaps: true,
    }),
  ) as THREE.DataTexture
  const roughnessMap = getSharedTexture(TEXTURE_KEY_ROUGHNESS, () =>
    createDataTexture(getData().roughness, TEXTURE_SIZE, TEXTURE_SIZE, {
      repeatX: repeat,
      repeatY: repeat,
      mipmaps: true,
    }),
  ) as THREE.DataTexture
  return { map, roughnessMap, repeat }
}
