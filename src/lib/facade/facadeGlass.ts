/**
 * 立面透射玻璃面片
 *
 * 立面贴图上的「窗」只是一块深色画布，没有任何光学行为。真正让玻璃像玻璃的，
 * 是一个独立的面片：它带 transmission（透射）、ior（折射率）与环境反射，
 * 透过它看到的是贴图里那层深色窗背景，于是既有反射又有「看进室内」的纵深感。
 *
 * 设计取舍：
 * - 面片贴在墙面外 3~6cm（窗洞内凹深度的一半），不做墙体开洞，避免重构建筑几何；
 * - 玻璃面片的 color 接近白，透射才不会被基色吃掉；深色由墙面的窗背景提供；
 * - 金属度固定为 0：金属不透光，玻璃是电介质，metalness > 0 会直接毁掉玻璃感；
 * - 与立面附件共用 LOD（挂在 `__facadeRelief__` 组内），远景自动隐藏，
 *   透射所需的场景预渲染也就随之停止。
 */
import * as THREE from 'three'
import type { FacadeFaceConfig } from '../../shared/types'
import type { FacadeWallFrame } from './facadeRelief'
import { normalizeFacadeProfile } from './facadeTypes'
import { resolveFacadeWindowSlots } from './facadeWindowSlots'

/** 单栋建筑玻璃面片三角面预算（每扇窗 2 个三角面） */
export const FACADE_GLASS_TRIANGLE_BUDGET = 12000

/** 玻璃面片的固定光学常数：随档案变化的只有粗糙度与反射强度 */
const GLASS_CONSTANTS = {
  /**
   * 金属度：模拟幕墙玻璃的镀膜反射层。
   *
   * 纯电介质（metalness = 0）在 three 的 IBL 下只有约 4% 反射率，
   * 而 r177 里 `scene.environment` 的反射强度由 `scene.environmentIntensity`
   * 统一控制（本场景约 0.55，见 environmentRig），逐材质的 envMapIntensity 会被覆盖，
   * 结果就是玻璃永远是「几乎全黑」。镀膜玻璃本身带金属氧化物膜层，
   * 用 0.7 的金属度换取可见的天空/街景反射，是实时渲染里最接近照片的做法。
   */
  metalness: 0.7,
  /** 透射率：留一半给反射与室内深度，避免透过率过高又变回「一块深色板」 */
  transmission: 0.45,
  /** 板厚（米）：只影响折射偏移量，玻璃越厚折射越明显 */
  thickness: 0.02,
  /** 浮法玻璃折射率 n ≈ 1.52（法向反射率 4%） */
  ior: 1.52,
  /** 透过玻璃的衰减色：轻微青绿，是玻璃边缘发绿的来源 */
  attenuationColor: '#bcd4cf',
  /** 衰减距离（米）：越小颜色越浓 */
  attenuationDistance: 0.4,
} as const

/** 面片基色：参考图里幕墙玻璃是浅蓝灰，不是白色 */
const GLASS_PANE_COLOR = '#b0c7d2'

export interface FacadeGlassOptics {
  color: string
  metalness: number
  roughness: number
  envMapIntensity: number
  transmission: number
  thickness: number
  ior: number
  attenuationColor: string
  attenuationDistance: number
}

/**
 * 由立面档案解析玻璃光学参数（纯函数，便于单测）。
 *
 * 粗糙度沿用面板的 `glassRoughness`，夹紧到 0.01~0.05：
 * 用户要的是镜面幕墙，粗糙度一旦走高反射就会被模糊，立刻出现磨砂塑料感。
 * `envMapIntensity` 仍然保留（自建 envMap 的渲染路径会用），
 * 但主场景里 three 会用 `scene.environmentIntensity` 覆盖它，反射强度实际由金属度承担。
 */
export function resolveFacadeGlassOptics(config: FacadeFaceConfig): FacadeGlassOptics {
  const profile = normalizeFacadeProfile(config, config.style)
  return {
    color: GLASS_PANE_COLOR,
    metalness: GLASS_CONSTANTS.metalness,
    roughness: Math.min(0.05, Math.max(0.01, profile.glassRoughness)),
    envMapIntensity: Math.min(2, Math.max(1.2, profile.envMapIntensity)),
    transmission: GLASS_CONSTANTS.transmission,
    thickness: GLASS_CONSTANTS.thickness,
    ior: GLASS_CONSTANTS.ior,
    attenuationColor: GLASS_CONSTANTS.attenuationColor,
    attenuationDistance: GLASS_CONSTANTS.attenuationDistance,
  }
}

/** 玻璃材质按光学参数共享，避免每栋楼重复创建物理材质（编译着色器代价很高） */
const glassMaterialCache = new Map<string, THREE.MeshPhysicalMaterial>()
const GLASS_MATERIAL_CACHE_LIMIT = 48

function glassMaterialKey(optics: FacadeGlassOptics): string {
  return [
    optics.color,
    optics.roughness,
    optics.envMapIntensity,
    optics.transmission,
    optics.thickness,
    optics.ior,
    optics.attenuationColor,
    optics.attenuationDistance,
  ].join('|')
}

function getGlassMaterial(optics: FacadeGlassOptics): THREE.MeshPhysicalMaterial {
  const key = glassMaterialKey(optics)
  const hit = glassMaterialCache.get(key)
  if (hit) return hit
  // 镜面玻璃：不加法线/粗糙度贴图，粗糙度保持极低，反射必须是清晰的
  const mat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(optics.color),
    metalness: optics.metalness,
    roughness: optics.roughness,
    transmission: optics.transmission,
    thickness: optics.thickness,
    ior: optics.ior,
    attenuationColor: new THREE.Color(optics.attenuationColor),
    attenuationDistance: optics.attenuationDistance,
    specularIntensity: 1,
    envMapIntensity: optics.envMapIntensity,
    side: THREE.FrontSide,
  })
  mat.name = 'facade-glass'
  if (glassMaterialCache.size >= GLASS_MATERIAL_CACHE_LIMIT) {
    const oldest = glassMaterialCache.keys().next()
    if (!oldest.done) glassMaterialCache.get(oldest.value)?.dispose()
    if (!oldest.done) glassMaterialCache.delete(oldest.value)
  }
  glassMaterialCache.set(key, mat)
  return mat
}

/** 释放玻璃材质缓存（场景卸载 / 重建贴图时调用） */
export function disposeFacadeGlassMaterialCache(): void {
  for (const mat of glassMaterialCache.values()) mat.dispose()
  glassMaterialCache.clear()
}

interface GlassBucket {
  material: THREE.MeshPhysicalMaterial
  positions: number[]
  normals: number[]
  indices: number[]
}

export interface FacadeGlassBuildOptions {
  /**
   * 底座覆盖高度（米）。
   *
   * 底座不会把真实建筑的底层变成实心墙：裙房柱廊后面本来就是玻璃底商。
   * 因此这里始终按整面墙生成玻璃，但落在该高度以下的部分必须退到
   * 底座内凹背板（贴在墙外 3cm）之后 —— 否则玻璃会浮在背板前面，
   * 出现「立面玻璃穿透底座」的穿模。
   */
  baseHeight?: number
}

/**
 * 底座覆盖区内的玻璃贴墙距离（米）。
 *
 * 底座的内凹背板贴在墙外 3cm（见 podiumBuilder），玻璃只有落在它*后面*
 * 才会被底座完整遮住。仍留 1.2cm 是为了不与墙面贴图共面闪烁：
 * 这块区域被底座挡死，退得再进也看不到。
 */
const PODIUM_GLASS_Z = 0.012

/** 立面均为竖直挤出墙，世界 Y 就是墙面的「上」方向 */
const WORLD_UP = new THREE.Vector3(0, 1, 0)

/**
 * 生成整栋建筑的透射玻璃面片。
 *
 * 每个「开间 × 楼层」槽位生成一个四边形，按玻璃光学参数合并为少量网格：
 * 一栋楼通常只有 1~2 个玻璃 draw call，不会随窗数线性增加。
 *
 * @param frames 各墙面局部坐标系（来自 extractFacadeWallFrames）
 * @param facadeFaces 各面的立面档案（按 faceIndex 匹配）
 */
export function buildFacadeGlassMeshes(
  frames: FacadeWallFrame[],
  facadeFaces: FacadeFaceConfig[],
  options: FacadeGlassBuildOptions = {},
): THREE.Mesh[] {
  const byIndex = new Map<number, FacadeFaceConfig>()
  for (const face of facadeFaces) {
    if (face?.faceIndex != null) byIndex.set(face.faceIndex, face)
  }

  const baseHeight = Math.max(0, options.baseHeight ?? 0)
  const buckets = new Map<string, GlassBucket>()
  let triangles = 0

  for (const frame of frames) {
    const config = byIndex.get(frame.faceIndex)
    if (!config) continue
    const optics = resolveFacadeGlassOptics(config)
    const key = glassMaterialKey(optics)
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = {
        material: getGlassMaterial(optics),
        positions: [],
        normals: [],
        indices: [],
      }
      buckets.set(key, bucket)
    }

    // 面片位置：窗洞内凹面的前方一点，既不与墙面 z-fighting，也不会浮出窗套
    const profile = normalizeFacadeProfile(config, config.style)
    const z = 0.03 + Math.min(0.02, profile.revealDepth * 0.12)
    const normal = new THREE.Vector3().copy(frame.outward)
    const point = new THREE.Vector3()

    // 底座覆盖高度：其下的面片必须退到内凹背板之后，底座才能把它遮住
    const podiumCut = baseHeight > 0.02 ? baseHeight - 0.02 : 0

    // 整面墙都铺玻璃：底座范围内是柱廊后的玻璃底商，不能留成一条无玻璃的实心带
    for (const slot of resolveFacadeWindowSlots(frame.width, frame.height, config, 0)) {
      const left = slot.cx - slot.width / 2
      const right = slot.cx + slot.width / 2
      const bottom = slot.bottom
      const top = slot.bottom + slot.height
      // 跨过底座覆盖高度时按高度切开：下段退到背板后（被底座遮住），上段保持正常贴墙距离
      const spans: Array<[number, number, number]> =
        bottom < podiumCut && top > podiumCut
          ? [
              [bottom, podiumCut, PODIUM_GLASS_Z],
              [podiumCut, top, z],
            ]
          : [[bottom, top, bottom < podiumCut ? PODIUM_GLASS_Z : z]]

      for (const [y0, y1, spanZ] of spans) {
        if (triangles + 2 > FACADE_GLASS_TRIANGLE_BUDGET) break
        // 四个角点：墙面局部坐标 → 建筑局部坐标
        const corners: Array<[number, number]> = [
          [left, y0],
          [right, y0],
          [right, y1],
          [left, y1],
        ]
        const base = bucket.positions.length / 3
        for (const [x, y] of corners) {
          point.copy(frame.origin)
            .addScaledVector(frame.dir, x)
            .addScaledVector(WORLD_UP, y)
            .addScaledVector(frame.outward, spanZ)
          bucket.positions.push(point.x, point.y, point.z)
          bucket.normals.push(normal.x, normal.y, normal.z)
        }
        bucket.indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
        triangles += 2
      }
    }
  }

  const meshes: THREE.Mesh[] = []
  for (const bucket of buckets.values()) {
    if (bucket.indices.length === 0) continue
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3))
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.normals, 3))
    geometry.setIndex(bucket.indices)
    geometry.computeBoundingSphere()

    const mesh = new THREE.Mesh(geometry, bucket.material)
    mesh.name = 'facade-glass'
    mesh.userData.isFacadeGlass = true
    // ★ 玻璃材质来自全局共享缓存，必须与附件一样标记 isFacadeRelief：
    //   否则宿主建筑的 applyRender3DToObject 会用 r3d.baseColor 覆盖共享材质颜色
    //   （一面墙改色，全场景玻璃跟着变蓝），disposeObject 还会把共享材质直接 dispose 掉
    mesh.userData.isFacadeRelief = true
    // applyShadowFlags 会跳过带 skipShadow 的节点：玻璃是透射体，
    // 既不能投出实心黑块阴影，也不参与阴影相机
    mesh.userData.skipShadow = true
    mesh.castShadow = false
    mesh.receiveShadow = true
    // 玻璃不参与拾取，点击仍然命中建筑本体
    mesh.raycast = () => {}
    meshes.push(mesh)
  }
  return meshes
}
