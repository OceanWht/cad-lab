/**
 * 屋面铺装贴图（程序化生成）：沥青卷材 + 砾石保护层
 *
 * 屋面 UV 为米制平面坐标，贴图覆盖 2m × 2m（`repeat = 0.5`）。
 * 屋顶多为中远景，使用 256² 已足够，且显存占用低。
 */

import * as THREE from 'three'
import { createDataTexture } from '../textureFactory'
import { getSharedTexture } from '../textureRegistry'
import { fbm, hashLattice } from './noise'

const TEXTURE_SIZE = 256
/** 贴图覆盖的物理尺寸（米） */
const TEXTURE_METERS = 2
const TEXTURE_KEY_ALBEDO = 'detail:roof-ballast-albedo'
const TEXTURE_KEY_ROUGHNESS = 'detail:roof-ballast-roughness'

interface RoofSurfaceData {
  albedo: Uint8Array
  roughness: Uint8Array
}

/** 生成卷材 + 砾石像素：中性灰、颗粒感明显，平铺无接缝 */
export function generateRoofSurfaceData(size = TEXTURE_SIZE): RoofSurfaceData {
  const albedo = new Uint8Array(size * size * 4)
  const roughness = new Uint8Array(size * size * 4)
  // 砾石晶格：每张贴图 48×48 个石子
  const gravelGrid = 48
  for (let y = 0; y < size; y++) {
    const v = y / size
    for (let x = 0; x < size; x++) {
      const u = x / size
      const cellX = Math.floor(u * gravelGrid)
      const cellY = Math.floor(v * gravelGrid)
      const stone = hashLattice(cellX + 7, cellY + 13)
      // 卷材底面的细密颗粒
      const grain = fbm(u, v, 32, 2)
      // 石子明暗：约三成偏深、三成偏亮，其余接近中性
      let value = 0.88 + (grain - 0.5) * 0.06
      if (stone > 0.72) value -= 0.12
      else if (stone < 0.2) value += 0.08
      value = Math.min(1, Math.max(0.68, value))
      const rough = Math.min(1, Math.max(0, 0.88 + (stone - 0.5) * 0.12))

      const albedoByte = Math.round(value * 255)
      const roughByte = Math.round(rough * 255)
      const offset = (y * size + x) * 4
      albedo[offset] = albedoByte
      albedo[offset + 1] = albedoByte
      albedo[offset + 2] = albedoByte
      albedo[offset + 3] = 255
      roughness[offset] = roughByte
      roughness[offset + 1] = roughByte
      roughness[offset + 2] = roughByte
      roughness[offset + 3] = 255
    }
  }
  return { albedo, roughness }
}

export interface RoofSurfaceMaps {
  map: THREE.DataTexture
  roughnessMap: THREE.DataTexture
  repeat: number
}

let cachedData: RoofSurfaceData | null = null

function getData(): RoofSurfaceData {
  if (!cachedData) cachedData = generateRoofSurfaceData(TEXTURE_SIZE)
  return cachedData
}

/** 获取共享屋面贴图 */
export function getRoofSurfaceMaps(): RoofSurfaceMaps {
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
