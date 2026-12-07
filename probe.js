/**
 * 场景探测工具 —— find / structure（搬自 new1）。
 *
 *   structure  读窗口的无障碍树（windows / tree / tile / reset）
 *   find       在图片或屏幕上找东西：grid 叠坐标网格 / probe 裁候选拼图
 *
 * 这两个是「不看图也能定位置」的主力：位置来自操作系统或程序计算，
 * 不靠模型从像素里认。拼图（tile / probe）解决的是另一个问题 ——
 * agent 看图之后唯一能说出来的只有「几号」，所以拼图上必须印编号，
 * 且编号和矩形要在同一份数据里绑死。
 */

import { registerFindTool } from './tools-host.js'
import { registerStructureTool } from './structure-host.js'

/**
 * 注册探测工具。
 * @param ctx - 调用方作用域。
 * @param registry - tools 注册表。
 */
export function registerProbeTools(ctx, registry) {
  if (registry === undefined || typeof registry.register !== 'function') return
  registerStructureTool(ctx, registry)
  registerFindTool(ctx, registry)
}