/**
 * 图层角色解析：把「墙体图层勾选」与「门窗类型下拉」整理成生成阶段使用的角色表。
 *
 * 铁律：**未勾选的图层不产出任何构件**——勾选是生成的前提，下拉只在勾选的图层内
 * 细分角色（门 / 窗 / 幕墙 / 白膜墙）。
 */

import type { OpeningKind } from './doorWindowModel'

/** 图层在生成阶段扮演的角色：门 / 窗 / 玻璃幕墙 / 白膜墙 */
export type LayerRole = OpeningKind | 'curtain' | 'massing'

/** 解析图层角色所需的配置 */
export interface LayerRoleInput {
  /** 勾选为墙体图层的图层名 */
  wallLayers: readonly string[]
  /** 下拉里显式设置的门窗类型；未设置的图层不出现在表里 */
  openingKinds: Readonly<Record<string, OpeningKind | 'curtain' | 'wall'>>
}

/**
 * 解析参与生成的图层角色。
 *
 * 只有勾选的墙体图层会进角色表：
 * - 下拉选「门 / 窗 / 幕墙」的原样保留；
 * - 其余（含「忽略」「墙体」）按白膜墙。
 *
 * 未勾选的图层一律不进角色表：即使下拉显示自动预判的「门」，也不参与识别与生成。
 */
export function resolveLayerRoles(input: LayerRoleInput): Record<string, LayerRole> {
  const roles: Record<string, LayerRole> = {}
  for (const name of input.wallLayers) {
    const kind = input.openingKinds[name]
    roles[name] = kind === 'door' || kind === 'window' || kind === 'curtain' ? kind : 'massing'
  }
  return roles
}
