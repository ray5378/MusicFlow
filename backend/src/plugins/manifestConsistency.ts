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

// ==================== 能力 ↔ 方法 ↔ 权限 一致性(运行时 fail-fast) ====================
//
// 2026-12-29:此前「声明了能力但 create(host) 没返回对应方法」只在调用那一刻
// 才暴 `xxx is not a function`(用户侧看到 500),「实现了方法但没声明能力」则
// 静默不暴露(调用等于不存在)。这里在加载期做一次性静态核对:
//   - 声明的每个能力(在 CAP_METHODS 有映射的)必须至少实现一个对应方法 → 否则拒绝加载;
//   - 实现了某方法却没有声明它能归属的任一能力 → 仅告警(运行时确实不暴露);
//   - 能力推导出的必需权限必须被生效权限覆盖 → 否则拒绝加载(防御性不变量)。

/** 非能力方法:可选钩子/扩展入口,不参与「方法→能力」反向核对。 */
const NON_CAPABILITY_HOOKS = new Set([
  "health",
  "runtimeInfo",
  "test",
  "subscription",
  "configure",
  "create",
]);

export interface CapabilityConsistencyResult {
  /** 必须拒绝加载的硬错误 */
  errors: string[];
  /** 仅告警(不影响加载) */
  warnings: string[];
}

/**
 * 校验 manifest.capabilities 与插件实际实现的方法/生效权限是否自洽。
 * @param presentMethods 插件 VM 内 create(host) 返回对象上的方法名(沙箱 sandbox.presentMethods())
 * @param capMethods     能力→方法映射(传 sandbox.CAP_METHODS;测试可传最小表)
 */
export function checkCapabilityConsistency(
  manifest: PluginManifest,
  presentMethods: Iterable<string>,
  capMethods: Record<string, string[]>,
): CapabilityConsistencyResult {
  const present = new Set<string>();
  for (const m of presentMethods) present.add(String(m));
  const caps = toStringList(manifest.capabilities);
  const errors: string[] = [];
  const warnings: string[] = [];

  // 1. 声明能力 → 至少实现一个方法
  for (const cap of caps) {
    const methods = capMethods[cap];
    if (!methods || methods.length === 0) continue; // 遗留能力(lyrics/webRotation)本就不暴露方法
    if (!methods.some((m) => present.has(m))) {
      errors.push(
        `能力 ${cap} 未实现任何方法(${methods.join("/")}):声明了能力却没有对应实现,调用必然失败;请补齐方法或从 capabilities 移除该能力`,
      );
    }
  }

  // 2. 方法 → 必须有声明它的能力(否则暴露不出来)
  const owners = new Map<string, string[]>();
  for (const [cap, methods] of Object.entries(capMethods)) {
    for (const m of methods) {
      const arr = owners.get(m) || [];
      if (!arr.includes(cap)) arr.push(cap);
      owners.set(m, arr);
    }
  }
  for (const m of present) {
    if (NON_CAPABILITY_HOOKS.has(m)) continue;
    const cs = owners.get(m);
    if (!cs || cs.length === 0) continue; // 未知方法:不在此处裁决(仓库守卫负责)
    if (!cs.some((c) => caps.includes(c))) {
      warnings.push(
        `方法 ${m} 已实现但未声明对应能力(${cs.join("/")}),运行时不会暴露给核心;如需生效请声明该能力`,
      );
    }
  }

  // 3. 能力所需权限 ⊆ 生效权限(由 effectivePermissions 自动并集保证,此处作为不变量防御)
  const eff = effectivePermissions(manifest);
  for (const cap of caps) {
    for (const perm of derivePermissions([cap])) {
      if (!permissionCoveredBy(perm, eff)) {
        errors.push(`能力 ${cap} 需要权限 ${perm},但生效权限未覆盖(${eff.join(",") || "空"})`);
      }
    }
  }
  // 4. manifest.jobs[].method 必须实际实现(否则到点才报「未实现」,问题难定位)
  const jobs = Array.isArray((manifest as any).jobs) ? ((manifest as any).jobs as any[]) : [];
  for (const j of jobs) {
    const m = typeof j?.method === "string" ? j.method.trim() : "";
    if (!m) continue; // 结构缺失由 validateManifest 拦截
    if (!present.has(m)) {
      errors.push(
        `manifest.jobs 声明的方法 ${m} 未实现(create(host) 返回对象上没有该方法),定时触发必然失败;请实现该方法或从 jobs 移除`,
      );
    }
  }
  return { errors, warnings };
}
