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

async function memberCandidates(): Promise<{ label: string; value: string }[]> {
  const [{ listAirPlayDevices }, { getSendspinFront }] = await Promise.all([
    import("../../airplay/control.js"),
    import("../../sendspin/index.js"),
  ]);
  const out: { label: string; value: string }[] = [];
  for (const d of listAirPlayDevices()) {
    if (d.disabled || !d.selectable) continue;
    out.push({ label: d.displayName || d.name, value: `airplay:${d.id}` });
  }
  const srv: any = getSendspinFront();
  if (srv) {
    for (const conn of srv.clients.values()) {
      if (!conn.clientId) continue;
      out.push({ label: conn.name || conn.clientId, value: `sendspin:${conn.clientId}` });
    }
  }
  return out;
}

export const groupPagePlugin: PlayerPagePlugin = {
  manifest: groupPageManifest,

  modules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "group",
      titleKey: "groups.groupsTitle",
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

  async options(key: string) {
    if (key === "group-members" || key.startsWith("group-members:")) return memberCandidates();
    return undefined;
  },

  async rows(_moduleId: string, ctx: PlayerPageContext): Promise<PlayerPageRow[]> {
    const [{ getGroupManager }, { getMemberDelays, GROUP_DELAY_MAX_MS, GROUP_DELAY_MIN_MS, GROUP_DELAY_STEP_MS }] =
      await Promise.all([import("../../group/index.js"), import("../../group/delayCalib.js")]);
    const gm = getGroupManager();
    const groups = ctx.isAdmin ? gm.listWithMembers() : gm.listWithMembersForOwner(ctx.userId);
    return groups.map((g) => {
      const delays = getMemberDelays(g.id);
      const actions: PlayerPageRow["actions"] = [];
      if (ctx.perms.use) {
        actions.push({
          key: "switch",
          labelKey: "groups.switchTo",
          icon: "Play",
          clientAction: "switch-peer",
          componentProps: { peerId: `group:${g.id}` },
        });
        if (g.memberIds.length > 0) {
          actions.push({
            key: "output",
            labelKey: "groups.outputConfig",
            icon: "SlidersHorizontal",
            component: "audio-output",
            componentProps: { peerIds: g.memberIds, title: g.name },
          });
        }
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
          key: "delay-test",
          labelKey: "groups.delayTestStart",
          icon: "AudioLines",
          confirmKey: "groups.delayTestStart",
          request: { method: "POST", url: `/v1/groups/${encodeURIComponent(g.id)}/delay-test` },
          successKey: "groups.delayTestStarted",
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
        title: g.name,
        subtitleKey: "groups.deviceCount",
        subtitleParams: { count: g.memberIds.length },
        icon: "Box",
        available: true,
        tags: [],
        actions,
        children: g.members.map((m) => ({
          key: `${g.id}:${m.deviceId}`,
          title: m.name,
          subtitle: `${delays[m.deviceId] ?? 0} ms`,
          icon: "Speaker",
          available: !!m.available,
          tags: m.available ? [] : [{ textKey: "groups.offline", type: "warning" as const }],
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
