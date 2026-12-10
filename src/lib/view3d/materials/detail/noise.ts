/**
 * 程序化纹理公共噪声工具（确定性、可平铺、无 DOM 依赖）
 *
 * 约定：
 * - 不使用 Math.random，所有随机量由整数晶格哈希决定，同一输入两次生成结果逐字节一致；
 * - 噪声晶格按周期取模，保证贴图在 UV 平铺时左右/上下边界连续，不出现接缝；
 * - 仅被 `materials/detail/*` 的生成器使用。
 */

/** 确定性整数晶格哈希：把晶格坐标映射到 [0,1) */
export function hashLattice(ix: number, iy: number): number {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  h ^= h >>> 16
  return (h >>> 0) / 4294967296
}

/** smoothstep 平滑插值：消除晶格噪声的方向性棱线 */
export function smoothStep(t: number): number {
  return t * t * (3 - 2 * t)
}

/**
 * 采样可平铺值噪声
 * @param x 晶格 X 坐标（可为小数）
 * @param y 晶格 Y 坐标（可为小数）
 * @param period 该倍频的晶格周期，取模保证贴图边界连续
 * @param periodY 纵向周期（缺省与横向相同）；用于批刀痕、雨痕等各向异性纹理
 */
export function sampleNoise(x: number, y: number, period: number, periodY = period): number {
  const cx = Math.floor(x)
  const cy = Math.floor(y)
  const fx = smoothStep(x - cx)
  const fy = smoothStep(y - cy)
  // 负数取模归一化，保证晶格索引始终落在 [0, period)
  const x0 = ((cx % period) + period) % period
  const y0 = ((cy % periodY) + periodY) % periodY
  const x1 = (x0 + 1) % period
  const y1 = (y0 + 1) % periodY
  const v00 = hashLattice(x0, y0)
  const v10 = hashLattice(x1, y0)
  const v01 = hashLattice(x0, y1)
  const v11 = hashLattice(x1, y1)
  return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy
}

/**
 * 多倍频分形噪声
 * @param x 归一化 X（0~1 为一份贴图）
 * @param y 归一化 Y（0~1 为一份贴图）
 * @param baseFrequency 基础倍频数量（整数，保证可平铺）
 * @param octaves 叠加层数（每层频率翻倍、权重减半）
 */
export function fbm(x: number, y: number, baseFrequency: number, octaves = 3): number {
  let value = 0
  let amplitude = 0.5
  let frequency = baseFrequency
  let total = 0
  for (let i = 0; i < octaves; i++) {
    value += sampleNoise(x * frequency, y * frequency, frequency) * amplitude
    total += amplitude
    frequency *= 2
    amplitude *= 0.5
  }
  return total > 0 ? value / total : 0
}

/** 把 [0,1] 线性映射到 [min,max] 并夹紧 */
export function remap01(value: number, min: number, max: number): number {
  const v = value < 0 ? 0 : value > 1 ? 1 : value
  return min + (max - min) * v
}
