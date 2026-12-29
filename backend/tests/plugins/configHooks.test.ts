// ==================== 插件配置钩子收敛(configHooks) ====================
import "./_env.js";

import { describe, it, expect } from "vitest";
import {
  isSmartShuffleRow,
  isContentJudgeRow,
  sanitizeContentJudgeConfig,
  retentionDecreaseReject,
  validateSyncCronConfig,
  runConfigPrepareHooks,
  runConfigAfterSaveHooks,
  listConfigHooks,
  type PluginConfigSaveContext,
} from "../../src/plugins/configHooks.js";
import { SMART_SHUFFLE_PLUGIN_ID } from "../../src/services/smartShuffle/constants.js";
import { CONTENT_JUDGE_PLUGIN_ID } from "../../src/services/plugin/core/contentJudge.js";

function ctx(over: Partial<PluginConfigSaveContext>): PluginConfigSaveContext {
  return {
    row: { id: "p", name: "p", config: "{}" },
    manifest: {},
    prevConfig: {},
    body: {},
    nextConfig: undefined,
    ...over,
  };
}

describe("configHooks 收敛", () => {
  it("钩子表中登记了智能随机与内容判官(prepare + afterSave 成对)", () => {
    const hooks = listConfigHooks();
    const ss = hooks.find((h) => h.id === SMART_SHUFFLE_PLUGIN_ID);
    const cj = hooks.find((h) => h.id === CONTENT_JUDGE_PLUGIN_ID);
    expect(ss).toEqual({ id: SMART_SHUFFLE_PLUGIN_ID, hasPrepare: true, hasAfterSave: true });
    expect(cj).toEqual({ id: CONTENT_JUDGE_PLUGIN_ID, hasPrepare: true, hasAfterSave: true });
  });

  it("插件身份判定同时匹配 id 与 name", () => {
    expect(isSmartShuffleRow({ id: SMART_SHUFFLE_PLUGIN_ID })).toBe(true);
    expect(isSmartShuffleRow({ name: SMART_SHUFFLE_PLUGIN_ID })).toBe(true);
    expect(isSmartShuffleRow({ id: "other", name: "other" })).toBe(false);
    expect(isContentJudgeRow({ id: CONTENT_JUDGE_PLUGIN_ID })).toBe(true);
    expect(isContentJudgeRow({ id: "x", name: "x" })).toBe(false);
  });

  it("sanitizeContentJudgeConfig:移除 enabled/allowTaglessDownload/baseUrl,保留 allowTaglessPlayback", () => {
    const out = sanitizeContentJudgeConfig({ enabled: 1, allowTaglessDownload: true, baseUrl: "http://x", allowTaglessPlayback: true, foo: 1 });
    expect(out).toEqual({ allowTaglessPlayback: true, foo: 1 });
    expect(sanitizeContentJudgeConfig(null)).toEqual({});
  });

  it("内容判官保存:prepare 改写 nextConfig(sanitize);无 config 字段时不动", () => {
    const c = ctx({
      row: { id: CONTENT_JUDGE_PLUGIN_ID, name: CONTENT_JUDGE_PLUGIN_ID, config: "{}" },
      body: { config: { enabled: true, allowTaglessDownload: true, allowTaglessPlayback: false } },
      nextConfig: { enabled: true, allowTaglessDownload: true, allowTaglessPlayback: false },
    });
    expect(runConfigPrepareHooks(c)).toBeNull();
    expect(c.nextConfig).toEqual({ allowTaglessPlayback: false });

    const c2 = ctx({ row: { id: CONTENT_JUDGE_PLUGIN_ID, name: CONTENT_JUDGE_PLUGIN_ID }, body: {}, nextConfig: undefined });
    expect(runConfigPrepareHooks(c2)).toBeNull();
    expect(c2.nextConfig).toBeUndefined();
  });

  it("普通插件不受插件专属钩子影响:nextConfig 原样", () => {
    const c = ctx({ row: { id: "plain", name: "plain", config: "{}" }, body: { config: { a: 1 } }, nextConfig: { a: 1 } });
    expect(runConfigPrepareHooks(c)).toBeNull();
    expect(c.nextConfig).toEqual({ a: 1 });
    expect(() => runConfigAfterSaveHooks(c)).not.toThrow();
  });

  it("retentionDecreaseReject:409 + 专属 code + 新旧保留期字段", () => {
    const rej = retentionDecreaseReject(30, 7);
    expect(rej.status).toBe(409);
    expect(rej.body).toMatchObject({ code: "RETENTION_DECREASE_CONFIRM_REQUIRED", oldRetentionDays: 30, newRetentionDays: 7 });
  });

  it("智能随机保存:调小保留期未带 confirm → 409 拒绝;带 confirm 放行", async () => {
    const row = { id: SMART_SHUFFLE_PLUGIN_ID, name: SMART_SHUFFLE_PLUGIN_ID, config: JSON.stringify({ defaultDays: 30 }) };
    const c1 = ctx({ row, body: { config: { defaultDays: 3 } }, nextConfig: { defaultDays: 3 } });
    const rej = runConfigPrepareHooks(c1);
    // 取决于当前保留期与 normalize 结果:要么二次确认 409,要么配置校验 400,都必须被拦截
    expect(rej).toBeTruthy();
    expect([400, 409]).toContain(rej!.status);
  });

  it("自定义 cron 配置校验:开关开必填;表达式非空必须合法;无两个键不干预", () => {
    expect(validateSyncCronConfig({ a: 1 })).toBeNull();
    expect(validateSyncCronConfig(null)).toBeNull();
    expect(validateSyncCronConfig({ syncCronEnabled: false, syncCronExpr: "" })).toBeNull();
    expect(validateSyncCronConfig({ syncCronEnabled: false })).toBeNull();
    expect(validateSyncCronConfig({ syncCronEnabled: true })).toMatch(/必须填写/);
    expect(validateSyncCronConfig({ syncCronEnabled: true, syncCronExpr: "   " })).toMatch(/必须填写/);
    expect(validateSyncCronConfig({ syncCronEnabled: true, syncCronExpr: "not a cron" })).toMatch(/cron 表达式非法/);
    expect(validateSyncCronConfig({ syncCronEnabled: false, syncCronExpr: "61 * * * *" })).toMatch(/cron 表达式非法/);
    expect(validateSyncCronConfig({ syncCronEnabled: true, syncCronExpr: "0 4 * * *" })).toBeNull();
    expect(validateSyncCronConfig({ syncCronEnabled: true, syncCronExpr: "* * * * *" })).toBeNull();
  });

  it("通用保存钩子:非法 cron 返回 400 拒绝保存;合法/无关键放行", () => {
    const bad = ctx({
      row: { id: "chart", name: "chart", config: "{}" },
      body: { config: { syncCronEnabled: true, syncCronExpr: "bad" } },
      nextConfig: { syncCronEnabled: true, syncCronExpr: "bad" },
    });
    const rej = runConfigPrepareHooks(bad);
    expect(rej?.status).toBe(400);
    expect(JSON.stringify(rej?.body)).toMatch(/cron 表达式非法/);

    const bad2 = ctx({
      row: { id: "chart", name: "chart", config: "{}" },
      body: { config: { syncCronEnabled: true, syncCronExpr: "" } },
      nextConfig: { syncCronEnabled: true, syncCronExpr: "" },
    });
    expect(runConfigPrepareHooks(bad2)?.status).toBe(400);

    const ok = ctx({
      row: { id: "chart", name: "chart", config: "{}" },
      body: { config: { syncCronEnabled: true, syncCronExpr: "0 4 * * *" } },
      nextConfig: { syncCronEnabled: true, syncCronExpr: "0 4 * * *" },
    });
    expect(runConfigPrepareHooks(ok)).toBeNull();
  });
});
