/**
 * 表面颗粒叠加（像素级、确定性、可平铺、无 DOM 依赖）
 *
 * 立面贴图、装饰构件等 canvas/DataTexture 管线在近景下普遍「一片平涂」，
 * 缺少真实材料的大尺度色差、细砂颗粒与雨水冲刷痕。这里提供统一的像素级
 * 叠加函数，调用方只需把生成好的 RGBA 像素传进来。
 *
 * 约束：不使用 Math.random；噪声按整数周期取模，保证贴图平铺无接缝。
 */

import { fbm, hashLattice, sampleNoise } from './noise'

/** 大尺度斑块场 LUT 边长：斑块本身是低频量，逐像素跑多倍频噪声只为噪点服务，代价过高 */
const PATCH_LUT_SIZE = 64
/** 细砂颗粒的晶格周期（与贴图平铺周期一致） */
const GRAIN_PERIOD = 128

export interface SurfaceGrainOptions {
  /** 亮度起伏幅度（0.02~0.08 较自然） */
  strength: number
  /** 竖向雨痕强度，0 表示不叠加 */
  streak?: number
  /** 大尺度色差的周期数（越大色块越碎） */
  patchCycles?: number
  /** 相位偏移，用于同一张贴图的不同材质区域错开噪声 */
  seed?: number
}

/** 预计算可平铺斑块场（按像素中心采样，配合环绕双线性插值） */
function buildPatchLut(cycles: number): Float32Array {
  const size = PATCH_LUT_SIZE
  const lut = new Float32Array(size * size)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      lut[y * size + x] = fbm((x + 0.5) / size, (y + 0.5) / size, cycles, 3)
    }
  }
  return lut
}

/** 环绕双线性采样 LUT，保证贴图边界连续 */
function samplePatchLut(lut: Float32Array, u: number, v: number): number {
  const size = PATCH_LUT_SIZE
  const fx = u * size - 0.5
  const fy = v * size - 0.5
  const x0 = Math.floor(fx)
  const y0 = Math.floor(fy)
  const tx = fx - x0
  const ty = fy - y0
  const xa = ((x0 % size) + size) % size
  const ya = ((y0 % size) + size) % size
  const xb = (xa + 1) % size
  const yb = (ya + 1) % size
  const v00 = lut[ya * size + xa]
  const v10 = lut[ya * size + xb]
  const v01 = lut[yb * size + xa]
  const v11 = lut[yb * size + xb]
  return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty
}

/**
 * 就地叠加表面颗粒
 * @param data RGBA 像素（Uint8ClampedArray 或 Uint8Array）
 * @param width 贴图宽度
 * @param height 贴图高度
 */
export function applySurfaceGrain(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  options: SurfaceGrainOptions,
): void {
  const strength = Math.max(0, options.strength)
  const streak = Math.max(0, options.streak ?? 0)
  const patchCycles = Math.max(1, Math.round(options.patchCycles ?? 4))
  const seed = Math.round(options.seed ?? 0)
  if (strength === 0 && streak === 0) return

  // 斑块场只算 64²，其余像素走插值；1024² 贴图的生成耗时主要省在这里
  const patchLut = buildPatchLut(patchCycles)

  for (let y = 0; y < height; y++) {
    const v = y / height
    const gy = ((y * GRAIN_PERIOD) / height) | 0
    for (let x = 0; x < width; x++) {
      const u = x / width
      // 大尺度色差：同一面墙上的深浅斑块
      const patch = samplePatchLut(patchLut, u, v) - 0.5
      // 细砂颗粒：整数晶格哈希，一跳即得，不再做平滑插值
      const grain = hashLattice(((x * GRAIN_PERIOD) / width) | 0, gy + seed) - 0.5
      // 雨痕：横向高周期、纵向低周期 → 细长竖向条纹
      const rain = streak > 0 ? sampleNoise(u * 48 + seed, v * 3, 48, 3) : 0.5

      let factor = 1 + patch * strength * 1.8 + grain * strength
      if (streak > 0) factor -= Math.max(0, rain - 0.58) * streak * 3.2

      const offset = (y * width + x) * 4
      for (let c = 0; c < 3; c++) {
        // 只调制后向像素的 RGB，保留 alpha
        const value = data[offset + c] * factor
        data[offset + c] = value < 0 ? 0 : value > 255 ? 255 : Math.round(value)
      }
    }
  }
}
