// ==================== 外置插件 manifest 契约一致性校验 ====================
//
// 背景:外置插件目录里有两份声明——plugin.json(展示给用户、也是唯一授权契约)与
// index.js 里的 globalThis.__mfPlugin.manifest(运行时被沙箱读取)。过去两者只比对
// id/version,permissions/capabilities 不一致时运行时取并集 → 「页面展示权限 A、
// 实际跑权限 B」,用户可以据此判断信任却在看到的是失真清单。
//
// 现行口径(开放第三方生态,用户自担信任、系统守边界):
//   - plugin.json 是唯一权威:能力面(capabilities)必须与 index.js 完全一致;
//   - index.js 声明的 permissions 不得超出 plugin.json 契约(含按 capabilities
//     推导出的必备权限);
//   - plugin.json 可以比 index.js 多声明(展示比实际更保守),不视为越界;
//   - 违背契约 → 拒绝加载,日志/错误文案明确指出「请同步 plugin.json」。
//
// 这样「展示的权限清单」永远覆盖「实际能用的权限」,展示不再失真。

import type { PluginManifest } from "./types.js";
import { derivePermissions } from "./permissionDerivation.js";

function toStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => String(x)) : [];
}

function sameSet(a: string[], b: string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

/** 单条权限是否被 allowed 覆盖:精确匹配、`ns.*` 命名空间通配、全局 `*`。 */
export function permissionCoveredBy(perm: string, allowed: string[]): boolean {
  if (allowed.includes("*") || allowed.includes(perm)) return true;
  const i = perm.indexOf(":");
  if (i > 0 && allowed.includes(`${perm.slice(0, i)}.*`)) return true;
  return false;
}

/** 按权威 manifest(plugin.json 或裸目录的 index.js)计算实际生效权限。
 *  = 声明权限 ∪ 能力推导权限;source 类型插件按契约必然需要 `net`(最小补齐,
 *  绝不动用 jsenv/command/*)。 */
export function effectivePermissions(manifest: PluginManifest): string[] {
  const out = new Set<string>([
    ...toStringList(manifest.permissions),
    ...derivePermissions(toStringList(manifest.capabilities)),
  ]);
  if (manifest.type === "source") out.add("net");
  return [...out];
}

/**
 * 校验 index.js 的 manifest 是否超出 plugin.json 契约。
 * @returns null=一致或未越界;非 null=可读的中文拒绝原因。
 */
export function checkManifestContract(
  contract: PluginManifest,
  declared: PluginManifest,
): string | null {
  const contractCaps = toStringList(contract.capabilities);
  const declaredCaps = toStringList(declared.capabilities);
  if (!sameSet(contractCaps, declaredCaps)) {
    return (
      `index.js 的 capabilities(${declaredCaps.join(",") || "空"})与 plugin.json` +
      `(${contractCaps.join(",") || "空"})不一致,请同步 plugin.json`
    );
  }
  const allowed = effectivePermissions(contract);
  const extra = toStringList(declared.permissions).filter((p) => !permissionCoveredBy(p, allowed));
  if (extra.length > 0) {
    return `index.js 声明的权限超出 plugin.json 契约: ${extra.join(", ")},请同步 plugin.json`;
  }
  return null;
}
