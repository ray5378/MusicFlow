// ==================== 音频管道通道注册中心 ====================
//
// 通道清单由插件自述(`impl.pipelineChannel`),核心只做聚合与排序:
//   · 「客户端」playerPage 插件声明 http(本机 / Web / 客户端出流);
//   · 三个渲染器插件各自声明 dlna / sendspin / airplay。
// 因此新增渲染器协议时,只要插件带上 `pipelineChannel`,设置页的通道开关与
// 回退设备就会自动出现,核心不需要改一行代码,也不出现协议字面量。
//
// 本模块是叶子(只依赖类型),不会反向 import 插件实现 —— 插件在注册时调用
// `registerPipelineChannel()` 把自己登记进来,避免 ESM 初始化环。
import type { PipelineChannelDecl } from "../../plugins/types.js";

const decls = new Map<string, PipelineChannelDecl>();

/** 插件注册通道声明(幂等;同 key 后注册的覆盖先注册的)。 */
export function registerPipelineChannel(decl: PipelineChannelDecl): void {
  if (!decl || typeof decl.key !== "string" || !decl.key) return;
  decls.set(decl.key, { key: decl.key, labelKey: decl.labelKey, order: decl.order });
}

/** 全部已注册通道,按 order 升序(同 order 按 key 字典序)。 */
export function listPipelineChannels(): PipelineChannelDecl[] {
  return [...decls.values()].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
}

/** 该通道是否已被某个插件声明。 */
export function hasPipelineChannel(key: string): boolean {
  return decls.has(key);
}

/** 撤销通道声明（插件卸载时调用；同 key 仍被其它插件声明则保留）。 */
export function unregisterPipelineChannel(key: string): void {
  decls.delete(key);
}

/** 通道开关在设置库里的键名(`pipeline.<key>`)。 */
export function pipelineChannelSettingKey(key: string): string {
  return `pipeline.${key}`;
}

/** 仅供单测:清空注册表。 */
export function _resetPipelineChannelsForTest(): void {
  decls.clear();
}
