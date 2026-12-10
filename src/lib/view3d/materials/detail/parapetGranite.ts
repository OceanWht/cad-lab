/**
 * 屋顶女儿墙米白花岗岩贴图（程序化生成）
 *
 * 复用立面石材生成器的 `granite_white`：暖白底 + 密集黑色矿点 + 米褐色云斑，
 * 与立面「米白花岗岩」保持同一观感，避免屋顶与立面出现两套石材语言。
 *
 * 屋顶构件的 UV 为米制平面投影（1 单位 = 1 米），贴图覆盖 1.2m × 1.2m：
 * 花岗岩板按 1.2m 分格，正好对应常见 1200mm 板材，`repeat = 1 / 1.2`。
 */

import * as THREE from 'three'
import { createStoneSurface } from '@/lib/facade/facadeStone'
import { createDataTexture } from '../textureFactory'
import { getSharedTexture } from '../textureRegistry'

const TEXTURE_SIZE = 256
/** 贴图覆盖的物理尺寸（米）：正方形，保证颗粒不被拉伸 */
const TEXTURE_METERS = 1.2
const TEXTURE_KEY_ALBEDO = 'detail:parapet-granite-albedo'
const TEXTURE_KEY_ROUGHNESS = 'detail:parapet-granite-roughness'

/** 女儿墙花岗岩逐像素数据（均为 RGBA，长度 size×size×4） */
export interface ParapetGraniteData {
  albedo: Uint8Array
  roughness: Uint8Array
}

/**
 * 生成米白花岗岩像素：
 * - 石材本色由贴图给出（墙面参数传纯白，材质颜色留作构件配色微调）；
 * - 颜色与粗糙度来自同一次采样，保证板缝、矿点位置逐像素对齐。
 */
export function generateParapetGraniteData(size = TEXTURE_SIZE): ParapetGraniteData {
  const surface = createStoneSurface('granite_white', {
    size,
    bayWidth: TEXTURE_METERS,
    floorHeight: TEXTURE_METERS,
    seed: 131,
    wallColor: '#ffffff',
  })
  // granite_white 一定生成表面；为空说明图案枚举被改坏，直接报错而不是静默退化
  if (!surface) throw new Error('女儿墙花岗岩表面生成失败：granite_white 未返回像素数据')

  const albedo = new Uint8Array(size * size * 4)
  const roughness = new Uint8Array(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    const offset = i * 4
    albedo[offset] = surface.rgb[i * 3]
    albedo[offset + 1] = surface.rgb[i * 3 + 1]
    albedo[offset + 2] = surface.rgb[i * 3 + 2]
    albedo[offset + 3] = 255
    const rough = surface.roughness[i]
    roughness[offset] = rough
    roughness[offset + 1] = rough
    roughness[offset + 2] = rough
    roughness[offset + 3] = 255
  }
  return { albedo, roughness }
}

export interface ParapetGraniteMaps {
  map: THREE.DataTexture
  roughnessMap: THREE.DataTexture
  /** 贴图平铺系数（米制 UV 下 1 / 覆盖尺寸） */
  repeat: number
}

let cachedData: ParapetGraniteData | null = null

function getData(): ParapetGraniteData {
  if (!cachedData) cachedData = generateParapetGraniteData(TEXTURE_SIZE)
  return cachedData
}

/** 获取共享的女儿墙花岗岩贴图（颜色 + 粗糙度） */
export function getParapetGraniteMaps(): ParapetGraniteMaps {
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
