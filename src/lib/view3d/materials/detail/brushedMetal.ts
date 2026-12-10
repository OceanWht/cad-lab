/**
 * 银色金属（拉丝不锈钢）贴图（程序化生成）
 *
 * 大面积纯色 + 高金属度的平板在天空环境里只会得到一层均匀的灰，
 * 缺少金属该有的方向性高光。这里给银色金属件叠加：
 * - 颜色贴图：接近白的细长竖向拉丝纹理，乘到基色上只产生 5% 左右的明暗起伏；
 * - 粗糙度贴图：拉丝方向上的细微高低差（0.15~0.25），让环境反射碎开，形成金属光泽。
 *
 * 屋顶构件 UV 为米制平面投影（1 单位 = 1 米），贴图覆盖 0.7m，`repeat = 1 / 0.7`。
 */

import * as THREE from 'three'
import { createDataTexture } from '../textureFactory'
import { getSharedTexture } from '../textureRegistry'

const TEXTURE_SIZE = 128
/** 贴图覆盖的物理尺寸（米） */
const TEXTURE_METERS = 0.7
const TEXTURE_KEY_ALBEDO = 'detail:brushed-metal-albedo'
const TEXTURE_KEY_ROUGHNESS = 'detail:brushed-metal-roughness'

export interface BrushedMetalData {
  albedo: Uint8Array
  roughness: Uint8Array
}

/** 确定性哈希：同一列生成稳定的拉丝明暗，避免每帧抖动 */
function hash(n: number): number {
  const v = Math.sin(n * 12.9898) * 43758.5453
  return v - Math.floor(v)
}

/**
 * 生成拉丝金属像素：
 * 每个横向像素代表一条竖向拉丝，粗糙度在 0.15~0.25 之间抖动，
 * 颜色取接近白的浅灰（贴图只负责明暗起伏，基色仍由构件颜色决定）。
 */
export function generateBrushedMetalData(size = TEXTURE_SIZE): BrushedMetalData {
  const albedo = new Uint8Array(size * size * 4)
  const roughness = new Uint8Array(size * size * 4)
  const streaks = new Float32Array(size)
  for (let x = 0; x < size; x++) streaks[x] = hash(x * 7.13)

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const offset = (y * size + x) * 4
      const streak = streaks[x]
      const fine = hash(x * 31.7 + y * 17.3) * 0.6 + hash(x * 3.1 + y * 91.7) * 0.4
      // 颜色：接近白的浅灰，竖向拉丝带来 ±7% 的明暗
      const shade = 0.93 + streak * 0.08 + fine * 0.03
      albedo[offset] = Math.min(255, Math.round(240 * shade))
      albedo[offset + 1] = Math.min(255, Math.round(243 * shade))
      albedo[offset + 2] = Math.min(255, Math.round(246 * shade))
      albedo[offset + 3] = 255
      // 粗糙度：拉丝沟槽略粗糙、棱线略光滑，形成方向性高光
      const roughByte = Math.round((0.15 + streak * 0.07 + fine * 0.03) * 255)
      roughness[offset] = roughByte
      roughness[offset + 1] = roughByte
      roughness[offset + 2] = roughByte
      roughness[offset + 3] = 255
    }
  }
  return { albedo, roughness }
}

export interface BrushedMetalMaps {
  map: THREE.DataTexture
  roughnessMap: THREE.DataTexture
  /** 贴图平铺系数（米制 UV 下 1 / 覆盖尺寸） */
  repeat: number
}

let cachedData: BrushedMetalData | null = null

function getData(): BrushedMetalData {
  if (!cachedData) cachedData = generateBrushedMetalData(TEXTURE_SIZE)
  return cachedData
}

/** 获取共享的拉丝金属贴图（颜色 + 粗糙度） */
export function getBrushedMetalMaps(): BrushedMetalMaps {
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
