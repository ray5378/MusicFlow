// ==================== AirPlay 渲染器插件 ====================
//
// 【当前定位：MA 模式下的 AirPlay 适配层】
// MusicFlow 已强制走 Music Assistant（MA）后端：AirPlay 设备的发现、RAOP/AP2
// 会话建立、音频推送与时间线全部由 MA 负责。本进程**不再**跑本地 AirPlay 桥，
// 也不再建 RAOP 会话。本插件只保留三件事：
//
//   1. 设备台账投影：把 MA 同步回来的 AirPlay 设备（`syncAirPlayDevicesFromMa`）
//      输出为 `discover()` 结果与播放器页的行（名称/在线/禁用/AP2 能力/别名）；
//   2. 播放器页模块：`playerPageModules()` 声明模块，`playerPageRows()` 输出每台
//      设备的操作（音频输出、改名、启用/禁用、删除）；「重新扫描」只是让 MA 重拉
//      一次台账，本进程绝不启动 mDNS；
//   3. 出流地址铸造：`createPlayer()` 返回 MA 协议播放器，`mint` 委托给
//      `/rest/airplay/stream/:token`（**音频字节仍由本进程提供**，MA 只做设备侧
//      控制与时间线）。
//
// 未配置 MA（`isMaBackend()` 为假）时不输出任何设备、播放器页为空，
// 页面提示用户去 MA 渲染后端插件填写地址与 Token。

import { listAirPlayDevices, hasAirPlayDevice } from "../../../services/airplay/control.js";
import { createAirPlaySession } from "../../../services/airplay/session.js";
import { isMaBackend } from "../../../services/ma/config.js";
import { createMaProtocolPlayer } from "../../../services/ma/player.js";
import { canUseRenderer } from "../../../services/access.js";
import type {
  RendererPlugin,
  PluginManifest,
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPageRow,
} from "../../../plugins/types.js";

export const AIRPLAY_RENDERER_ID = "airplay-renderer";

export const airplayRendererManifest: PluginManifest = {
  id: AIRPLAY_RENDERER_ID,
  name: "AirPlay 渲染器",
  version: "1.2.0",
  type: "renderer",
  // 描述按当前真实职责写：这是 MA 台账的 AirPlay 投影 + 出流地址提供者。
  description:
    "把 Music Assistant 发现到的 AirPlay 设备接入 MusicFlow 播放器页：设备清单、每台设备的操作，以及 AirPlay 出流地址（发现、AP2 配对与推流由 MA 负责）",
  capabilities: ["renderer"],
  // 阶段 5.1/5.2:自述归属协议 + 播放器能力位(开放集合)。核心据此筛选/查能力,不认插件名。
  protocols: ["airplay"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  // 内置渲染器一律不可停用(2026-11-27 用户裁决):AirPlay 是内建投屏主链路之一,
  // 服务随进程启动常驻;停机函数仅由进程停机路径使用,管理页开关不再联动。
  defaultEnabled: true,
  // 无配置项：设备发现、AP2 配对、延迟/加密/倍速等参数都在 MA 侧设置。
  configSchema: [],
  // 插件侧 i18n 字典:默认文案即中文,故 zh 省略、只补 en。前端按当前界面语言取用。
  i18n: {
    en: {
      name: "AirPlay Renderer",
      description:
        "Brings the AirPlay devices discovered by Music Assistant into the MusicFlow player page: device list, per-device actions, and the AirPlay stream URL (discovery, AP2 pairing and streaming are handled by MA)",
      documentation: `### What this plugin does now
MusicFlow runs on Music Assistant (MA). All AirPlay work — device discovery (mDNS), RAOP / AirPlay 2 session setup, audio delivery and the shared timeline — is done by MA. This process no longer runs a local AirPlay bridge and never opens a RAOP session itself. This plugin is the adapter between MA's device ledger and the MusicFlow player page:

1. **Device list** — projects MA's AirPlay devices into \`discover()\` and the player page rows (name / online / disabled / AP2 capability / alias);
2. **Player page module** — declares the AirPlay module and the per-device actions: audio output config, rename (per-user display name), enable/disable, delete offline devices. "Rescan" only asks MA to re-pull its device ledger; this process never starts mDNS;
3. **Stream URL** — \`createPlayer()\` returns an MA protocol player whose \`mint\` delegates to \`/rest/airplay/stream/:token\`. The **audio bytes are still served by this process**; MA handles the device-side session and the shared timeline.

### Notes
- With MA not configured, no devices are listed and the player page stays empty — configure the MA renderer backend plugin first;
- AirPlay 2 pairing, buffer depth and codec choices live on the MA side; this plugin exposes no such options.`,
    },
  },
  documentation: `### 功能介绍
把 Music Assistant（MA）发现到的 AirPlay 设备接入 MusicFlow 播放器页，并提供 AirPlay 出流地址。**设备发现（mDNS）、RAOP / AirPlay 2 会话建立、音频推送与时间线都由 MA 负责**，本进程不再跑本地 AirPlay 桥，也不再自建 RAOP 会话。

### 处理逻辑
1. **设备清单**：把 MA 同步回来的 AirPlay 设备投影成播放器页的行（名称 / 在线 / 禁用 / AP2 能力 / 改名状态）；
2. **播放器页模块**：本插件声明 AirPlay 模块，并为每台设备下发操作 —— 音频输出配置、改名（每用户显示名）、启用/禁用、离线设备删除；「重新扫描」只是让 MA 重拉一次台账，本进程绝不启动 mDNS；
3. **出流地址**：\`createPlayer()\` 返回 MA 协议播放器，\`mint\` 委托给 \`/rest/airplay/stream/:token\`。**音频字节仍由本进程提供**，MA 负责设备侧会话与时间线。

### 说明
- 未配置 MA 时不输出任何设备、播放器页为空，请先到「Music Assistant 渲染后端」插件填写地址与 Token；
- AirPlay 2 配对、缓冲深度、编码口径等参数都在 MA 侧，本插件不提供这些选项。`,
};

export const airplayRendererPlugin: RendererPlugin = {
  manifest: airplayRendererManifest,
  pipelineChannel: { key: "airplay", labelKey: "settings.pipeline.channelAirplay", order: 40 },
  /**
   * 播放器工厂(阶段 2 起,见 renderer-plugin-migration-plan §2.7a):
   * 必须同步返回;协议不匹配、或设备不在 AirPlay 设备档案中一律返回 null
   * (归属校验用 AirPlay 自身设备表,禁止盲透传);每次调用新建实例,不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "airplay") return null;
    // 未配置 MA：没有任何设备来源，播放器页为空（提示去插件页配置）。
    if (!isMaBackend()) return null;
    if (!hasAirPlayDevice(deviceId)) return null;
    // 设备发现/会话/推流/控制都由 MA 执行，本进程只提供出流 URL。
    return createMaProtocolPlayer("airplay", deviceId, {
      mint: (item, baseUrl) => createAirPlaySession(item.songId, deviceId, baseUrl).streamUrl,
    });
  },
  /**
   * 阶段 5.4 / V19:设备健康。三种「不出声」在这里可区分:
   * - 禁用 → disabled;AP2 未配对 → needsSetup + ap2-unpaired;mDNS 不在线 → offline。
   * 只读设备视图,不发起网络探测(health 查询每 5s 一次)。
   */
  getDeviceHealth(deviceId: string) {
    if (!isMaBackend()) {
      return { available: false, needsSetup: false, setupReason: "ma-not-configured", lastError: null };
    }
    const d = listAirPlayDevices().find((x) => x.id === deviceId);
    if (!d) return { available: false, needsSetup: false, setupReason: "not-found", lastError: null };
    if (d.disabled) return { available: false, needsSetup: false, setupReason: "disabled", lastError: null };
    if (d.ap2Capable && !d.ap2Paired) {
      return { available: false, needsSetup: true, setupReason: "ap2-unpaired", lastError: null };
    }
    return {
      available: !!d.available,
      needsSetup: false,
      ...(d.available ? {} : { setupReason: "offline" }),
      lastError: null,
    };
  },
  async discover() {
    // 未配置 MA：设备发现由 MA 负责，本进程不输出任何设备（播放器页为空）。
    if (!isMaBackend()) return [];
    return listAirPlayDevices().map((d) => ({
      id: d.id,
      name: d.name,
      type: "airplay",
      available: d.available,
      meta: {
        // [A10] TXT manufacturer/model 优先,其次 am;都没有才回落协议占位。
        manufacturer: d.manufacturer || d.am || "AirPlay",
        model: d.deviceModel || d.am || "RAOP",
        hasVolumeControl: true,
        supportsRsa: d.supportsRsa,
        supportsAp2: d.supportsAp2,
        ap2Protovers: d.ap2?.protovers,
      },
    }));
  },
  /** 「重新扫描」：MA 模式下只让 MA 重拉一次台账，绝不启动本进程 mDNS。 */
  async scan() {
    if (!isMaBackend()) return 0;
    const { getMaDeviceSync } = await import("../../../services/ma/runtime.js");
    await getMaDeviceSync()?.syncNow();
    return listAirPlayDevices().length;
  },

  // ---- 播放器页模块(B3) ----
  playerPageModules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "airplay",
      titleKey: "groups.airplayDevices",
      noteKey: isMaBackend() ? "groups.airplayNote" : "groups.maNotConfigured",
      emptyKey: "groups.noAirplayDevices",
      icon: "Airplay",
      order: 30,
      supportsScan: !!ctx?.perms?.use,
      layout: "list",
      moduleActions: [],
    }];
  },
  playerPageRows(_moduleId: string, ctx: PlayerPageContext): PlayerPageRow[] {
    // 未配置 MA：不输出任何行（播放器页保持为空）。
    if (!isMaBackend()) return [];
    return listAirPlayDevices()
      .filter((d) => ctx.isAdmin || (!d.disabled && canUseRenderer(ctx.userId, false, `airplay:${d.id}`)))
      .map((d) => {
        const peerId = `airplay:${d.id}`;
        const actions: PlayerPageRow["actions"] = [];
        // 已配对设备同样要能「重新配对」(设备重置/换钥匙串后需重走一次)。
        if (ctx.perms.manage && d.ap2Capable) {
          actions.push({
            key: "pair",
            labelKey: d.ap2Paired ? "groups.airplayRepair" : "groups.airplayPair",
            icon: "Pin",
            variant: "primary",
            component: "pairing",
            componentProps: { deviceId: d.id, name: d.displayName },
          });
        }
        // [C-14/O-03] AP2 抖动缓冲深度(按设备):0=自动(env/缺省),250–3000ms。
        // 只对 AP2 capable 显示(纯 AP1 设备没有 SETUP latencyMin 语义)。
        if (ctx.perms.manage && d.ap2Capable) {
          actions.push({
            key: "latency",
            labelKey: "groups.airplayBuffer",
            icon: "SlidersHorizontal",
            component: "airplay-latency",
            componentProps: { deviceId: d.id, name: d.displayName, latencyMs: d.ap2LatencyMs ?? 0 },
          });
        }
        // [C04 后续] 24bit hires 开关(桥 PCM s16le→s24le)。仅前置满足
        // (AP2 realtime + 已配对)的设备可切换;其余设备后端会 400,故不下发。
        if (ctx.perms.manage && d.hiresSupported) {
          actions.push({
            key: "hires",
            labelKey: d.hires ? "groups.airplayHiresDisable" : "groups.airplayHiresEnable",
            icon: "SlidersHorizontal",
            request: {
              method: "PUT",
              url: `/v1/airplay/devices/${encodeURIComponent(d.id)}/hires`,
              body: { enabled: !d.hires },
            },
            successKey: d.hires ? "groups.airplayHiresDisabled" : "groups.airplayHiresEnabled",
          });
        }
        // [P2 C02/C03/D03 前端] 按设备编辑桥协议偏好与 RAOP 加密口径。
        // 只做「下发设置」:两处都按下一轮建桥/重连生效,不重建当前会话。
        if (ctx.perms.manage) {
          const curMode = d.streamingMode ?? "auto";
          const modeOptions: { labelKey: string; value: string }[] = [
            { labelKey: "groups.airplayModeAuto", value: "auto" },
            { labelKey: "groups.airplayModeRaop", value: "raop" },
          ];
          // AP2 realtime 需要 AP2 能力 + 非 AP2-only + 已配对(与后端校验一致);
          // compat 只在 AP2 设备上有意义(RAOP 传输 + et∋4 auth-setup)。
          if (d.ap2Capable) {
            modeOptions.push(
              { labelKey: "groups.airplayModeAp2", value: "ap2-realtime" },
              { labelKey: "groups.airplayModeCompat", value: "ap2-compat" },
            );
          }
          actions.push({
            key: "streaming-mode",
            labelKey: "groups.airplayStreamingMode",
            icon: "SlidersHorizontal",
            dialog: {
              titleKey: "groups.airplayStreamingModeTitle",
              fields: [{
                key: "mode",
                labelKey: "groups.airplayStreamingMode",
                type: "select",
                required: true,
                defaultValue: curMode,
                options: modeOptions,
                helpKey: "groups.airplayStreamingModeHelp",
              }],
            },
            request: {
              method: "PUT",
              url: `/v1/airplay/devices/${encodeURIComponent(d.id)}/streaming-mode`,
              body: { mode: "{{mode}}" },
            },
            successKey: "groups.airplayStreamingModeSaved",
          });
          actions.push({
            key: "encryption",
            labelKey: "groups.airplayEncryption",
            icon: "SlidersHorizontal",
            dialog: {
              titleKey: "groups.airplayEncryptionTitle",
              fields: [{
                key: "mode",
                labelKey: "groups.airplayEncryption",
                type: "select",
                required: true,
                defaultValue: d.encryption ?? "auto",
                options: [
                  { labelKey: "groups.airplayEncModeAuto", value: "auto" },
                  { labelKey: "groups.airplayEncModeOn", value: "on" },
                  { labelKey: "groups.airplayEncModeOff", value: "off" },
                ],
                helpKey: "groups.airplayEncryptionHelp",
              }],
            },
            request: {
              method: "PUT",
              url: `/v1/airplay/devices/${encodeURIComponent(d.id)}/encryption`,
              body: { mode: "{{mode}}" },
            },
            successKey: "groups.airplayEncryptionSaved",
          });
        }
        // [B08] 密码保护设备(TXT pw=true):设置访问密码后 RAOP 与会话走 Digest 认证。
        // 密码只下发不回显(defaultValue 留空),清除 = 提交空串。
        if (ctx.perms.manage && d.passwordRequired) {
          actions.push({
            key: "raop-password",
            labelKey: d.passwordConfigured ? "groups.airplayPasswordEdit" : "groups.airplayPasswordSet",
            icon: "KeyRound",
            dialog: {
              titleKey: "groups.airplayPasswordTitle",
              fields: [{
                key: "password",
                labelKey: "groups.airplayPassword",
                type: "password",
                required: true,
                maxlength: 128,
                placeholderKey: "groups.airplayPasswordPlaceholder",
                helpKey: "groups.airplayPasswordHelp",
              }],
            },
            request: {
              method: "PUT",
              url: `/v1/airplay/devices/${encodeURIComponent(d.id)}/raop-password`,
              body: { password: "{{password}}" },
            },
            successKey: "groups.airplayPasswordSaved",
          });
        }
        // 与旧页一致:改名是**每用户显示名**(renderer.use 即可),不写全局设备 alias。
        if (ctx.perms.use) {
          actions.push({
            key: "rename",
            labelKey: "groups.rename",
            icon: "Pencil",
            clientAction: "rename-peer",
            componentProps: { peerId },
          });
        }
        if (ctx.perms.manage) {
          actions.push({
            key: "disabled",
            labelKey: d.disabled ? "groups.enable" : "groups.disable",
            icon: "CircleSlash",
            variant: d.disabled ? "default" : "danger",
            confirmKey: d.disabled ? "groups.enableConfirm" : "groups.disableConfirm",
            request: { method: "PUT", url: `/v1/airplay/devices/${encodeURIComponent(d.id)}/disabled`, body: { disabled: !d.disabled } },
            successKey: d.disabled ? "groups.enabledNamed" : "groups.disabledNamed",
          });
          if (!d.available) {
            actions.push({
              key: "delete",
              labelKey: "groups.delete",
              icon: "Trash2",
              variant: "danger",
              confirmKey: "groups.deleteDeviceConfirm",
              request: { method: "DELETE", url: `/v1/airplay/devices/${encodeURIComponent(d.id)}` },
              successKey: "groups.deviceDeleted",
            });
          }
        }
        // [C03/C04 后续] MA 对齐的按设备配置回显:实际路由 / 加密口径 / 24bit 载体。
        // 路由按「用户模式 + 能力」折算,与 selectAirPlayBridgeProtocol 的判据一致
        // (auto/强制 AP2 但未配对 ⇒ 回落 RAOP;compat 保留独立展示)。
        const mode = d.streamingMode ?? "auto";
        const route = mode === "ap2-compat"
          ? "ap2-compat"
          : (mode === "auto" || mode === "ap2-realtime") && d.ap2Capable && d.ap2Paired
            ? "ap2-realtime"
            : "raop";
        const encryption = d.encryption ?? "auto";
        return {
          key: peerId,
          peerId,
          title: d.displayName,
          subtitle: `${d.host}:${d.port}`,
          icon: "Airplay",
          available: !!d.available,
          disabled: !!d.disabled,
          renamed: !!d.alias,
          tags: [
            ...(d.ap2Capable ? [{ text: "AP2", type: "info" as const }] : []),
            ...(d.ap2Capable ? [{ textKey: d.ap2Paired ? "groups.airplayPaired" : "groups.airplayUnpaired", type: "info" as const }] : []),
            {
              textKey: route === "ap2-realtime"
                ? "groups.airplayRouteAp2"
                : route === "ap2-compat"
                  ? "groups.airplayRouteCompat"
                  : "groups.airplayRouteRaop",
              type: "info" as const,
            },
            {
              textKey: encryption === "on"
                ? "groups.airplayEncOn"
                : encryption === "off"
                  ? "groups.airplayEncOff"
                  : "groups.airplayEncAuto",
              type: "info" as const,
            },
            ...(d.hiresSupported
              ? [{ textKey: d.hires ? "groups.airplayHiresOn" : "groups.airplayHiresOff", type: d.hires ? ("success" as const) : ("info" as const) }]
              : []),
            // 链路状态与旧页一致:在网(mDNS 可见)才亮「已连接」。
            ...(d.available ? [{ textKey: "groups.airplayLinkOn", type: "success" as const }] : []),
            ...(d.available ? [] : [{ textKey: "groups.offline", type: "warning" as const }]),
            // 首连判定「从不发 timing 心跳」的设备:长期标「不兼容」,提示时间同步不可靠。
            ...(d.timingCapability === "none" ? [{ textKey: "groups.airplayNoTiming", type: "warning" as const }] : []),
            ...(d.supportsRsa ? [{ textKey: "groups.rsaEnc", type: "info" as const }] : [{ textKey: "groups.noEnc", type: "info" as const }]),
            ...(d.disabled ? [{ textKey: "common.disabled", type: "danger" as const }] : []),
            ...(d.alias ? [{ textKey: "groups.renamed", type: "warning" as const }] : []),
          ],
          actions,
        };
      });
  },
  async playerPageScan() {
    if (!isMaBackend()) return 0;
    const { getMaDeviceSync } = await import("../../../services/ma/runtime.js");
    await getMaDeviceSync()?.syncNow();
    return listAirPlayDevices().length;
  },
};
