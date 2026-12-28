import { describe, it, expect } from "vitest";
import { defaultMonitorConfig, getMonitorConfig, MONITOR_NUM_SPECS } from "../../src/services/monitor/config.js";
import { redactText, hostOfUrl, isValidMonitorTargetId, sanitizeMonitorTargets } from "../../src/services/monitor/types.js";
import { monitorManifest } from "../../src/services/plugin/core/monitor.js";

describe("core-monitor 配置门面", () => {
  it("默认值符合任务文档", () => {
    const c = defaultMonitorConfig();
    expect(c.enabled).toBe(true);
    expect(c.intervalSec).toBe(60);
    expect(c.mediaIntervalSec).toBe(300);
    expect(c.pluginTimeoutSec).toBe(15);
    expect(c.probeTimeoutSec).toBe(5);
    expect(c.failThreshold).toBe(2);
    expect(c.recoverThreshold).toBe(2);
    expect(c.cooldownSec).toBe(300);
    expect(c.maxAlerts).toBe(5);
    expect(c.monitorDevices).toBe(true);
    expect(c.monitorSourcePlugins).toBe(true);
    expect(c.monitorMediaSources).toBe(true);
    expect(c.monitorMaBackend).toBe(true);
    expect(c.monitorCredentials).toBe(true);
  });

  it("无插件行时读默认且不抛错", () => {
    expect(getMonitorConfig()).toEqual(defaultMonitorConfig());
  });

  it("数值范围定义与任务文档一致", () => {
    expect(MONITOR_NUM_SPECS.intervalSec).toEqual({ min: 15, max: 600, def: 60 });
    expect(MONITOR_NUM_SPECS.mediaIntervalSec).toEqual({ min: 60, max: 3600, def: 300 });
    expect(MONITOR_NUM_SPECS.pluginTimeoutSec).toEqual({ min: 3, max: 60, def: 15 });
    expect(MONITOR_NUM_SPECS.probeTimeoutSec).toEqual({ min: 2, max: 30, def: 5 });
    expect(MONITOR_NUM_SPECS.failThreshold).toEqual({ min: 1, max: 10, def: 2 });
    expect(MONITOR_NUM_SPECS.recoverThreshold).toEqual({ min: 1, max: 10, def: 2 });
    expect(MONITOR_NUM_SPECS.cooldownSec).toEqual({ min: 0, max: 86400, def: 300 });
    expect(MONITOR_NUM_SPECS.maxAlerts).toEqual({ min: 1, max: 999999, def: 5 });
  });

  it("插件配置 schema:maxAlerts 默认 5 且不封顶、紧跟 cooldownSec;cooldownSec 上限 1 天", () => {
    const fields = monitorManifest.configSchema || [];
    const idxMax = fields.findIndex((f) => f.key === "maxAlerts");
    const idxCd = fields.findIndex((f) => f.key === "cooldownSec");
    expect(idxMax).toBeGreaterThan(-1);
    expect(idxMax).toBe(idxCd + 1);
    const maxAlerts = fields[idxMax] as any;
    expect(maxAlerts).toMatchObject({ type: "number", min: 1, default: 5 });
    expect(maxAlerts.max).toBeUndefined();
    expect(String(maxAlerts.help)).toContain("默认 5");
    const cd = fields[idxCd] as any;
    expect(cd).toMatchObject({ type: "number", min: 0, max: 86400, default: 300 });
    expect(String(cd.help)).toContain("86400");
    const en = monitorManifest.i18n?.en?.fields as any;
    expect(en?.maxAlerts?.label).toBe("Max alerts per item");
    expect(String(en?.cooldownSec?.help)).toContain("86400");
  });
});

describe("脱敏与目标 ID 校验", () => {
  it("隐藏 URL userinfo、密码、Token 与查询串", () => {
    const s = redactText("connect http://user:pass@192.168.10.240:18180/api?token=abc123 failed; token=xyz; Authorization: Bearer secretvalue");
    expect(s).not.toContain("pass@");
    expect(s).not.toContain("abc123");
    expect(s).not.toContain("secretvalue");
    expect(s).toContain("192.168.10.240:18180");
  });

  it("hostOfUrl 只留主机端口", () => {
    expect(hostOfUrl("http://admin:pw@192.168.10.240:18180/a?b=1")).toBe("192.168.10.240:18180");
    expect(hostOfUrl("garbage")).toBe("");
  });

  it("目标 ID 只校验前缀、去重、不校验存在性", () => {
    expect(isValidMonitorTargetId("ma-devices:all")).toBe(true);
    expect(isValidMonitorTargetId("ma-device:any-missing-id")).toBe(true);
    expect(isValidMonitorTargetId("source:go-music-dl")).toBe(true);
    expect(isValidMonitorTargetId("media:abc")).toBe(true);
    expect(isValidMonitorTargetId("ma:backend")).toBe(true);
    expect(isValidMonitorTargetId("cookie:netease")).toBe(true);
    expect(isValidMonitorTargetId("unknown:foo")).toBe(false);
    expect(sanitizeMonitorTargets(["ma-device:x", "ma-device:x", "bad:1", "cookie:qq"])).toEqual(["ma-device:x", "cookie:qq"]);
  });
});
