// 播放器页「群组」模块(显式内置 playerPage 插件,见 §20.6.2 / §20.6.3)。
//
// 数据 = 群组服务(listWithMembersForOwner / listWithMembers)。成员候选 = 可入组的
// AirPlay(已配对/AP1)与在线 Sendspin 客户端 —— 选择逻辑留在本插件,壳零协议字面量。
import type {
  PluginManifest,
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPagePlugin,
  PlayerPageRow,
} from "../../../plugins/types.js";

// 同 client.ts:运行期依赖动态 import,避免 builtins → 插件 → access → online → builtins
// 的循环初始化在注册阶段读到未完成的 manifest。

export const GROUP_PAGE_PLUGIN_ID = "group-page";

export const groupPageManifest: PluginManifest = {
  id: GROUP_PAGE_PLUGIN_ID,
  name: "群组",
  version: "1.0.0",
  type: "playerPage",
  description: "播放器页「群组」模块:创建/编辑播放器群组、成员延迟补偿与音频输出。",
  capabilities: ["playerPage"],
  configSchema: [],
  defaultEnabled: true,
  playerPageOnly: true,
};

interface MemberCandidate {
  label: string;
  value: string;
  offline?: boolean;
  /** 该设备还属于哪些组(仅提示,不阻止多组加入)。 */
  groups?: string[];
}

async function memberCandidates(key: string, ctx: PlayerPageContext): Promise<MemberCandidate[]> {
  const [{ listAirPlayDevices }, { getSendspinFront }, deviceState, { getGroupManager }] = await Promise.all([
    import("../../airplay/control.js"),
    import("../../sendspin/index.js"),
    import("../../sendspin/deviceState.js"),
    import("../../group/index.js"),
  ]);
  // key = group-members 或 group-members:<当前编辑组 id>:编辑时不算「已在当前组」。
  const selfId = key.startsWith("group-members:") ? key.slice("group-members:".length) : "";
  const gm = getGroupManager();
  const groups = ctx.isAdmin ? gm.listWithMembers() : gm.listWithMembersForOwner(ctx.userId);
  const groupsOf = (deviceId: string): string[] => groups
    .filter((g: any) => g.id !== selfId && (g.memberIds ?? []).includes(deviceId))
    .map((g: any) => g.name || g.id);

  const out: MemberCandidate[] = [];
  for (const d of listAirPlayDevices()) {
    if (d.disabled || !d.selectable) continue;
    const value = `airplay:${d.id}`;
    out.push({
      label: d.displayName || d.name,
      value,
      offline: !d.available,
      groups: groupsOf(value),
    });
  }
  const onlineIds = new Set<string>();
  // MA 渲染器模式（P4-c ④类切换，2026-12-09）：本进程无 Sendspin front，在线名单
  // 改读 MA 设备同步快照（kind=sendspin）。`spb_` 前缀是 MA 给 AirPlay 设备挂的
  // 桥协议 id（index.ts sendspin sink 同款过滤），不是独立设备，不进候选。
  const { isMaBackend } = await import("../../ma/config.js");
  if (isMaBackend()) {
    const { getMaDeviceSync } = await import("../../ma/runtime.js");
    for (const d of getMaDeviceSync()?.currentDevices ?? []) {
      if (d.kind !== "sendspin" || d.deviceId.startsWith("spb_")) continue;
      onlineIds.add(d.deviceId);
      const value = `sendspin:${d.deviceId}`;
      out.push({
        label: d.name || d.deviceId,
        value,
        offline: d.available === false,
        groups: groupsOf(value),
      });
    }
  } else {
    const srv: any = getSendspinFront();
    if (srv) {
      for (const conn of srv.clients.values()) {
        if (!conn.clientId) continue;
        onlineIds.add(conn.clientId);
        const value = `sendspin:${conn.clientId}`;
        out.push({
          label: conn.name || conn.clientId,
          value,
          offline: false,
          groups: groupsOf(value),
        });
      }
    }
  }
  // 已知但离线的 Sendspin(后端允许离线成员):旧页候选里可见并标「离线」。
  const known = new Set<string>([...deviceState.listKnownDeviceIds(), ...deviceState.listDisabledDeviceIds()]);
  for (const clientId of known) {
    if (onlineIds.has(clientId)) continue;
    const value = `sendspin:${clientId}`;
    out.push({
      label: clientId,
      value,
      offline: true,
      groups: groupsOf(value),
    });
  }
  return out;
}

export const groupPagePlugin: PlayerPagePlugin = {
  manifest: groupPageManifest,

  modules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "group",
      titleKey: "groups.groupsTitle",
      noteKey: "groups.groupsNote",
      emptyKey: "groups.noGroups",
      icon: "Box",
      order: 50,
      supportsScan: false,
      layout: "card",
      moduleActions: ctx.perms.use ? [{
        key: "create",
        labelKey: "groups.create",
        icon: "Plus",
        variant: "primary",
        dialog: {
          titleKey: "groups.create",
          fields: [
            { key: "name", labelKey: "groups.nameLabel", type: "text", required: true, maxlength: 50, placeholderKey: "groups.namePlaceholder" },
            { key: "memberIds", labelKey: "groups.memberDevicesLabel", type: "select", multiple: true, optionsKey: "group-members", defaultValue: [] },
          ],
        },
        request: { method: "POST", url: "/v1/groups", body: { name: "{{name}}", memberIds: "{{memberIds}}" } },
        successKey: "groups.groupCreated",
      }] : [],
    }];
  },

  async options(key: string, ctx: PlayerPageContext) {
    if (key === "group-members" || key.startsWith("group-members:")) return memberCandidates(key, ctx);
    return undefined;
  },

  async rows(_moduleId: string, ctx: PlayerPageContext): Promise<PlayerPageRow[]> {
    const [{ getGroupManager }, { getMemberDelays, GROUP_DELAY_MAX_MS, GROUP_DELAY_MIN_MS, GROUP_DELAY_STEP_MS }, { isGroupDelayTestActive }, { listAirPlayDevices }] =
      await Promise.all([
        import("../../group/index.js"),
        import("../../group/delayCalib.js"),
        import("../../group/delayTest.js"),
        import("../../airplay/control.js"),
      ]);
    const gm = getGroupManager();
    const groups = ctx.isAdmin ? gm.listWithMembers() : gm.listWithMembersForOwner(ctx.userId);
    // 已判定「不发 timing」的 AirPlay 设备(键 = 带前缀的成员 id):成员行标「不兼容」。
    const noTimingAirplay = new Set(
      listAirPlayDevices()
        .filter((d: any) => d.timingCapability === "none")
        .map((d: any) => `airplay:${d.id}`),
    );
    return groups.map((g) => {
      const delays = getMemberDelays(g.id);
      const online = g.members.filter((m: any) => m.available).length;
      // 「测试延迟」是开/关两态:运行中必须能停,且回显真实运行态(刷新页面也不丢)。
      const delayTestRunning = isGroupDelayTestActive(g.id);
      const actions: PlayerPageRow["actions"] = [];
      if (ctx.perms.use) {
        if (g.memberIds.length > 0) {
          actions.push({
            key: "output",
            labelKey: "groups.outputConfig",
            icon: "SlidersHorizontal",
            component: "audio-output",
            componentProps: { peerIds: g.memberIds, title: g.name },
          });
          // [C-14/O-03] 组级缓冲深度 = 一键批量写组内全部 AP2 capable 成员。
          // MA 的 buffer_depth 本身是 per-player;这里对齐旧页 OutputConfig 的
          // 「组 = 整组一键设置」语义,不引入新的组级持久化。
          const airplayIds = g.memberIds
            .filter((m: string) => m.startsWith("airplay:"))
            .map((m: string) => m.slice("airplay:".length));
          const ap2Members = airplayIds.length > 0
            ? listAirPlayDevices().filter((d: any) => airplayIds.includes(d.id) && d.ap2Capable)
            : [];
          if (ap2Members.length > 0) {
            const latencies = new Set(ap2Members.map((d: any) => d.ap2LatencyMs ?? 0));
            actions.push({
              key: "airplay-latency",
              labelKey: "groups.airplayBuffer",
              icon: "SlidersHorizontal",
              component: "airplay-latency",
              componentProps: {
                deviceIds: ap2Members.map((d: any) => d.id),
                name: g.name,
                // 成员值一致才回显;混合时显示「自动」,保存后统一。
                latencyMs: latencies.size === 1 ? Array.from(latencies)[0] : 0,
              },
            });
          }
        }
        actions.push({
          key: "delay-test",
          labelKey: delayTestRunning ? "groups.delayTestStop" : "groups.delayTestStart",
          icon: "AudioLines",
          ...(delayTestRunning ? {} : { confirmKey: "groups.delayTestStart" }),
          disabled: online === 0 && !delayTestRunning,
          request: {
            method: "POST",
            url: `/v1/groups/${encodeURIComponent(g.id)}/delay-test${delayTestRunning ? "/stop" : ""}`,
          },
          successKey: delayTestRunning ? "groups.delayTestStopped" : "groups.delayTestStarted",
        });
        actions.push({
          key: "switch",
          labelKey: "groups.switchTo",
          icon: "Play",
          clientAction: "switch-peer",
          componentProps: { peerId: `group:${g.id}` },
          disabled: online === 0,
        });
        actions.push({
          key: "edit",
          labelKey: "groups.editMembers",
          icon: "Pencil",
          dialog: {
            titleKey: "groups.editGroup",
            fields: [
              { key: "name", labelKey: "groups.nameLabel", type: "text", defaultValue: g.name, required: true, maxlength: 50, placeholderKey: "groups.namePlaceholder" },
              { key: "memberIds", labelKey: "groups.memberDevicesLabel", type: "select", multiple: true, optionsKey: `group-members:${g.id}`, defaultValue: [...g.memberIds] },
            ],
          },
          request: { method: "PUT", url: `/v1/groups/${encodeURIComponent(g.id)}`, body: { name: "{{name}}", memberIds: "{{memberIds}}" } },
          successKey: "groups.updated",
        });
        actions.push({
          key: "copy-id",
          labelKey: "groups.groupId",
          icon: "CopyDocument",
          clientAction: "copy-text",
          componentProps: { text: `group:${g.id}` },
        });
        actions.push({
          key: "delete",
          labelKey: "groups.delete",
          icon: "Trash2",
          variant: "danger",
          confirmKey: "groups.deleteGroupConfirm",
          request: { method: "DELETE", url: `/v1/groups/${encodeURIComponent(g.id)}` },
          successKey: "groups.groupDeleted",
        });
      }
      return {
        key: g.id,
        // 群组行也带 peerId:壳据此渲染「隐藏」开关(与旧页 group:<id> 同键)。
        peerId: `group:${g.id}`,
        title: g.name,
        subtitleKey: "groups.deviceCount",
        subtitleParams: { count: g.memberIds.length },
        icon: "Box",
        available: true,
        tags: [
          { text: `group:${g.id}`, type: "info" as const },
          { textKey: "groups.onlineCount", textParams: { count: online }, type: online > 0 ? "success" as const : "info" as const },
        ],
        actions,
        children: g.members.map((m) => ({
          key: `${g.id}:${m.deviceId}`,
          title: m.name,
          subtitle: `${delays[m.deviceId] ?? 0} ms`,
          icon: "Speaker",
          available: !!m.available,
          tags: [
            ...(m.available ? [] : [{ textKey: "groups.offline", type: "warning" as const }]),
            ...(noTimingAirplay.has(m.deviceId) ? [{ textKey: "groups.airplayNoTiming", type: "warning" as const }] : []),
          ],
          actions: ctx.perms.use ? [{
            key: "delay",
            labelKey: "groups.delayMemberTitle",
            icon: "Clock",
            dialog: {
              titleKey: "groups.delayMemberTitle",
              fields: [{
                key: "ms", labelKey: "groups.delayMemberLabel", type: "number",
                min: GROUP_DELAY_MIN_MS, max: GROUP_DELAY_MAX_MS, step: GROUP_DELAY_STEP_MS,
                defaultValue: delays[m.deviceId] ?? 0, helpKey: "groups.delayMemberHint",
                resetKey: "groups.delayReset",
              }],
            },
            request: {
              method: "PUT",
              url: `/v1/groups/${encodeURIComponent(g.id)}/delays`,
              body: { memberId: m.deviceId, ms: "{{ms}}" },
            },
            successKey: "groups.delaySaved",
          }] : [],
        })),
      };
    });
  },
};
