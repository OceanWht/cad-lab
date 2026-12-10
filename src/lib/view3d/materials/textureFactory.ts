/**
 * 纹理工厂 —— 统一颜色空间、过滤、mipmap、各向异性与平铺参数
 *
 * 背景：此前各处手写 `new THREE.DataTexture` / `CanvasTexture`，颜色空间、
 * `generateMipmaps` 与 `minFilter` 经常不匹配（例如设了 LinearFilter 却仍开启
 * mipmap，或颜色贴图忘记 SRGBColorSpace），导致贴图发灰、远处闪烁。
 * 这里把规范收敛到一处，生成器只负责产出像素数据。
 */

import * as THREE from 'three'

/** 硬件支持的最大各向异性；由渲染器初始化后写入，未写入时退化为 1 */
let maxAnisotropy = 1

/** 渲染器创建后调用一次，记录硬件上限 */
export function setMaxTextureAnisotropy(value: number): void {
  const next = Math.floor(Number(value) || 1)
  maxAnisotropy = Math.max(1, next)
}

export function getMaxTextureAnisotropy(): number {
  return maxAnisotropy
}

export interface TextureDefaultsOptions {
  /** 颜色贴图传 SRGBColorSpace，数据贴图保持 NoColorSpace */
  colorSpace?: THREE.ColorSpace
  /** 环绕方式，缺省 RepeatWrapping；文字标签等非平铺贴图传 ClampToEdgeWrapping */
  wrap?: THREE.Wrapping
  /** 水平/垂直平铺次数，缺省 1 */
  repeatX?: number
  repeatY?: number
  /** 是否生成 mipmap；需要远景平铺的贴图开启，标签/UI 类关闭 */
  mipmaps?: boolean
  /** 各向异性上限，缺省取硬件上限 */
  anisotropy?: number
}

/**
 * 应用统一纹理默认值。
 * - 颜色空间：缺省 NoColorSpace（数据贴图）；
 * - 环绕：RepeatWrapping（程序化贴图全部可平铺）；
 * - mipmap 与 minFilter 必须配套：开 mipmap 用 LinearMipmapLinearFilter，关则用 LinearFilter。
 */
export function applyTextureDefaults<T extends THREE.Texture>(
  texture: T,
  options: TextureDefaultsOptions = {},
): T {
  texture.colorSpace = options.colorSpace ?? THREE.NoColorSpace
  texture.wrapS = options.wrap ?? THREE.RepeatWrapping
  texture.wrapT = options.wrap ?? THREE.RepeatWrapping
  texture.repeat.set(
    Number.isFinite(options.repeatX) ? Number(options.repeatX) : 1,
    Number.isFinite(options.repeatY) ? Number(options.repeatY) : 1,
  )
  const useMipmaps = options.mipmaps !== false
  texture.generateMipmaps = useMipmaps
  texture.minFilter = useMipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  const anisotropy = Math.floor(Number(options.anisotropy ?? maxAnisotropy) || 1)
  texture.anisotropy = Math.max(1, Math.min(anisotropy, maxAnisotropy))
  texture.needsUpdate = true
  return texture
}

/** 由 RGBA 像素数据创建可平铺贴图（颜色贴图需显式传 SRGBColorSpace） */
export function createDataTexture(
  data: Uint8Array,
  width: number,
  height: number,
  options: TextureDefaultsOptions = {},
): THREE.DataTexture {
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat)
  return applyTextureDefaults(texture, options)
}
