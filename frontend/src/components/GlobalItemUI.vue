<template>
  <div>
    <!-- ===== Desktop right-click context menu ===== -->
    <teleport to="body">
      <div v-if="menu.open && menu.mode === 'desktop'" class="ctx-backdrop" @click="closeMenu" @contextmenu.prevent="closeMenu"></div>
      <div
        v-if="menu.open && menu.mode === 'desktop'"
        class="ctx-menu fnos-glass"
        :style="menuPos"
        @click.stop
        @contextmenu.prevent.stop
      >
        <div v-if="menu.title" class="ctx-head">
          <div class="ctx-head-title">{{ menu.title }}</div>
          <div v-if="menu.subtitle" class="ctx-head-sub">{{ menu.subtitle }}</div>
        </div>
        <template v-for="(a, i) in menu.actions" :key="i">
          <div v-if="a.divider" class="ctx-divider"></div>
          <button
            v-else
            class="ctx-item"
            :class="{ danger: a.danger, disabled: a.disabled }"
            :disabled="a.disabled || a.loading"
            @click="runAction(a)"
          >
            <span class="ctx-icon"><component :is="a.icon" v-if="a.icon" /></span>
            <span class="ctx-label">{{ a.label }}</span>
            <span v-if="a.loading" class="ctx-spin"><MfIcon name="Loader2" class="is-loading"  spin /></span>
          </button>
        </template>
      </div>

      <!-- ===== Mobile long-press action sheet ===== -->
      <transition name="sheet">
        <div v-if="menu.open && menu.mode === 'mobile'" class="sheet-backdrop" @click="lazyClose"></div>
      </transition>
      <transition name="sheet">
        <div v-if="menu.open && menu.mode === 'mobile'" class="action-sheet fnos-glass">
          <div class="sheet-grip"></div>
          <div class="sheet-head" v-if="menu.title">
            <div class="sheet-title">{{ menu.title }}</div>
            <div class="sheet-sub" v-if="menu.subtitle">{{ menu.subtitle }}</div>
          </div>
          <button
            v-for="(a, i) in sheetActions"
            :key="i"
            class="sheet-item"
            :class="{ danger: a.danger, disabled: a.disabled }"
            :disabled="a.disabled || a.loading"
            @click="runAction(a)"
          >
            <span class="sheet-icon"><component :is="a.icon" v-if="a.icon" /></span>
            <span class="sheet-label">{{ a.label }}</span>
          </button>
          <button class="sheet-cancel" @click="closeMenu">{{ t('common.cancel') }}</button>
        </div>
      </transition>
    </teleport>

    <!-- ===== Add to playlist dialog ===== -->
    <el-dialog v-model="addDlg.open" :title="t('layout.addToPlaylist')" width="420px" align-center @close="closeAddDlg" :append-to-body="true">
      <div class="pl-dialog-song" v-if="addDlg.songs && addDlg.songs.length > 1">
        {{ t('globalItem.addSongsCountPrompt', { count: addDlg.songs.length }) }}
      </div>
      <div class="pl-dialog-song" v-else-if="addDlg.song">
        {{ t('layout.addToPlaylistPrompt', { title: addDlg.song.title, artist: addDlg.song.artist }) }}
      </div>
      <div class="pl-search">
        <el-input v-model="addPl.keyword" :placeholder="t('playlistPicker.searchPlaceholder')" prefix-icon="Search" clearable />
        <div class="pl-count">{{ t('playlistPicker.countInfo', { loaded: addPl.items.length, total: addPl.total }) }}</div>
      </div>
      <div class="pl-list" v-loading="addPl.loading" @scroll="onPlScroll">
        <div
          v-for="pl in addPl.items"
          :key="pl.id"
          class="pl-item"
          :class="{ active: addDlg.addingId === pl.id }"
          @click="addToPlaylist(pl)"
        >
          <MfIcon name="List" class="pl-icon"  />
          <div class="pl-info">
            <div class="pl-name">{{ pl.name }}</div>
            <div class="pl-meta">{{ t('layout.trackCount', { count: pl.songCount }) }}</div>
          </div>
          <MfIcon name="Loader2" v-if="addDlg.addingId === pl.id" class="is-loading pl-spin"  spin />
        </div>
        <div v-if="addPl.items.length === 0 && !addPl.loading" class="pl-empty">
          {{ addPl.keyword.trim() ? t('playlistPicker.noMatch') : t('layout.noPlaylistCreate') }}
        </div>
      </div>
      <div class="pl-create">
        <el-input v-model="addDlg.newName" :placeholder="t('layout.newPlaylistPlaceholder')" clearable @keyup.enter="createAndAdd" />
        <el-button type="primary" @click="createAndAdd" :disabled="!addDlg.newName">{{ t('layout.createAndAdd') }}</el-button>
      </div>
    </el-dialog>

    <!-- ===== Song info dialog ===== -->
    <el-dialog v-model="infoDlg.open" :title="t('globalItem.infoTitle')" width="420px" align-center :append-to-body="true">
      <div class="info-grid" v-if="infoDlg.song">
        <div class="info-row"><span class="info-k">{{ t('songTable.title') }}</span><span class="info-v">{{ infoDlg.song.title }}</span></div>
        <div class="info-row"><span class="info-k">{{ t('songTable.artist') }}</span><span class="info-v">{{ infoDlg.song.artist || '—' }}</span></div>
        <div class="info-row"><span class="info-k">{{ t('songTable.album') }}</span><span class="info-v">{{ infoDlg.song.album || '—' }}</span></div>
        <div class="info-row"><span class="info-k">{{ t('songTable.duration') }}</span><span class="info-v">{{ fmt(infoDlg.song.duration) }}</span></div>
        <div class="info-row" v-if="bitrateText"><span class="info-k">{{ t('globalItem.bitrateFormat') }}</span><span class="info-v">{{ bitrateText }}</span></div>
        <!-- 文件标签落库后的补充信息:空值整行不显示(web 歌曲多数没有这些标签) -->
        <div class="info-row" v-if="infoDlg.song.year"><span class="info-k">{{ t('globalItem.year') }}</span><span class="info-v">{{ infoDlg.song.year }}</span></div>
        <div class="info-row" v-if="infoDlg.song.albumArtist"><span class="info-k">{{ t('globalItem.albumArtist') }}</span><span class="info-v">{{ infoDlg.song.albumArtist }}</span></div>
        <div class="info-row" v-if="infoDlg.song.composer"><span class="info-k">{{ t('globalItem.composer') }}</span><span class="info-v">{{ infoDlg.song.composer }}</span></div>
        <div class="info-row" v-if="infoDlg.song.genre"><span class="info-k">{{ t('globalItem.genre') }}</span><span class="info-v">{{ infoDlg.song.genre }}</span></div>
        <div class="info-row" v-if="infoDlg.song.track"><span class="info-k">{{ t('globalItem.track') }}</span><span class="info-v">{{ infoDlg.song.track }}</span></div>
        <div class="info-row" v-if="infoDlg.song.discNumber > 0"><span class="info-k">{{ t('globalItem.disc') }}</span><span class="info-v">{{ infoDlg.song.discNumber }}</span></div>
        <div class="info-row" v-if="infoDlg.song.comment"><span class="info-k">{{ t('globalItem.comment') }}</span><span class="info-v">{{ infoDlg.song.comment }}</span></div>
        <div class="info-row" v-if="sizeText"><span class="info-k">{{ t('globalItem.fileSize') }}</span><span class="info-v">{{ sizeText }}</span></div>
        <div class="info-row"><span class="info-k">{{ t('globalItem.lyrics') }}</span><span class="info-v">{{ lyricsText }}</span></div>
        <!-- 保存路径 / 来源:本地/WebDAV/SMB 显示音乐源内真实路径(l:/w:/s: 内部前缀在 UI 层剥掉);
             平台(web)歌曲显示「平台中文名（插件名）」。标签随类型动态变化。 -->
        <div class="info-row"><span class="info-k">{{ savedPathLabel }}</span><span class="info-v info-path">{{ savedPathText }}</span></div>
        <!-- 原始标签(文件头全量解析入库):键值可能很多,默认折叠;列表接口不返回它 -->
        <details class="info-tags" v-if="tagEntries.length">
          <summary>{{ t('globalItem.rawTags', { n: tagEntries.length }) }}</summary>
          <div class="info-tag-row" v-for="kv in tagEntries" :key="kv.k">
            <span class="info-tag-k">{{ kv.k }}</span><span class="info-tag-v">{{ kv.v }}</span>
          </div>
        </details>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import api from "@/api";
import { useItemActions, MenuAction } from "@/composables/useItemActions";
import { ensurePluginMeta, platformLabelOf, pluginNameOf, PLATFORM_META } from "@/utils/platformMeta";

const { t } = useI18n();

const { menu, addDlg, infoDlg, addPl, closeMenu, addToPlaylist, createAndAdd, closeAddDlg } = useItemActions();

/** 歌单列表滚动到底部时自动加载下一页。 */
function onPlScroll(e: Event) {
  const el = e.target as HTMLElement;
  if (el.scrollHeight - el.scrollTop - el.clientHeight <= 24) addPl.loadMore();
}

/** 是否为「未入库的远程搜索结果行」(插件/聚合搜索,尚未导入音乐库)。
 *  这类行没有库内 id/path,不能去调 /v1/songs/:id,信息弹窗按平台来源展示。 */
function isRemoteRow(s: any): boolean {
  if (!s) return false;
  if (s.isRemote) return true;
  if (typeof s.id === "string" && s.id.startsWith("remote:")) return true;
  return typeof s.streamUrl === "string" && s.streamUrl.startsWith("/rest/stream-remote");
}

/** 远程行来源解析:id 形如 `remote:<plugin>:<platform>:<remoteId>`;
 *  缺失时回退 streamUrl 查询参数(source / provider)。 */
function remoteSource(s: any): { platform: string; plugin: string } {
  let platform = s?.sourcePlatform || s?._item?.source || "";
  let plugin = s?.sourcePluginId || "";
  const m = /^remote:([^:]*):([^:]*):/.exec(String(s?.id || ""));
  if (m) {
    if (!plugin) plugin = m[1] || "";
    if (!platform) platform = m[2] || "";
  }
  if ((!platform || !plugin) && typeof s?.streamUrl === "string") {
    const qs = new URLSearchParams(s.streamUrl.split("?")[1] || "");
    if (!platform) platform = qs.get("source") || "";
    if (!plugin) plugin = qs.get("provider") || "";
  }
  return { platform, plugin };
}

// 单曲详情(仅弹窗打开时按需拉取):tags 原始标签 + 歌词概况体积较大,
// 列表接口刻意不返回,这里单独取一次。失败不影响基础信息展示。
// 未入库的远程搜索行没有库内 id,直接跳过详情请求(避免必然 404)。
const detailSong = ref<any>(null);
watch(
  () => infoDlg.open,
  async (open) => {
    detailSong.value = null;
    if (!open) return;
    // 平台来源名/插件名来自 manifest,弹窗打开时确保已加载(失败静默,回退 id 原文)
    void ensurePluginMeta();
    const id = infoDlg.song?.id;
    if (!id || isRemoteRow(infoDlg.song)) return;
    try {
      // 后端歌曲接口统一挂在 /rest/api 下(此前漏前缀会拿到 SPA index.html,
      // 导致 path/tags 取不到 → 保存路径显示「—」)。
      const res = await api.get(`/rest/api/v1/songs/${id}`);
      detailSong.value = res.data;
    } catch {
      detailSong.value = null;
    }
  },
);

/** 码率/格式行:平台歌 bit_rate=0 但仍可展示格式(如 MP3),有码率时合并显示。 */
const bitrateText = computed(() => {
  const s = infoDlg.song;
  if (!s) return "";
  const rate = Number(s.bitRate) || 0;
  const fmt = String(s.suffix || "").trim().toUpperCase();
  if (rate > 0) return fmt ? `${rate}kbps · ${fmt}` : `${rate}kbps`;
  return fmt;
});

/** 文件大小行:size<=0(平台歌/未落库)整行不显示。 */
const sizeText = computed(() => {
  const bytes = Number(infoDlg.song?.size) || 0;
  if (bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
});

/** 原始标签 → 展示用键值对(数组折叠为逗号串,对象序列化)。 */
const tagEntries = computed<{ k: string; v: string }[]>(() => {
  const tags = detailSong.value?.tags;
  if (!tags || typeof tags !== "object") return [];
  return Object.entries(tags).map(([k, v]) => ({
    k,
    v: typeof v === "string" ? v : Array.isArray(v) ? v.join(", ") : JSON.stringify(v),
  }));
});

// 歌词状态:库内只标注「有没有」(has_lyrics,列表行即带),正文不落库。
// 只有在线歌词文件真正存在时才能进一步区分时间轴/纯文本。
const lyricsText = computed(() => {
  // 未入库的远程搜索结果:库内没有歌词标注,明确提示而不是误报「无」
  if (isRemoteRow(infoDlg.song)) return t("globalItem.lyricsRemote");
  const det = detailSong.value?.lyrics;
  const present = det ? det.present : !!infoDlg.song?.hasLyrics;
  if (!present) return t("globalItem.lyricsNone");
  if (det?.timed) return t("globalItem.lyricsTimed");
  if (det?.inLibrary) return t("globalItem.lyricsPlain");
  return t("globalItem.lyricsEmbedded");
});

/** 源内路径前缀:`l:<sourceId>:<绝对路径>` / `w:<sourceId>:<href>` / `s:<sourceId>:<共享内路径>`。
 *  UI 层剥掉内部前缀只展示音乐源里的真实路径;`path` 字段本身语义不改。 */
function stripSourcePrefix(p: string) {
  const m = /^(?:l|w|s):[^:]*(?::(.*))?$/.exec(p || "");
  return m ? (m[1] ?? "") : (p || "");
}

/** 取数优先详情(detailSong),回退列表行(详情拉取失败时仍能展示来源/路径)。 */
const srcRow = computed<any>(() => detailSong.value ?? infoDlg.song);

/** 行标签随类型动态变化:平台歌(库内 web / 未入库远程)→「来源」;本地/WebDAV →「保存路径」。 */
const savedPathLabel = computed(() =>
  (srcRow.value?.isWeb || srcRow.value?.rowType === "web" || isRemoteRow(srcRow.value))
    ? t("globalItem.source")
    : t("globalItem.savedPath"),
);

/** 行内容:平台歌 → 「平台中文名（插件名）」;本地/WebDAV → 剥掉 `w:<源id>:` 前缀的真实路径。 */
const savedPathText = computed(() => {
  const s = srcRow.value;
  if (!s) return "—";
  if (s.isWeb || s.rowType === "web" || isRemoteRow(s)) {
    const remote = isRemoteRow(s) ? remoteSource(s) : null;
    const rawPlatform = remote ? remote.platform : (s.sourcePlatform ? String(s.sourcePlatform) : "");
    const slug = rawPlatform.toLowerCase();
    // 静态映射(i18n key,需 t 转译)优先 → 动态 manifest.platformLabels → 平台 id 原文
    const p = slug
      ? (t(PLATFORM_META[slug]?.label || "") || platformLabelOf(slug) || rawPlatform)
      : "";
    const pluginId = remote ? remote.plugin : (s.sourcePluginId || "");
    const plug = pluginId ? (pluginNameOf(pluginId) || pluginId) : "";
    return plug ? (p ? `${p}（${plug}）` : plug) : (p || "—");
  }
  return stripSourcePrefix(s.path) || "—";
});

const MENU_W = 224;
const menuPos = computed(() => {
  const rows = menu.actions.filter((a) => !a.divider).length;
  const dividers = menu.actions.filter((a) => a.divider).length;
  const h = 12 + rows * 38 + dividers * 11 + (menu.title ? 44 : 0);
  const x = Math.min(menu.x, window.innerWidth - MENU_W - 10);
  const y = Math.min(menu.y, window.innerHeight - h - 10);
  return { left: `${Math.max(8, x)}px`, top: `${Math.max(8, y)}px`, width: `${MENU_W}px` };
});

/** Ignore the synthetic click that follows a long-press. */
function lazyClose() {
  if (Date.now() - menu.openedAt < 400) return;
  closeMenu();
}

// mobile sheet: drop dividers
const sheetActions = computed(() => menu.actions.filter((a) => !a.divider));

function runAction(a: MenuAction) {
  if (a.disabled || a.loading) return;
  closeMenu();
  a.onClick?.();
}

function fmt(sec: number) {
  if (!sec) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}
</script>

<style lang="scss" scoped>
.fnos-glass {
  background: var(--mf-popover-bg);
  border: 1px solid var(--mf-border-2);
  box-shadow: var(--mf-shadow-float);
  border-radius: 14px;
}

.ctx-backdrop { position: fixed; inset: 0; z-index: 4000; }
.ctx-menu {
  position: fixed; z-index: 4001; padding: 6px;
  animation: ctx-in 0.12s ease;
}
@keyframes ctx-in { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: scale(1); } }
.ctx-head {
  padding: 8px 12px 9px; margin-bottom: 4px;
  border-bottom: 1px solid var(--mf-border-2);
  .ctx-head-title { font-size: 13px; font-weight: 600; color: var(--fnos-text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ctx-head-sub { font-size: 11.5px; color: var(--fnos-text-tertiary); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
}
.ctx-divider { height: 1px; background: var(--mf-fill-3); margin: 5px 8px; }
.ctx-item {
  width: 100%; display: flex; align-items: center; gap: 10px;
  padding: 9px 12px; border: none; background: transparent;
  color: var(--fnos-text-primary); font-size: 13.5px; border-radius: 9px;
  cursor: pointer; text-align: left; transition: background 0.14s;
  &:hover:not(:disabled) { background: var(--fnos-red-soft); color: var(--mf-red-text); }
  &.danger { color: var(--mf-danger-text); &:hover { background: rgba(255, 80, 80, 0.16); } }
  &.disabled { opacity: 0.4; cursor: default; }
  .ctx-icon { width: 18px; display: flex; align-items: center; justify-content: center; color: var(--fnos-text-secondary); }
  .ctx-item:hover .ctx-icon { color: inherit; }
  .ctx-label { flex: 1; }
  .ctx-spin { color: var(--fnos-text-tertiary); }
}

.sheet-backdrop { position: fixed; inset: 0; background: var(--mf-overlay); z-index: 4000; }
.action-sheet {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 4001;
  border-radius: 20px 20px 0 0; padding: 10px 12px calc(14px + env(safe-area-inset-bottom));
  /* 滑入/滑出动画由外层 <transition name="sheet"> 统一驱动（enter/leave 双向），
     不再叠加 CSS animation —— 两套动画竞争 transform 会产生抖动/回闪。 */
}
.sheet-grip { width: 40px; height: 4px; border-radius: 2px; background: var(--mf-fill-5); margin: 4px auto 10px; }
.sheet-head {
  padding: 2px 14px 12px; text-align: center;
  border-bottom: 1px solid var(--mf-border-1); margin-bottom: 6px;
  .sheet-title { font-size: 15px; font-weight: 600; color: var(--fnos-text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sheet-sub { font-size: 12.5px; color: var(--fnos-text-tertiary); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
}
.sheet-item {
  width: 100%; display: flex; align-items: center; gap: 14px;
  padding: 14px 14px; border: none; background: transparent;
  color: var(--fnos-text-primary); font-size: 16px; border-radius: 12px; cursor: pointer;
  &:active { background: var(--mf-fill-3); }
  &.danger { color: var(--mf-danger-text); }
  .sheet-icon { width: 22px; display: flex; align-items: center; justify-content: center; color: var(--fnos-text-secondary); }
}
.sheet-cancel {
  width: 100%; margin-top: 8px; padding: 14px; border: none;
  background: var(--mf-fill-2); color: var(--fnos-text-primary);
  font-size: 16px; font-weight: 600; border-radius: 12px; cursor: pointer;
  &:active { background: var(--mf-fill-4); }
}

.pl-dialog-song { font-size: 13px; color: var(--fnos-text-tertiary); margin-bottom: 12px; }
.pl-search { margin-bottom: 10px; }
.pl-count { margin-top: 6px; font-size: 12px; color: var(--fnos-text-tertiary); }
.pl-list { max-height: 320px; overflow-y: auto; }
.pl-item {
  display: flex; align-items: center; gap: 10px; padding: 10px 12px;
  border-radius: 8px; cursor: pointer; transition: background 0.2s;
  &:hover { background: var(--mf-fill-2); }
  .pl-icon { font-size: 18px; color: var(--fnos-text-tertiary); }
  .pl-info { flex: 1; .pl-name { font-size: 14px; font-weight: 500; } .pl-meta { font-size: 12px; color: var(--fnos-text-tertiary); } }
  .pl-spin { color: var(--fnos-text-tertiary); }
}
.pl-empty { text-align: center; color: var(--fnos-text-muted); font-size: 13px; padding: 20px 0; }
.pl-create { display: flex; gap: 8px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--mf-border-2); }

.info-grid { display: flex; flex-direction: column; gap: 12px; }
.info-row { display: flex; gap: 12px; font-size: 14px; .info-k { width: 64px; color: var(--fnos-text-tertiary); flex-shrink: 0; } .info-v { flex: 1; color: var(--fnos-text-primary); word-break: break-all; } .info-v.mono { font-family: monospace; font-size: 12px; } }
/* 保存路径/来源:长路径换行且可选中复制 */
.info-path { word-break: break-all; user-select: text; }

/* 原始标签折叠区:弹窗窄(420px),键值用两列网格,长值换行 */
.info-tags {
  font-size: 13px;
  summary {
    cursor: pointer;
    color: var(--fnos-text-tertiary);
    user-select: none;
    &:hover { color: var(--fnos-text-secondary); }
  }
  .info-tag-row {
    display: flex;
    gap: 10px;
    padding: 4px 0;
    border-top: 1px solid var(--mf-border-1);
    .info-tag-k { width: 120px; flex-shrink: 0; color: var(--fnos-text-tertiary); word-break: break-all; }
    .info-tag-v { flex: 1; color: var(--fnos-text-primary); word-break: break-all; }
  }
}

.sheet-enter-active, .sheet-leave-active { transition: opacity 0.2s ease; }
.sheet-enter-from, .sheet-leave-to { opacity: 0; }
.sheet-enter-active .action-sheet, .sheet-leave-active .action-sheet { transition: transform 0.22s ease; }
.sheet-enter-from .action-sheet, .sheet-leave-to .action-sheet { transform: translateY(100%); }
</style>
