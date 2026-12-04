<template>
  <div class="player-switcher" :class="{ 'player-switcher--drawer': variant === 'drawer' }">
    <div class="psw-title">{{ t('layout.transferPlayback') }}</div>
    <div class="psw-list">
      <div
        v-for="p in playerStore.peersForSwitcher"
        :key="p.peerId"
        class="psw-item"
        :class="{ active: p.peerId === playerStore.currentPeerId, unavailable: !p.available, managing: groupManageId === p.peerId }"
        @click="pick(p)"
      >
        <MfIcon :name="metaOf(p).icon" class="psw-icon" />
        <div class="psw-info">
          <div class="psw-name">
            {{ playerStore.peerDisplayName(p) }}
            <span class="peer-kind-tag" :class="{ 'peer-self-tag': playerStore.isSelfPeer(p) }">{{ kindLabel(p) }}</span>
            <el-tooltip v-if="incompatible(p)" :content="t('groups.airplayNoTimingHint')" placement="top">
              <span class="peer-warn-tag">{{ t('groups.airplayNoTiming') }}</span>
            </el-tooltip>
            <span v-if="!p.available" class="psw-offline">{{ t('layout.offline') }}</span>
          </div>
          <div class="psw-meta">
            <span v-if="isGroupPeer(p) && groupManageId === p.peerId">{{ t('layout.groupManaging', { name: playerStore.peerDisplayName(p) }) }}</span>
            <span v-else-if="isGroupPeer(p) && (p.memberCount ?? 0) === 0">{{ t('layout.groupEmpty') }}</span>
            <span v-else-if="isGroupPeer(p)">{{ t('layout.groupMembersOnline', { online: p.onlineCount ?? 0, total: p.memberCount ?? 0 }) }}</span>
            <span v-else-if="p.queue && (p.queue.total ?? (p.queue.items?.length ?? 0)) > 0">
              {{ p.queue.total ?? p.queue.items?.length }} {{ t('layout.tracksUnit') }}
              <span v-if="p.queue.isActive">
                · {{ t('layout.playing') }}
                <span v-if="playingTitle(p)" class="psw-playing">· {{ playingTitle(p) }}</span>
              </span>
            </span>
            <span v-else>{{ t('layout.idle') }}</span>
          </div>
        </div>
        <span
          v-if="groupManageId && checkable(p)"
          class="psw-gcheck"
          :class="{ on: inSelectedGroup(p) }"
          :title="inSelectedGroup(p) ? t('layout.groupLeave') : t('layout.groupJoin')"
          @click.stop="toggleGroupMember(p)"
        >✓</span>
        <MfIcon name="Check" v-if="p.peerId === playerStore.currentPeerId && !(groupManageId && checkable(p))" class="psw-check" />
      </div>
      <div v-if="playerStore.peers.length === 0" class="psw-empty">{{ t('layout.noPeerAvailable') }}</div>
    </div>
    <div class="psw-scan">
      <el-button size="small" :loading="scanning" @click="runScan">
        <MfIcon name="RefreshCw" />{{ t('layout.rescanPlayer') }}
      </el-button>
      <div v-if="scanResults.length" class="psw-results">
        <div class="psw-results-title">{{ t('layout.scanResultTitle') }}</div>
        <div v-for="r in scanResults" :key="r.moduleId" class="psw-result" :class="{ failed: !r.ok }">
          <MfIcon :name="r.icon" class="psw-result-icon" />
          <span class="psw-result-name">{{ t(r.labelKey) }}</span>
          <span class="psw-result-count">
            {{ r.ok ? t('layout.scanResultCount', { count: r.count ?? 0 }) : t('layout.scanFailed') }}
          </span>
        </div>
      </div>
    </div>
    <div class="psw-tip">{{ t('layout.transferPlaybackTip') }}</div>
  </div>
</template>

<script setup lang="ts">
// 播放器切换器(§20.2 B2):桌面弹层与移动端播放控制抽屉共用同一组件、同一数据源。
// 行图标/类别标签/可组队判定全部读服务端下发的 PlayerTargetMeta,不写协议字面量。
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage } from "element-plus";
import MfIcon from "@/components/MfIcon.vue";
import api, { formatApiError } from "@/api";
import { usePlayerStore } from "@/stores/player";
import { peerTargetMeta } from "@/utils/playerTargetMeta";
import { peerKindLabel } from "@/utils/peerLabel";

withDefaults(defineProps<{ variant?: "popover" | "drawer" }>(), { variant: "popover" });
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const playerStore = usePlayerStore();

const scanning = ref(false);
const scanResults = ref<{ moduleId: string; labelKey: string; icon: string; ok: boolean; count?: number }[]>([]);

/* ===== 群组管理模式 =====
   点群组行 = 进入/退出该组的管理模式(不切走);管理模式下可组队的播放器行尾出现勾选框,
   勾选 = 加入群组,取消 = 退出群组。是否可勾选由 meta.canGroup 决定,不再写死协议前缀。 */
const groupManageId = ref("");
const groupMembers = ref<Set<string>>(new Set());
const groupBusy = ref(false);

function metaOf(p: any) {
  return peerTargetMeta(p);
}
function kindLabel(p: any): string {
  return peerKindLabel(p, t, playerStore.localPeerId);
}
function incompatible(p: any): boolean {
  return metaOf(p).warnings.includes("groups.airplayNoTiming");
}
function playingTitle(p: any): string {
  if (!p.queue || !p.queue.isActive) return "";
  const items = p.queue.items || [];
  const idx = p.queue.currentIndex;
  return idx >= 0 && items[idx]?.title ? items[idx].title : "";
}
function isGroupPeer(p: any): boolean {
  return typeof p?.peerId === "string" && p.peerId.startsWith("group:");
}
function checkable(p: any): boolean {
  if (!groupManageId.value || isGroupPeer(p)) return false;
  return metaOf(p).canGroup;
}
function inSelectedGroup(p: any): boolean {
  return groupMembers.value.has(String(p?.peerId || ""));
}

async function pick(p: any) {
  if (isGroupPeer(p)) {
    await toggleGroupManage(p);
    return;
  }
  emit("close");
  await playerStore.switchPeer(p.peerId);
  playerStore.refreshPeers();
}

async function toggleGroupManage(p: any) {
  if (!isGroupPeer(p)) return;
  const gid = p.peerId;
  if (groupManageId.value === gid) {
    groupManageId.value = "";
    groupMembers.value = new Set();
    return;
  }
  await playerStore.switchPeer(gid);
  if (groupBusy.value) return;
  groupBusy.value = true;
  try {
    const res = await api.get("/rest/api/v1/groups");
    const hit = (res.data?.groups || []).find((g: any) => g.id === gid.slice(6) || `group:${g.id}` === gid);
    // 裸 id(历史数据)≡ DLNA,统一补 dlna: 前缀再与 peerId 匹配。
    const ids = (hit?.memberIds || []).map((m: string) => (m.includes(":") ? m : `dlna:${m}`));
    groupManageId.value = gid;
    groupMembers.value = new Set(ids);
  } catch (e: any) {
    ElMessage.error(formatApiError(e));
  } finally {
    groupBusy.value = false;
  }
}

async function toggleGroupMember(p: any) {
  const gid = groupManageId.value;
  if (!gid || groupBusy.value) return;
  const peerId = String(p.peerId);
  const joining = !groupMembers.value.has(peerId);
  groupBusy.value = true;
  try {
    await api.post(`/rest/api/v1/groups/${gid.slice(6)}/members`, joining ? { add: [peerId] } : { remove: [peerId] });
    const next = new Set(groupMembers.value);
    if (joining) next.add(peerId); else next.delete(peerId);
    groupMembers.value = next;
    ElMessage.success(joining ? t("layout.groupJoined", { name: playerStore.peerDisplayName(p) }) : t("layout.groupLeft", { name: playerStore.peerDisplayName(p) }));
    playerStore.refreshPeers();
  } catch (e: any) {
    ElMessage.error(formatApiError(e));
  } finally {
    groupBusy.value = false;
  }
}

/** 一次触发所有声明可扫描的来源,逐模块展示结果。 */
async function runScan() {
  if (scanning.value) return;
  scanning.value = true;
  try {
    const res = await api.post("/rest/api/v1/player-page/scan");
    scanResults.value = res.data?.results || [];
    await playerStore.refreshPeers();
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("layout.scanFailed"));
  } finally {
    scanning.value = false;
  }
}
</script>

<!-- Non-scoped: 桌面弹层由 el-popover teleport 到 body,scoped 样式够不到。 -->
<style lang="scss">
.player-switcher { width: 100%; }
.psw-title { font-size: 13px; font-weight: 600; color: var(--fnos-text-primary); padding: 12px 14px 8px; }
.psw-list { max-height: 320px; overflow-y: auto; padding: 0 6px; }
.psw-item {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border-radius: 8px;
  cursor: pointer; transition: background 0.15s;
  color: var(--fnos-text-primary-dim);
  &:hover { background: rgba(255, 255, 255, 0.06); }
  &.managing { background: rgba(255, 255, 255, 0.08); }
  &.active {
    background: linear-gradient(90deg, rgba(246, 44, 85, 0.18) 0%, rgba(246, 44, 85, 0.04) 100%);
    .psw-name { color: var(--fnos-red); }
    .psw-icon { color: var(--fnos-red); }
  }
  &.unavailable { opacity: 0.55; }
  .psw-icon { font-size: 18px; color: var(--fnos-text-tertiary); flex-shrink: 0; }
  .psw-info { flex: 1; min-width: 0;
    .psw-name {
      font-size: 14px; font-weight: 500;
      display: flex; align-items: center; gap: 6px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .psw-offline {
      font-size: 11px; color: #fff;
      background: var(--fnos-text-muted); border-radius: 8px;
      padding: 0 6px;
    }
    .peer-warn-tag {
      font-size: 10px; color: #fff; flex-shrink: 0;
      background: var(--fnos-yellow, #e6a23c); border-radius: 8px;
      padding: 0 6px;
    }
    .peer-kind-tag {
      font-size: 10px; color: var(--fnos-text-tertiary);
      border: 1px solid var(--fnos-text-tertiary);
      border-radius: 4px; padding: 0 4px; flex-shrink: 0;
      transform: scale(0.9);
    }
    .psw-meta {
      font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 2px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      .psw-playing { color: var(--fnos-green); font-weight: 500; }
    }
  }
  .psw-check { color: var(--fnos-red); font-size: 16px; flex-shrink: 0; }
  .psw-gcheck {
    flex-shrink: 0; width: 20px; height: 20px; border-radius: 50%;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 12px; cursor: pointer; user-select: none;
    border: 1.5px solid var(--fnos-border, #dcdfe6); color: transparent;
    transition: all .18s ease;
    &:hover { border-color: var(--fnos-red); }
    &.on { background: var(--fnos-red); border-color: var(--fnos-red); color: #fff; }
  }
}
.psw-empty { text-align: center; color: var(--fnos-text-muted); font-size: 13px; padding: 20px 0; }
.psw-scan {
  display: flex; flex-direction: column; gap: 8px;
  padding: 8px 12px; border-top: 1px solid rgba(255, 255, 255, 0.06);
  .el-button { width: 100%; }
}
.psw-results { border-radius: 6px; background: rgba(255, 255, 255, 0.04); padding: 6px 8px; }
.psw-results-title { font-size: 12px; color: var(--fnos-text-secondary); margin-bottom: 4px; }
.psw-result {
  display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--fnos-text-tertiary);
  .psw-result-icon { font-size: 14px; }
  .psw-result-name { flex: 1; }
  &.failed .psw-result-count { color: var(--fnos-red); }
}
.psw-tip { font-size: 11px; color: var(--fnos-text-muted); padding: 8px 14px 12px; line-height: 1.5; }

/* 移动端播放控制抽屉:更紧凑,且与侧边栏同色。 */
.player-switcher--drawer {
  .psw-title { padding: 0 0 8px; }
  .psw-list { max-height: 220px; padding: 0; }
  .psw-item {
    padding: 8px;
    .psw-info .psw-name { color: var(--fnos-text-primary); }
    .psw-info .psw-meta .psw-playing { color: var(--fnos-yellow); }
    &.managing { background: var(--fnos-hover, rgba(0, 0, 0, .04)); }
  }
  .psw-empty { padding: 16px 0; }
  .psw-scan { padding: 8px 0 0; border-top: none; }
}
</style>
