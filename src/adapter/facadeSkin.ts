/**
 * 墙面立面贴图：把所选立面风格的 tile（一个开间 × 一个层高）铺到墙带外表面。
 *
 * 与 webmap 编辑器（`applyBuildingPackageWallFacade`）保持一致：
 * - 颜色 / 窗框法线 / 亮窗自发光 / ORM（AO + 粗糙度 + 金属度）/ 玻璃清漆遮罩全部挂到材质；
 * - 墙带 UV 由 `boxProjectUvs` 以米为单位生成，repeat 取 (1/开间, 1/层高)；
 * - 材质标量固定为粗糙度 1、金属度 1、基色纯白，实际取值由 ORM 贴图分区决定。
 */

import * as THREE from 'three'
import type { FacadeFaceConfig } from '../shared/types'
import {
  FACADE_TEXTURE_SIZE,
  facadeTextureRepeat,
  normalizeFacadeConfig,
} from '../lib/facade/facadeTypes'
import { getFacadeCanvases } from '../lib/facade/facadeTexture'

/** 立面贴图各向异性上限；程序化立面多为大角度斜视，8× 已足够且填充率开销可控 */
const FACADE_WALL_ANISOTROPY = 8

/** 一套立面墙皮贴图与材质参数（所有楼层共享同一份） */
export interface FacadeWallSkin {
  color: THREE.CanvasTexture
  normal: THREE.CanvasTexture | null
  emissive: THREE.CanvasTexture | null
  orm: THREE.CanvasTexture
  coat: THREE.CanvasTexture | null
  /** 窗框法线强度 */
  normalStrength: number
  /** 亮窗自发光强度 */
  emissiveIntensity: number
  /** 环境反射强度 */
  envMapIntensity: number
}

function makeTexture(
  canvas: HTMLCanvasElement,
  colorSpace: THREE.ColorSpace,
  repeatX: number,
  repeatY: number,
): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = colorSpace
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping
  texture.repeat.set(repeatX, repeatY)
  texture.anisotropy = FACADE_WALL_ANISOTROPY
  texture.needsUpdate = true
  return texture
}

/**
 * 按立面配置创建整面墙皮贴图。
 *
 * 配置非法（缺少合法面序号 / 锚点）时返回 null，由调用方显式处理，
 * 不使用默认风格兜底。
 */
export function createFacadeWallSkin(
  config: FacadeFaceConfig,
  size = FACADE_TEXTURE_SIZE,
): FacadeWallSkin | null {
  const normalized = normalizeFacadeConfig(config)
  if (!normalized) return null

  const canvases = getFacadeCanvases(normalized, size)
  const [repeatX, repeatY] = facadeTextureRepeat(normalized)

  return {
    color: makeTexture(canvases.color, THREE.SRGBColorSpace, repeatX, repeatY),
    normal: canvases.normal
      ? makeTexture(canvases.normal, THREE.NoColorSpace, repeatX, repeatY)
      : null,
    emissive: canvases.emissive
      ? makeTexture(canvases.emissive, THREE.SRGBColorSpace, repeatX, repeatY)
      : null,
    orm: makeTexture(canvases.orm, THREE.NoColorSpace, repeatX, repeatY),
    coat: canvases.coat
      ? makeTexture(canvases.coat, THREE.NoColorSpace, repeatX, repeatY)
      : null,
    normalStrength: normalized.normalStrength,
    emissiveIntensity: normalized.emissiveIntensity,
    envMapIntensity: Math.max(0, normalized.envMapIntensity ?? 1),
  }
}

/**
 * 把立面墙皮写入墙体材质。
 *
 * 与编辑器一致：基色纯白、粗糙度 / 金属度交给 ORM 贴图分区，
 * 玻璃部分用清漆遮罩隔离，避免整面墙油亮。
 */
export function applyFacadeWallSkin(
  material: THREE.MeshStandardMaterial,
  skin: FacadeWallSkin,
): void {
  material.map = skin.color
  material.color.setScalar(1)
  material.normalMap = skin.normal
  material.normalScale.set(skin.normalStrength, skin.normalStrength)
  material.emissiveMap = skin.emissive
  material.emissive.set(skin.emissive ? 0xffffff : 0x000000)
  material.emissiveIntensity = skin.emissive ? skin.emissiveIntensity : 0
  material.aoMap = skin.orm
  material.aoMapIntensity = 1
  material.roughnessMap = skin.orm
  material.metalnessMap = skin.orm
  material.roughness = 1
  material.metalness = 1
  material.envMapIntensity = skin.envMapIntensity
  const physical = material as THREE.MeshPhysicalMaterial
  if (physical.isMeshPhysicalMaterial) {
    physical.clearcoatMap = skin.coat
    physical.clearcoat = skin.coat ? 1 : 0
    physical.clearcoatRoughness = 0.03
    physical.ior = 1.52
    physical.specularIntensity = 1
  }
  material.userData.facadeSkinned = true
  material.needsUpdate = true
}

/** 释放整套墙皮贴图（材质切换完成后调用） */
export function disposeFacadeWallSkin(skin: FacadeWallSkin | null): void {
  if (!skin) return
  skin.color.dispose()
  skin.normal?.dispose()
  skin.emissive?.dispose()
  skin.orm.dispose()
  skin.coat?.dispose()
}
