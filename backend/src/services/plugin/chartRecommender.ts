// 榜单类插件识别:这些插件只提供榜单/歌单元数据与平台搜索核实,本身不是可播源。
// 导入/同步时统一按「本地曲库 → go-music-dl 补全 → 未命中占位」处理,不能把榜单
// 平台自身当成可播来源入库(否则前端会显示 Apple Music / 华为音乐等假来源)。
import type { PluginManifest } from "../../plugins/types.js";
import { getPluginManifest } from "../../plugins/registry.js";

export function isChartRecommenderManifest(manifest: PluginManifest | undefined | null): boolean {
  if (!manifest || manifest.type !== "recommender") return false;
  const caps = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
  // 现有榜单插件都带 localPlatformRecommend;Apple/华为额外开放 playlistSearch/playlistSongs。
  // 以后新增榜单插件只要声明任一榜单/歌单能力,自动沿用同一导入规则。
  return (
    caps.includes("localPlatformRecommend") ||
    caps.includes("playlistSearch") ||
    caps.includes("playlistSongs")
  );
}

export function isChartRecommenderProvider(providerId: string): boolean {
  return isChartRecommenderManifest(getPluginManifest(providerId));
}
