import { describe, it, expect } from "vitest";
import {
  SCHEDULE_GROUP,
  SCHEDULED_CAPS,
  SCHEDULE_FIELDS,
  BATCH_GROUP,
  BATCH_PARALLEL_FIELD,
  withScheduleFields,
  isBatchCapable,
  withBatchParallelField,
} from "../../src/services/plugin/scheduleFields.js";
import type { PluginManifest } from "../../src/plugins/types.js";

function manifest(patch: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: "p1", name: "P1", version: "1.0.0", description: "", capabilities: [],
    configSchema: [], ...patch,
  } as PluginManifest;
}

// 歌单插件共用调度开关：按能力/声明幂等注入 schedule 与 batch 字段。
describe("withScheduleFields（定时开关注入）", () => {
  it("常量契约：默认 scheduleEnabled=true / runOnBoot=false", () => {
    expect(SCHEDULE_FIELDS.find((f) => f.key === "scheduleEnabled")?.default).toBe(true);
    expect(SCHEDULE_FIELDS.find((f) => f.key === "runOnBoot")?.default).toBe(false);
    expect(SCHEDULE_FIELDS.every((f) => f.group === SCHEDULE_GROUP)).toBe(true);
  });

  it("无调度能力且 schedules 未声明 → 不注入", () => {
    const m = manifest({ capabilities: ["source"] });
    expect(withScheduleFields(m).configSchema).toEqual([]);
  });

  it("声明了 SCHEDULED_CAPS 之一（缺省 schedules）→ 注入两个字段", () => {
    const m = manifest({ capabilities: ["dailyPlaylist"] });
    const out = withScheduleFields(m);
    expect(out.configSchema.map((f) => f.key)).toEqual(["scheduleEnabled", "runOnBoot"]);
  });

  it("schedules=true 全注入，false 不注入", () => {
    expect(withScheduleFields(manifest({ schedules: true })).configSchema.length).toBe(2);
    expect(withScheduleFields(manifest({ schedules: false, capabilities: ["dailyPlaylist"] })).configSchema).toEqual([]);
  });

  it("schedules 对象按逐项 true 选择子集", () => {
    const out = withScheduleFields(manifest({ schedules: { scheduleEnabled: true, runOnBoot: false } as any }));
    expect(out.configSchema.map((f) => f.key)).toEqual(["scheduleEnabled"]);
  });

  it("幂等：已有字段不重复注入", () => {
    const m = manifest({ capabilities: ["dailyPlaylist"], configSchema: [SCHEDULE_FIELDS[0]] });
    const out = withScheduleFields(m);
    expect(out.configSchema.filter((f) => f.key === "scheduleEnabled").length).toBe(1);
    expect(out.configSchema.length).toBe(2);
  });

  it("畸形 manifest 原样返回", () => {
    expect(withScheduleFields({ configSchema: null } as any).configSchema).toBeNull();
  });

  it("注入字段为独立克隆:两个 manifest 不共享字段对象,改写互不影响", () => {
    const a = withScheduleFields(manifest({ id: "a", capabilities: ["dailyPlaylist"] }));
    const b = withScheduleFields(manifest({ id: "b", capabilities: ["dailyPlaylist"] }));
    const fa = a.configSchema.find((f) => f.key === "scheduleEnabled")!;
    const fb = b.configSchema.find((f) => f.key === "scheduleEnabled")!;
    expect(fa).not.toBe(fb);
    expect(fa).not.toBe(SCHEDULE_FIELDS[0]);
    expect(fb).not.toBe(SCHEDULE_FIELDS[0]);
    fa.label = "被插件 A 改写";
    fa.default = "改";
    expect(fb.label).toBe("参与每日定时同步");
    expect(fb.default).toBe(true);
    expect(SCHEDULE_FIELDS[0].label).toBe("参与每日定时同步");
    expect(SCHEDULE_FIELDS[0].default).toBe(true);
  });
});

describe("isBatchCapable / withBatchParallelField（并行开关注入）", () => {
  it("SCHEDULED_CAPS 能力 → batch capable", () => {
    expect(isBatchCapable(manifest({ capabilities: ["playlistImport"] }))).toBe(true);
    expect(isBatchCapable(undefined)).toBe(false);
    expect(isBatchCapable(manifest({ capabilities: [] }))).toBe(false);
  });

  it("longRunning 非空 → capable", () => {
    expect(isBatchCapable(manifest({ longRunning: { do: async () => {} } } as any))).toBe(true);
    expect(isBatchCapable(manifest({ longRunning: {} } as any))).toBe(false);
  });

  it("batch capable 才注入 batchParallel，默认 false", () => {
    expect(BATCH_PARALLEL_FIELD.default).toBe(false);
    expect(BATCH_PARALLEL_FIELD.group).toBe(BATCH_GROUP);
    const out = withBatchParallelField(manifest({ capabilities: ["dailyPlaylist"] }));
    expect(out.configSchema.some((f) => f.key === "batchParallel")).toBe(true);
    const no = withBatchParallelField(manifest({ capabilities: ["source"] }));
    expect(no.configSchema).toEqual([]);
  });

  it("幂等：已有 batchParallel 不重复", () => {
    const m = manifest({ capabilities: ["dailyPlaylist"], configSchema: [BATCH_PARALLEL_FIELD] });
    const out = withBatchParallelField(m);
    expect(out.configSchema.filter((f) => f.key === "batchParallel").length).toBe(1);
  });

  it("batchParallel 注入为独立克隆:改写一个 manifest 不影响其他 manifest 与常量", () => {
    const a = withBatchParallelField(manifest({ id: "a", capabilities: ["dailyPlaylist"] }));
    const b = withBatchParallelField(manifest({ id: "b", capabilities: ["dailyPlaylist"] }));
    const fa = a.configSchema.find((f) => f.key === "batchParallel")!;
    const fb = b.configSchema.find((f) => f.key === "batchParallel")!;
    expect(fa).not.toBe(fb);
    expect(fa).not.toBe(BATCH_PARALLEL_FIELD);
    fa.help = "被改写";
    expect(fb.help).toBe(BATCH_PARALLEL_FIELD.help);
    expect(BATCH_PARALLEL_FIELD.help).not.toBe("被改写");
  });
});
