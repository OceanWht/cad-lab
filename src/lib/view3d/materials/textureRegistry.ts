/**
 * 纹理注册表 —— 按 key 缓存、引用计数、显存估算与统一释放
 *
 * 使用约定：
 * - 材质长期共享的程序化贴图：`getSharedTexture(key, factory)`，引用数保持 0，
 *   生命周期跟随场景（`disposeAllTextures()`）；
 * - 随对象创建/销毁的贴图（如板楼文字标签）：`acquireTexture` / `releaseTexture`，
 *   引用数归零立即释放；
 * - 场景销毁或关闭「材质细节」时调用 `disposeAllTextures()`。
 */

import type * as THREE from 'three'

export interface TextureRegistryStats {
  /** 当前缓存贴图数量 */
  textures: number
  /** 当前引用计数总和 */
  references: number
  /** 估算显存占用（字节） */
  estimatedBytes: number
}

interface TextureEntry {
  key: string
  texture: THREE.Texture
  refs: number
  bytes: number
}

const entries = new Map<string, TextureEntry>()

/** 估算单张贴图占用：DataTexture 直接取像素字节数，Canvas/Image 按宽高 × 4 估算 */
function estimateTextureBytes(texture: THREE.Texture): number {
  const image = texture.image as { data?: { byteLength?: number }; width?: number; height?: number } | null
  if (!image) return 0
  if (image.data && typeof image.data.byteLength === 'number') return image.data.byteLength
  const width = Number(image.width ?? 0)
  const height = Number(image.height ?? 0)
  return width > 0 && height > 0 ? width * height * 4 : 0
}

function createEntry(key: string, factory: () => THREE.Texture, refs: number): TextureEntry {
  const texture = factory()
  const entry: TextureEntry = { key, texture, refs, bytes: estimateTextureBytes(texture) }
  entries.set(key, entry)
  return entry
}

/** 获取共享贴图（不存在则创建），引用数不变；用于长期共享的材质贴图 */
export function getSharedTexture(key: string, factory: () => THREE.Texture): THREE.Texture {
  const hit = entries.get(key)
  if (hit) return hit.texture
  return createEntry(key, factory, 0).texture
}

/** 申请贴图：不存在则创建，引用数 +1 */
export function acquireTexture(key: string, factory: () => THREE.Texture): THREE.Texture {
  const hit = entries.get(key)
  if (hit) {
    hit.refs++
    return hit.texture
  }
  return createEntry(key, factory, 1).texture
}

/** 归还贴图：引用数 -1，归零时立即销毁并移出注册表 */
export function releaseTexture(key: string): void {
  const entry = entries.get(key)
  if (!entry) return
  entry.refs--
  if (entry.refs > 0) return
  entry.texture.dispose()
  entries.delete(key)
}

/** 当前 key 的引用数；不存在时为 0 */
export function getTextureReferenceCount(key: string): number {
  return entries.get(key)?.refs ?? 0
}

/** 是否已有缓存贴图 */
export function hasTexture(key: string): boolean {
  return entries.has(key)
}

/** 释放全部缓存贴图（场景销毁 / 关闭材质细节） */
export function disposeAllTextures(): void {
  for (const entry of entries.values()) entry.texture.dispose()
  entries.clear()
}

/** 注册表统计，用于验收显存增长 */
export function getTextureRegistryStats(): TextureRegistryStats {
  let references = 0
  let estimatedBytes = 0
  for (const entry of entries.values()) {
    references += entry.refs
    estimatedBytes += entry.bytes
  }
  return { textures: entries.size, references, estimatedBytes }
}

/** 输出纹理内存基线：注册表自有贴图 + 渲染器全局计数 */
export function logTextureMemoryBaseline(renderer?: { info?: { memory?: { textures?: number } } } | null): void {
  const stats = getTextureRegistryStats()
  const rendererTextures = Number(renderer?.info?.memory?.textures ?? 0)
  // eslint-disable-next-line no-console
  console.info(
    `[textureRegistry] 基线：注册表 ${stats.textures} 张 / 引用 ${stats.references} / 估算 ${(stats.estimatedBytes / 1024 / 1024).toFixed(2)}MB；renderer.info.memory.textures=${rendererTextures}`,
  )
}
