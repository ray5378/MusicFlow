// 运行监控只读查询与手动巡检接口(仅管理员)。
import type { Hono } from "hono";
import { adminMiddleware } from "../../middleware/auth.js";
import { BusinessErrorCode, apiError, apiErrorStatus } from "./shared.js";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { mediaSources } from "../../db/schema.js";
import { listRegistered } from "../../plugins/registry.js";
import { getMaDeviceSync } from "../../services/ma/runtime.js";
import { aggregateMonitorDevices } from "../../services/monitor/deviceAggregation.js";
import { getHealthMonitor } from "../../services/monitor/healthMonitor.js";
import { PLATFORM_NAMES, readExpiredCredentialPlatforms } from "../../services/monitor/checkers/platformCredential.js";
import { getMonitorConfig } from "../../services/monitor/config.js";
import { isAirPlayDeviceDisabled } from "../../services/deviceRegistry/airplayRecords.js";
import { isDeviceDisabled as isDlnaDeviceDisabled } from "../../services/deviceRegistry/dlnaRecords.js";
import type { MaDiscoveredDevice } from "../../services/ma/devices.js";
import type { MonitorTargetInfo } from "../../services/monitor/types.js";

export function registerMonitor(app: Hono): void {
  app.get("/v1/monitor/targets", adminMiddleware, (c) => {
    const devices = aggregateMonitorDevices(getMaDeviceSync()?.currentDevices || [], {
      isDisabled: (d) =>
        d.kind === "airplay" ? isAirPlayDeviceDisabled(d.deviceId)
        : d.kind === "dlna" ? isDlnaDeviceDisabled(d.deviceId)
        : false,
    }).active;
    const mon = getHealthMonitor();
    const statusOf = (id: string): Pick<MonitorTargetInfo, "status" | "reason" | "checkedAt"> => {
      const info = mon?.getStatus().statuses.find((s) => s.id === id);
      return info
        ? { status: info.status, reason: info.reason, checkedAt: info.checkedAt }
        : { status: "unchecked" };
    };
    const groups = {
      maDevices: [
        { id: "ma-devices:all", name: "全部 MA 设备", category: "ma_device", hint: `当前 ${devices.length} 台未禁用物理设备`, ...statusOf("ma-devices:all") },
        ...devices.map((d) => ({
          id: `ma-device:${d.id}`,
          name: d.name,
          category: "ma_device",
          hint: d.kinds.join(" + "),
          ...statusOf(`ma-device:${d.id}`),
        })),
      ],
      sourcePlugins: listRegistered()
        .filter(({ manifest, impl }) => manifest.type === "source" && typeof impl?.health === "function")
        .map(({ manifest }) => ({
          id: `source:${manifest.id}`,
          name: manifest.name,
          category: "source_plugin",
          ...statusOf(`source:${manifest.id}`),
        })),
      mediaSources: db.select().from(mediaSources).all().map((s) => ({
        id: `media:${s.id}`,
        name: s.name,
        category: "media_source",
        hint: s.type,
        ...statusOf(`media:${s.id}`),
      })),
      maBackend: [
        { id: "ma:backend", name: "MA 后端", category: "ma_backend", ...statusOf("ma:backend") },
      ],
      haosBackend: [
        { id: "haos:backend", name: "HAOS 智能家居", category: "haos_backend", ...statusOf("haos:backend") },
      ],
      credentials: Object.entries(PLATFORM_NAMES).map(([platform, label]) => ({
        id: `cookie:${platform}`,
        name: `${label}凭据`,
        category: "platform_credential",
        expired: readExpiredCredentialPlatforms().includes(platform),
        ...statusOf(`cookie:${platform}`),
      })),
    };
    return c.json({ groups, config: getMonitorConfig() });
  });

  app.get("/v1/monitor/status", adminMiddleware, (c) => {
    const mon = getHealthMonitor();
    return c.json(mon
      ? mon.getStatus()
      : { statuses: [], activeHooks: 0, inGrace: true, running: false });
  });

  app.post("/v1/monitor/run", adminMiddleware, async (c) => {
    const mon = getHealthMonitor();
    if (!mon) {
      const code = BusinessErrorCode.UNAVAILABLE;
      return c.json(apiError(code, "巡检服务未启动"), apiErrorStatus(code));
    }
    await mon.runCycle();
    return c.json({ success: true, ...mon.getStatus() });
  });
}
