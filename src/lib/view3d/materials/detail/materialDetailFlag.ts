/**
 * 材质细节 albedo 标记
 *
 * `makeBasePbrMaterial` 等基础材质会挂一张程序化 albedo 贴图。动态刷新
 * render3d（改颜色 / 删除贴图）时会按「没有 textureId 就清掉 map」处理，
 * 那会误删细节贴图。这里用 userData 布尔标记把「框架自带细节贴图」与
 * 「用户自定义贴图」区分开：
 * - 带标记：刷新时允许改 baseColor，但不把 map 清空；
 * - 用户真的选了贴图：清除标记，回到原有「贴图优先」逻辑。
 *
 * 只存布尔值，不存 Texture，避免 `Material.copy` 深拷贝 userData 时出现循环引用。
 */

import type * as THREE from 'three'

const DETAIL_ALBEDO_FLAG = '__materialDetailAlbedo'

/** 标记：当前材质 map 来自程序化细节，不是用户贴图 */
export function markMaterialDetailAlbedo(material: THREE.Material): void {
  material.userData[DETAIL_ALBEDO_FLAG] = true
}

/** 查询：当前材质 map 是否仍为程序化细节贴图 */
export function hasMaterialDetailAlbedo(material: THREE.Material): boolean {
  return material.userData?.[DETAIL_ALBEDO_FLAG] === true
}

/** 用户贴图接管后清除标记 */
export function clearMaterialDetailAlbedo(material: THREE.Material): void {
  if (material.userData) delete material.userData[DETAIL_ALBEDO_FLAG]
}
