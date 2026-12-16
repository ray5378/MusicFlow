<template>
  <div class="home-page">
    <!-- ===== 顶部：首页固定推荐卡(插件自治) + 并排随机歌单 ===== -->
    <section class="section">
      <div class="section-title">
        <span>{{ t('home.forYou') }}</span>
        <span class="section-sub">{{ t('home.fixedPlaylists') }}</span>
        <span class="more" @click="go('/playlists?filter=favorite')">{{ t('home.viewFavPlaylists') }} ›</span>
      </div>

      <div class="top-row">
        <!-- 固定推荐卡：由各推荐插件配置 showOnHome + homePosition 决定(按位次排序)。
             今日漫游(combo 能力)卡片带刷新按钮。 -->
        <div
          v-for="(card, idx) in fixedCards"
          :key="card.playlistId"
          class="card fnos-card-sheen"
          :style="{ '--stagger': Math.min(idx + 1, 4) }"
          @contextmenu="openContextMenu($event, playlistActions(card), card.playlistName, t('home.playlist'))"
          v-longpress="() => openActionSheet(playlistActions(card), card.playlistName, t('home.playlist'))"
        >
          <div class="card-cover-wrap mf-coverwrap" @click="go('/playlists/' + card.playlistId)">
            <img v-if="card.coverArt" :src="cover(card.coverArt)" class="card-cover" decoding="async" fetchpriority="high" />
            <div v-else class="card-cover-ph"><MfIcon name="Headphones" :size="32"  /></div>
            <span class="badge">{{ card.playlistName || card.name }}</span>
            <CoverPlay size="md" :label="t('home.play', { name: card.playlistName })" :action="() => playPl(card)" />
            <button
              v-if="card.isCombo"
              class="refresh-btn"
              :title="t('home.refreshRoamTitle')"
              :disabled="refreshing"
              @click.stop="refreshRoam"
            >
              <MfIcon name="RefreshCw" :size="16" :class="{ spinning: refreshing }" />
            </button>
          </div>
          <div class="card-body" @click="go(`/playlists/${card.playlistId}`)">
            <div class="card-title">{{ card.playlistName || card.name }}</div>
            <div class="card-sub">{{ card.songCount ? t('home.trackCount', { count: card.songCount }) : t('home.playlist') }}</div>
          </div>
        </div>

        <!-- 并排随机抽取的歌单 -->
        <div
          v-for="(pl, idx) in randomCards"
          :key="pl.id"
          class="card fnos-card-sheen"
          :style="{ '--stagger': Math.min(idx + 1, 4) }"
          @contextmenu="openContextMenu($event, playlistActions(pl), pl.name, t('home.playlist'))"
          v-longpress="() => openActionSheet(playlistActions(pl), pl.name, t('home.playlist'))"
        >
          <div class="card-cover-wrap mf-coverwrap" @click="go('/playlists/' + pl.id)">
            <img v-if="pl.coverArt" :src="cover(pl.coverArt)" class="card-cover" decoding="async" fetchpriority="high" />
            <div v-else class="card-cover-ph"><MfIcon name="Headphones" :size="32"  /></div>
            <CoverPlay size="md" :label="t('home.play', { name: pl.name })" :action="() => playPl(pl)" />
          </div>
          <div class="card-body" @click="go(`/playlists/${pl.id}`)">
            <div class="card-title">{{ pl.name }}</div>
            <div class="card-sub">{{ pl.songCount ? t('home.trackCount', { count: pl.songCount }) : t('home.playlist') }}</div>
          </div>
        </div>

        <!-- 占位（无数据时，按 homeCount 补齐）
             首屏占位只保留静态骨架：不用 fnos-shimmer（每张卡一个带动画的 ::after 图层），
             也不跑 home-card-in 入场动画——它们会在数据到达后被整体替换，动画纯属浪费首帧预算。 -->
        <div v-for="n in placeholderHomeCount()" :key="'ph-pl-' + n" class="card placeholder placeholder-static">
          <div class="card-cover-wrap"><div class="card-cover-ph"></div></div>
          <div class="card-body"><div class="sk-line"></div><div class="sk-line short"></div></div>
        </div>
      </div>
    </section>

    <!-- 平台精选加载失败提示 -->
    <div v-if="recommendError && !recommendDisabled && platformGroups.length === 0" class="recommend-error">
      <MfIcon name="TriangleAlert" :size="16" /> {{ t('home.recommendError') }}
    </div>

    <!-- 平台精选冷启动占位(后端后台拉取中;数据到位自动填充,不阻塞其它分区) -->
    <div v-if="recommendPending && !recommendDisabled && platformGroups.length === 0" class="recommend-error recommend-pending">
      <MfIcon name="RefreshCw" :size="16" class="spinning" /> {{ t('home.recommendPending') }}
    </div>

    <!-- ===== 首页推荐分区（按 sortOrder 排序，go-music-dl 推荐 + 本地随机混合排列） ===== -->
    <LazyMount
      v-for="group in sortedAllGroups"
      :key="group.type + '-' + group.source + '-' + (group._pluginId || '')"
      :reserve="reserveFor(group.playlists.length)"
    >
    <section class="section">
      <template v-if="group.type === 'recommend'">
        <div class="section-title">
          <span>{{ group.name }}{{ t('home.featured') }}</span>
          <span class="section-sub">{{ t('home.forYouSub', { name: group.name }) }}</span>
          <span class="more" @click="go('/playlists?filter=' + encodeURIComponent(group.source))">{{ t('home.viewGroupPlaylists', { name: group.name }) }} ›</span>
        </div>
        <div class="grid-row">
          <div
            v-for="pl in group.playlists"
            :key="pl.id"
            class="card fnos-card-sheen"
          >
            <div class="card-cover-wrap mf-coverwrap" @click="pl.imported ? playPl(pl) : playRemotePl(group, pl)">
              <img v-if="pl.cover" v-lazy-cover="pl.cover" class="card-cover" decoding="async" fetchpriority="low" referrerpolicy="no-referrer" />
              <div v-else class="card-cover-ph"><MfIcon name="Headphones" :size="28" /></div>
              <PlatformBadge :source="group.source" />
              <CoverPlay size="md" :label="t('home.play', { name: pl.name })" :action="() => pl.imported ? playPl(pl) : playRemotePl(group, pl)" />
            </div>
            <div class="card-body" @click="pl.imported ? playPl(pl) : playRemotePl(group, pl)">
              <div class="card-title">{{ pl.name }}</div>
              <div class="card-sub">{{ pl.trackCount ? t('home.trackCount', { count: pl.trackCount }) : t('home.playlist') }}</div>
            </div>
          </div>
          <div v-for="n in placeholderCount(null, group.playlists, 6)" :key="'ph-' + group.source + '-' + (group._pluginId || '') + '-' + n" class="card placeholder fnos-shimmer">
            <div class="card-cover-wrap"><div class="card-cover-ph"></div></div>
            <div class="card-body"><div class="sk-line"></div><div class="sk-line short"></div></div>
          </div>
        </div>
      </template>
      <template v-else>
        <div class="section-title">
          <span>{{ group.subtag ? group.name + '·' + group.subtag : group.name + '·' + t('home.localRandom') }}</span>
          <span v-if="group.tagline" class="section-sub">{{ group.tagline }}</span>
          <span class="more" @click="go('/playlists?filter=' + encodeURIComponent(group.source))">{{ t('home.viewGroupPlaylists', { name: group.name }) }} ›</span>
        </div>
        <div class="grid-row">
          <div
            v-for="pl in group.playlists"
            :key="'lr-' + group.source + '-' + pl.id"
            class="card fnos-card-sheen"
          >
            <div class="card-cover-wrap mf-coverwrap" @click="go('/playlists/' + pl.id)">
              <img v-if="pl.coverArt" v-lazy-cover="cover(pl.coverArt)" class="card-cover" decoding="async" fetchpriority="low" />
              <div v-else class="card-cover-ph"><MfIcon name="Headphones" :size="28" /></div>
              <PlatformBadge :source="group.source" />
              <CoverPlay size="md" :label="t('home.play', { name: pl.name })" :action="() => playPl(pl)" />
            </div>
            <div class="card-body" @click="go('/playlists/' + pl.id)">
              <div class="card-title">{{ pl.name }}</div>
              <div class="card-sub">{{ pl.songCount ? t('home.trackCount', { count: pl.songCount }) : t('home.playlist') }}</div>
            </div>
          </div>
        </div>
      </template>
    </section>
    </LazyMount>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, onActivated, onDeactivated } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import api, { formatApiError } from "@/api";
import { waitAsyncTask } from "@/utils/asyncTask";
import { ElMessage } from "element-plus";
import CoverPlay from "@/components/CoverPlay.vue";
import LazyMount from "@/components/LazyMount.vue";
import { useItemActions } from "@/composables/useItemActions";
import { usePlayContent } from "@/composables/usePlayContent";
import { coverUrl } from "@/utils/cover";
import { dedupGet } from "@/api/prefetch";

const { t } = useI18n();
const router = useRouter();
const {
  openContextMenu, openActionSheet, menuGuard,
  playlistActions,
} = useItemActions();
const play = usePlayContent();

const playlists = ref<any[]>([]);
const loading = ref(false);
// 平台精选：由启用的 recommend 能力插件提供(如 go-music-dl /music/recommend)，
// 每平台歌单数由插件配置 homeCount 控制，核心透传。
const recommendChannels = ref<any[]>([]);
const recommendProviderId = ref("");
const recommendError = ref(false);
const importingId = ref("");
// 「为你推荐」section:服务端确定性组装的结果(固定卡 + 随机补位),前端只做字段归一。
const section = ref<any>(null);
// 首页顶部展示张数:优先用服务端 section.homeCount(服务端才是真源),
// 接口未返回/失败时回落 loadHomeConfig() 的本地配置(默认 8)。
const configuredHomeCount = ref(8);
const homeCount = computed(() => {
  const n = Number(section.value?.homeCount);
  return Number.isFinite(n) && n >= 1 ? n : configuredHomeCount.value;
});

function cover(id: string) {
  // 卡片封面实际显示约 140~160px:桌面上收紧到 150 而非默认 300,
  // 减少每张封面的解码/传输(详情页大图仍走 coverUrl 默认 300)。
  return coverUrl(id, 150);
}
function go(path: string) {
  if (menuGuard()) return;
  router.push(path);
}

/** CoverPlay 悬浮按钮：播放整张歌单 */
async function playPl(pl: any) {
  if (menuGuard() || !pl) return;
  const n = await play.playPlaylist(pl.id);
  if (n) ElMessage.success(t("home.playingPlaylist", { name: pl.name }));
  else ElMessage.warning(t("home.playlistEmpty"));
}

// ==================== 首页「为你推荐」(服务端确定性组装,2026-11-15) ====================
// 旧实现:固定卡取 /v1/recommend/home-cards 后本地按曲目数过滤,随机卡从
// /v1/home/playlist-pool 本地随机洗牌 —— 三端(Web / Flutter / HA)各洗各的,
// 同一时刻打开三个客户端会看到三套不同卡片。现收敛到服务端单一真源:
//   GET /v1/home/recommend-section → { success, hourBucket, homeCount, degraded, fixed[], random[] }
//   fixed[]  零门槛、已按 (position, pluginId) 排好序,不含 pluginId,缺行标 missing
//   random[] 服务端按 md5(userId|hourBucket|id) 洗牌并按小时快照冻结
//   degraded 至少一张固定卡指向不存在的歌单(本轮只告警,不做 UI 提示)
// 前端**不再过滤固定卡、不再洗牌、不再算补位差值**,只做字段归一。

/** 校验并落地一次 section 响应;形状不对直接忽略,不清空旧值(保留冷启动兜底)。 */
function applySection(data: any, persist = true): void {
  if (!data || !Array.isArray(data.fixed) || !Array.isArray(data.random)) return;
  section.value = data;
  if (persist) saveSectionCache(data);
  if (data.degraded === true) {
    const broken = data.fixed
      .filter((c: any) => c.missing === true)
      .map((c: any) => c.playlistId);
    // 开发期诊断日志(非 UI 文案):i18n 守卫禁止源码里出现硬编码中文,故用英文。
    console.warn(
      `[home/recommend-section] degraded=true: ${broken.length} fixed card(s) point to missing playlists` +
        ` (${broken.join(",") || "no missing detail"}); warn only, no UI prompt this round`,
    );
  }
}

/** 拉取「为你推荐」section。force=true(重新生成漫游后)带 ?refresh=1,让服务端跳过快照、
 *  强制重建歌单池并重算;失败时保留旧值或缓存兜底(与 loadPlaylists 的 try/catch 同语义)。 */
async function loadRecommendSection(force = false) {
  try {
    const res = await (force
      ? api.get("/rest/api/v1/home/recommend-section?refresh=1")
      : dedupGet("/rest/api/v1/home/recommend-section"));
    applySection(res?.data);
  } catch {
    // 网络失败时不清空:保留上一次结果或 hydrate 的本地兜底
  }
}

// 归一化为歌单形状(playPl/playlistActions 都按 id/name 工作),带 isCombo 标记。
// 服务端已做零门槛与位次排序,前端不再按曲目数过滤。
const fixedCards = computed<any[]>(() =>
  (section.value?.fixed || []).map((c: any) => ({
    id: c.playlistId,
    // 模板的 :key 也是它:daily-rec-platform 一个插件挂 6 张卡,pluginId 全同会重复 key。
    playlistId: c.playlistId,
    playlistName: c.playlistName || "",
    name: c.playlistName || c.name,
    coverArt: c.coverArt,
    songCount: c.songCount || 0,
    isCombo: !!c.isCombo,
    position: c.position || 0,
    missing: !!c.missing,
  })),
);

// 随机补位卡:服务端已洗好牌并按小时冻结,前端不再洗牌 / 过滤 / 算 homeCount 差值。
const randomCards = computed<any[]>(() =>
  (section.value?.random || []).map((r: any) => ({
    id: r.id,
    playlistId: r.id,
    name: r.name,
    coverArt: r.coverArt,
    songCount: r.songCount || 0,
    isCombo: false,
  })),
);

/** 顶部区最终展示的卡片(固定 + 随机);占位数量按它算。 */
const homeCardsMerged = computed<any[]>(() => [...fixedCards.value, ...randomCards.value]);

// 手动刷新：重新触发每日推荐 + 本地推荐随机生成，再重组今日漫游。
// 异步契约(方案3)：POST 立即返回 taskId(202)，生成跑在一次性批量子进程里，
// 前端轮询 GET /v1/tasks/:id 拿结果，不长时间挂起单个 HTTP 请求。
const refreshing = ref(false);
async function refreshRoam() {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    const res = await api.post("/rest/api/v1/recommend/refresh", {}, { timeout: 15000 });
    const taskId: string | undefined = res.data?.taskId;
    if (!taskId) throw new Error(t("home.noTaskId"));
    // 结果仅在任务完成时携带(每日/本地/漫游各生成一张歌单),耗时通常秒级。
    await waitAsyncTask(taskId, { timeoutMs: 600000 });
    ElMessage.success(t("home.roamRegenerated"));
    // 显式刷新:带 ?refresh=1 让服务端跳过随机位快照、强制重建歌单池后重算,
    // 新生成的歌单立刻能参与补位(旧实现的 loadPlaylists(true) 只刷了本地随机池)。
    await loadRecommendSection(true);
  } catch (e: any) {
    ElMessage.error(formatApiError(e, t("home.refreshFailed")));
  } finally {
    refreshing.value = false;
  }
}

// 各平台精选：直接渲染 recommend 能力插件的输出（每个 channel = 一个平台分区）。
// 每平台歌单数已在插件内部按 homeCount 截断，前端不再写死 slice 数量。
const platformGroups = computed(() =>
  recommendChannels.value
    .map((ch: any) => ({
      source: ch.source || "",
      name: (ch.name || ch.source || "").replace(/\u97f3\u4e50$/, ""),
      playlists: ch.playlists || [],
    }))
    .filter((g) => g.playlists.length > 0)
);

// 本地随机(按平台)：由 local-random-recommend 插件(localPlatformRecommend 能力)
// 输出——从本地库按 source_platform 分组随机挑歌单，每次刷新内容不同。歌单均已
// 入库，可直接打开/播放（playPl 按本地 id 播放），无需走导入。数据由后端提供，
// 前端不做平台硬编码。
const localRandomChannels = ref<any[]>([]);
const localRandomGroups = computed(() =>
  localRandomChannels.value
    .map((ch: any) => ({
      type: "localRandom" as const,
      source: ch.source || "",
      name: (ch.name || ch.source || "").replace(/\u97f3\u4e50$/, ""),
      playlists: ch.playlists || [],
      sortOrder: typeof ch.sortOrder === "number" ? ch.sortOrder : 99,
      subtag: ch.subtag,
      tagline: ch.tagline,
      _pluginId: "",
    }))
    .filter((g) => g.playlists.length > 0)
);

// 合并推荐 + 本地随机，按 sortOrder 升序排列（数值越小越靠前）
const sortedAllGroups = computed(() => {
  const recommend = recommendChannels.value
    .map((ch: any) => ({
      type: "recommend" as const,
      source: ch.source || "",
      name: (ch.name || ch.source || "").replace(/\u97f3\u4e50$/, ""),
      playlists: ch.playlists || [],
      sortOrder: typeof ch.sortOrder === "number" ? ch.sortOrder : 99,
      _pluginId: ch._pluginId || "",
    }))
    .filter((g) => g.playlists.length > 0);
  return [...recommend, ...localRandomGroups.value].sort((a, b) => a.sortOrder - b.sortOrder);
});
/** 安排下一轮本地随机重试。needRetry=true 且未耗尽次数 → 8s 后再拉;否则复位并停表。
 *  轮询自愈的两类触发:后端 pending(冷启动未产出)+ 请求失败(超时/网络)。 */
function scheduleLocalRecommendRetry(needRetry: boolean) {
  // localRecommendPaused:keep-alive 切走后为 true —— 在途请求 settle 回来时不得再起表。
  if (needRetry && !localRecommendPaused && localRecommendRetryCount < LOCAL_RECOMMEND_RETRY_MAX) {
    localRecommendRetryCount += 1;
    if (localRecommendRetryTimer) clearTimeout(localRecommendRetryTimer);
    localRecommendRetryTimer = setTimeout(loadLocalRandom, RECOMMEND_RETRY_MS);
  } else {
    localRecommendRetryCount = 0;
    if (localRecommendRetryTimer) {
      clearTimeout(localRecommendRetryTimer);
      localRecommendRetryTimer = null;
    }
  }
}

async function loadLocalRandom() {
  if (localRecommendInFlight) return; // 防重入:避免定时器/onActivated 触发并发请求
  localRecommendInFlight = true;
  try {
    const res = await api.get("/rest/api/v1/local-recommend");
    localRandomChannels.value = res.data.channels || [];
    // pending 可与「部分 provider 已返回」并存,故只看 pending 标志本身:只要后端本轮
    // 有 provider 未产出(冷启动),就继续轮询让其自愈。
    scheduleLocalRecommendRetry(!!res.data?.pending);
  } catch {
    // 请求失败(最典型:服务端偶发阻塞 > axios 15s 超时)。**必须继续轮询自愈**,否则
    // 该分区会永久空白直到整页刷新 —— 这正是 2026-10-15「首页偶发卡死」的形态:
    // 改造后 /v1/recommend 有轮询兜底,但本地随机仅在 pending 时轮询,超时落 catch
    // 后不再重试。此处不清空已渲染内容(保留 last-good),交由下一轮覆盖。
    scheduleLocalRecommendRetry(true);
  } finally {
    localRecommendInFlight = false;
  }
}

// 平台精选卡片：导入为本地歌单后播放（复用现有 recommend/import 接口）。
async function playRemotePl(group: any, pl: any) {
  if (menuGuard() || !pl || !recommendProviderId.value) return;
  importingId.value = pl.id;
  try {
    const res = await api.post(`/rest/api/v1/online/${recommendProviderId.value}/recommend/import`, {
      source: pl.source || group.source,
      id: pl.id,
      name: pl.name,
      cover: pl.cover || "",
      creator: pl.creator || "",
      trackCount: pl.trackCount || "",
      link: pl.link || "",
    });
    if (res.data?.playlistId) {
      const n = await play.playPlaylist(res.data.playlistId);
      if (n) ElMessage.success(t("home.playingPlaylist", { name: pl.name }));
      else ElMessage.warning(t("home.importedEmpty"));
    } else {
      ElMessage.warning(res.data?.message || t("home.importFailed"));
    }
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || e.message || t("home.importFailed"));
  } finally {
    importingId.value = "";
  }
}

// 无数据时补齐占位卡，保证版式可见（平台分区用）
function placeholderCount(featuredItem: any, list: any[], want: number) {
  const real = (featuredItem ? 1 : 0) + (list ? list.length : 0);
  const need = Math.max(0, want - real);
  return Array.from({ length: need }, (_, i) => i + 1);
}

// 首页顶部占位：按 homeCount 补齐（服务端返回的固定卡 + 随机卡）
function placeholderHomeCount() {
  const real = homeCardsMerged.value.length;
  const need = Math.max(0, homeCount.value - real);
  return Array.from({ length: need }, (_, i) => i + 1);
}

async function loadPlaylists(force = false) {
  try {
    // 拉全量歌单最小投影(id/name/songCount):服务端常驻索引一次给全量池。
    // 旧实现走 /v1/playlists?pageSize=200,而生产库有 873 个歌单、服务端单页上限 500,
    // 导致并排随机池实际只覆盖最新约 200 个(真实缺陷);轻量接口不受分页上限约束。
    // 封面按 pl-<id> 派生后由模板懒加载,故响应体刻意不带 coverArt。
    // force=true(?refresh=1)跳过服务端索引 TTL 缓存:手动「重新生成漫游」后新歌单立刻进池。
    // force=true 表示显式刷新,必须绕过启动期预取的那条请求;普通进入复用预取。
    const res = await (force
      ? api.get("/rest/api/v1/home/playlist-pool?refresh=1")
      : dedupGet("/rest/api/v1/home/playlist-pool"));
    playlists.value = (res.data.items || []).map((p: any) => ({
      id: p.id,
      name: p.name,
      songCount: p.songCount || 0,
      coverArt: `pl-${p.id}`,
    }));
    // 首页不再缓存歌单池:本地兜底改存 recommend-section 整份响应(见 SECTION_CACHE_KEY)。
  } catch {
    // 网络失败时不清空:保留本地兜底(无兜底时本来就是空数组)
  }
}

// 首屏陈旧兜底:缓存的是**服务端算好的整份 section**,重启/空闲回收后的首屏先同步上屏,
// 网络返回后覆盖。24h TTL 语义不变。这里刻意不重新组装/洗牌 —— 否则三端不一致又会回来。
// 已知代价:24h 内被删除的歌单仍可能出现在兜底卡片里,点进去是空态(可接受)。
const SECTION_CACHE_KEY = "mf.home.recommendSection.v1";
const SECTION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function hydrateSectionCache(): void {
  try {
    const raw = localStorage.getItem(SECTION_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.data) return;
    if (Date.now() - Number(parsed.ts) > SECTION_CACHE_TTL_MS) return;
    // persist=false:读回缓存不再重复写一遍
    applySection(parsed.data, false);
  } catch {
    /* 坏数据 / 隐私模式:忽略,走网络 */
  }
}

function saveSectionCache(data: any): void {
  try {
    localStorage.setItem(SECTION_CACHE_KEY, JSON.stringify({ ts: Date.now(), data }));
  } catch {
    /* 配额 / 隐私模式:忽略 */
  }
}

// 首屏软截止:到点不再阻塞 loading 复位,底层请求继续跑(落地后照常写 ref)。
// 单个慢接口(如冷启动索引重建)不再把整块首屏骨架拖到 15s 之外。
const FIRST_SCREEN_DEADLINE_MS = 2000;

function softDeadline<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      }
    );
  });
}

async function loadHomeConfig() {
  try {
    const res = await api.get("/rest/api/v1/home/playlist-count");
    const n = parseInt(String(res.data?.count), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 24) configuredHomeCount.value = n;
  } catch {
    /* 保持默认 8 */
  }
}

// 平台精选冷启动轮询:后端无缓存时立即返回空频道 + pending:true(不再阻塞),
// 后台 single-flight 拉取。前端每 8s 重试一次(≤18 次 ≈144s,与改造前的 150s 超时
// 窗口对齐,避免上游聚合偏慢时内容永不出现),数据到位自动填充;轮询期间模板显示
// 占位提示(recommendPending)。重试耗尽仍无内容 → 置 recommendError 给出诊断提示
// (改造前后端会因 15s/150s 超时进入 catch 显示该提示,不能让这条路径静默消失)。
const recommendPending = ref(false);
// 插件配置显式关闭首页推荐(如 go-music-dl「关闭首页推荐」):后端返回 disabled:true,
// 此时是稳态关闭而非后台准备中 —— 停止轮询,也不显示 pending/error 提示。
const recommendDisabled = ref(false);
let recommendRetryTimer: ReturnType<typeof setTimeout> | null = null;
let recommendRetryCount = 0;
const RECOMMEND_RETRY_MS = 8000;
const RECOMMEND_RETRY_MAX = 18;

// 本地随机(按平台)冷启动/失败轮询:后端 pending(冷启动未产出)或请求失败(超时)时,
// 前端每 8s 重试(≤6 次 ≈48s),数据到位自动填充;与 /v1/recommend 同策略。
let localRecommendRetryTimer: ReturnType<typeof setTimeout> | null = null;
let localRecommendRetryCount = 0;
let localRecommendInFlight = false;
let localRecommendPaused = false;
const LOCAL_RECOMMEND_RETRY_MAX = 6;

async function loadRecommend() {
  try {
    // 后端已非阻塞(冷启动返回 pending 空频道,SWR/热路径秒回),默认超时足够。
    const res = await api.get("/rest/api/v1/recommend");
    recommendChannels.value = res.data.channels || [];
    recommendProviderId.value = res.data.providerId || "";
    recommendError.value = false;
    const disabled = res.data?.disabled === true;
    recommendDisabled.value = disabled;
    if (disabled) {
      recommendPending.value = false;
      recommendRetryCount = 0;
      if (recommendRetryTimer) {
        clearTimeout(recommendRetryTimer);
        recommendRetryTimer = null;
      }
      return;
    }
    const pending = !!res.data?.pending && recommendChannels.value.length === 0;
    recommendPending.value = pending;
    if (pending) {
      if (recommendRetryCount < RECOMMEND_RETRY_MAX) {
        recommendRetryCount += 1;
        if (recommendRetryTimer) clearTimeout(recommendRetryTimer);
        recommendRetryTimer = setTimeout(loadRecommend, RECOMMEND_RETRY_MS);
      } else {
        // 重试耗尽仍无内容:停止轮询,并给出诊断提示(而非静默留空区块)。
        recommendPending.value = false;
        recommendError.value = true;
      }
    } else {
      recommendRetryCount = 0;
      if (recommendRetryTimer) {
        clearTimeout(recommendRetryTimer);
        recommendRetryTimer = null;
      }
    }
  } catch {
    recommendChannels.value = [];
    recommendProviderId.value = "";
    recommendError.value = true;
    recommendPending.value = false;
  }
}

// ==================== 下半屏懒挂载占位高度（2026-11-14，方案 B） ====================
// LazyMount 未挂载时外层 div 高度为 0，首屏之后所有分区的触发点会塌缩成同一条线：
// 实测表现为「必须滚到固定推荐最下面，榜单/本地随机才一起出现」。这里用首屏已有元素
// 反推每个分区的预估高度（块标题 + N 行卡片 + 分区外边距），交给 LazyMount 做 min-height
// 占位。硬编码常量会随断点(4/3/2 列)与 SCSS 漂移，故行高/列数/间距全部运行时测量。
const LZ_FALLBACK_GAP = 16;
const lzCardH = ref(0);
const lzTitleH = ref(0);
const lzSectionMb = ref(0);
const lzGap = ref(LZ_FALLBACK_GAP);
const lzCols = ref(4);

function measureLazyGeom(): void {
  const topRow = document.querySelector(".home-page .top-row") as HTMLElement | null;
  const card = topRow?.querySelector(".card") as HTMLElement | null;
  const title = document.querySelector(".home-page .section-title") as HTMLElement | null;
  const section = document.querySelector(".home-page .section") as HTMLElement | null;
  // keep-alive 隐藏 / 首帧尚未布局时 offsetHeight 为 0：保留上一次量值，不清空。
  if (!card || card.offsetHeight <= 0) return;
  lzCardH.value = card.offsetHeight;
  if (topRow) {
    const cs = getComputedStyle(topRow);
    const cols = cs.gridTemplateColumns.split(" ").filter((s) => s && s !== "none").length;
    if (cols > 0) lzCols.value = cols;
    const gap = parseFloat(cs.rowGap || cs.gap || "");
    lzGap.value = Number.isFinite(gap) && gap >= 0 ? gap : LZ_FALLBACK_GAP;
  }
  if (title) {
    const mb = parseFloat(getComputedStyle(title).marginBottom || "0");
    lzTitleH.value = title.offsetHeight + (Number.isFinite(mb) ? mb : 0);
  }
  if (section) {
    const mb = parseFloat(getComputedStyle(section).marginBottom || "0");
    lzSectionMb.value = Number.isFinite(mb) ? mb : 0;
  }
}

/** 单个分区未挂载时的占位高度：块标题 + rows 行卡片 + 分区下外边距。
 *  必须含 .section 的 margin-bottom：空 wrapper 没有子元素就没有外边距，挂载后
 *  这条 38px 的间隙才出现。少算它的话，每挂载一块页面就长 38px，滚到后面总高
 *  从 13254 一路涨到 13862（实测），滚动条与位置都会漂。 */
function reserveFor(count: number): number {
  if (lzCardH.value <= 0) return 0; // 测量失败 → 不占位，退化为原行为
  const rows = Math.max(1, Math.ceil((count || 1) / lzCols.value));
  return lzTitleH.value + rows * (lzCardH.value + lzGap.value) - lzGap.value + lzSectionMb.value;
}

let lzResizeTimer: ReturnType<typeof setTimeout> | null = null;
function onResizeMeasure(): void {
  if (lzResizeTimer) clearTimeout(lzResizeTimer);
  lzResizeTimer = setTimeout(() => {
    lzResizeTimer = null;
    measureLazyGeom();
  }, 150);
}

// ==================== 首屏外呼分层（2026-10-19） ====================
// 首屏只有 3 路是真关键:歌单(loadPlaylists,并排随机卡直接由它派生)、首页配置
// (loadHomeConfig)、固定推荐卡(loadHomeCards)。平台精选(loadRecommend)与本地随机
// (loadLocalRandom)是**下半屏**分区,此前与上面 3 路一起在 onMounted 即时并发:
// HTTP/1.1 同源只有 6 条连接,冷启动下 local-recommend 实测 3.7s(容器重启后插件
// 沙箱装载),会把首屏内容整体往后挤。改为「上半屏数据到位并完成一次绘制后自动延迟拉」——
// 刻意不用视口/滚动触发:用户不滚动就永不加载,且滚动那一刻才付冷启动延迟。
let lowerStarted = false; // 下半屏是否已发起首次加载(keep-alive 下防重复)
let lowerTimer: ReturnType<typeof setTimeout> | null = null;

function startLowerSections(): void {
  if (lowerStarted) return;
  lowerStarted = true;
  if (lowerTimer) {
    clearTimeout(lowerTimer);
    lowerTimer = null;
  }
  void loadLocalRandom();
  void loadRecommend();
}

function scheduleLowerSections(): void {
  if (lowerStarted || lowerTimer) return;
  // rAF 双帧 ≈ 等「上半屏下一次真实绘制之后」再开跑(单帧可能在样式/布局提交前触发);
  // 后台标签页会暂停 rAF,故加 1s 兜底定时器保证一定开跑 —— 二者谁先到谁生效。
  requestAnimationFrame(() => requestAnimationFrame(startLowerSections));
  lowerTimer = setTimeout(startLowerSections, 1000);
}

onUnmounted(() => {
  if (recommendRetryTimer) {
    clearTimeout(recommendRetryTimer);
    recommendRetryTimer = null;
  }
  if (localRecommendRetryTimer) {
    clearTimeout(localRecommendRetryTimer);
    localRecommendRetryTimer = null;
  }
  if (lowerTimer) {
    clearTimeout(lowerTimer);
    lowerTimer = null;
  }
  if (lzResizeTimer) {
    clearTimeout(lzResizeTimer);
    lzResizeTimer = null;
  }
  window.removeEventListener("resize", onResizeMeasure);
});

// Home 位于 MainLayout 的 keep-alive(max=10)内:切走后 onUnmounted 不触发,轮询定时器
// 会继续在后台空跑(每 8s 重洗本地随机卡片、且计数耗尽后无法复位)。故 deactivated 时
// 停掉本地随机轮询、复位计数并**暂停续期**(在途请求 settle 后不得再起表);返回页面时
// 解除暂停并按需重新拉取(见 onActivated)。
onDeactivated(() => {
  localRecommendPaused = true;
  if (localRecommendRetryTimer) {
    clearTimeout(localRecommendRetryTimer);
    localRecommendRetryTimer = null;
  }
  localRecommendRetryCount = 0;
});

// 返回 cached 页面时:若上次离开前本地随机仍在等后端回填(pending),重新拉取一次让
// 分区自愈(keep-alive 命中的是旧实例,onMounted 不会重跑)。
onActivated(() => {
  localRecommendPaused = false;
  // 返回缓存页时布局可能已变(窗口尺寸/侧栏/断点),重测占位几何。
  measureLazyGeom();
  // 首次进入:下半屏由 onMounted 排期,这里不得抢跑(抢跑会让「延迟拉」当场失效)。
  if (!lowerStarted) return;
  if (localRandomChannels.value.length === 0) void loadLocalRandom();
  // 返回首页时刷新平台精选:插件配置可能在后台页被改为「关闭/开启首页推荐」,
  // 保持分区与后端 disabled/channels 状态一致(后端有缓存,命中时秒回)。
  void loadRecommend();
});

onMounted(async () => {
  // P1-3 渐进渲染:各分区基于各自响应式 ref 独立渲染(模板未整页骨架门控 loading)。
  // 只有上半屏 3 路进首屏关键路径(并排随机卡 / 固定卡 / 占位都只依赖它们);平台精选
  // 与本地随机两路由 scheduleLowerSections 在首屏绘制后延迟拉,不阻塞 loading 复位。
  // 2026-11-05(P1):先同步铺本地兜底(歌单池 24h 缓存),再给 3 路各加 2s 软截止 ——
  // 任一接口慢(冷启动索引重建 / 空闲回收后 provider 冷调)都不再拖住整屏骨架,
  // 在途请求照常落地并覆盖。
  hydrateSectionCache();
  loading.value = true;
  // 首屏关键路径从 3 路降到 2 路:section 由启动期预取(dedupGet 复用)+ 首页配置回落。
  // /v1/home/playlist-pool 不再由首页调用(端点与 loadPlaylists 函数都保留给其它消费方)。
  await Promise.all([
    softDeadline(loadRecommendSection(), FIRST_SCREEN_DEADLINE_MS),
    softDeadline(loadHomeConfig(), FIRST_SCREEN_DEADLINE_MS),
  ]);
  loading.value = false;
  await nextTick(); // 让上半屏先完成一次渲染提交,再放行下半屏外呼
  measureLazyGeom(); // 首屏卡片已布局:量出真实卡高/列数/间距,给下半屏占位
  window.addEventListener("resize", onResizeMeasure);
  scheduleLowerSections();
});
</script>

<style lang="scss" scoped>
.home-page {
  padding: 28px 32px 130px;
  max-width: 1280px;
  margin: 0 auto;
}
.section { margin-bottom: 38px; }
.recommend-error {
  display: flex; align-items: center; gap: 6px;
  margin: -18px 0 18px; padding: 10px 14px;
  font-size: 13px; color: var(--fnos-orange);
  background: rgba(255, 165, 0, 0.08); border: 1px solid rgba(255, 165, 0, 0.25);
  border-radius: 8px;
}
/* 冷启动占位:复用 recommend-error 版式但用中性色(它不是错误,是"后台搬运中") */
.recommend-pending {
  color: var(--fnos-text-tertiary);
  background: rgba(128, 128, 128, 0.08);
  border-color: rgba(128, 128, 128, 0.2);
  .spinning { animation: mf-spin 0.9s linear infinite; }
}
.section-title {
  display: flex; align-items: baseline; gap: 12px;
  font-size: 20px; font-weight: 700; margin-bottom: 16px;
  .section-sub { font-size: 13px; font-weight: 400; color: var(--fnos-text-tertiary); }
  .more { margin-left: auto; font-size: 13px; font-weight: 400; color: var(--fnos-text-secondary); cursor: pointer; }
  .more:hover { color: var(--mf-red-text); }
}

/* 顶部：插件自治固定推荐卡 + 随机补齐，全部等大（桌面 4 列 × 2 行 = 8 张） */
.top-row {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  grid-auto-rows: 1fr;
  gap: 16px;
}
.card {
  border-radius: var(--fnos-radius-lg);
  overflow: hidden;
  background: var(--mf-fill-2);
  border: 1px solid var(--mf-border-2);
  cursor: pointer;
  transition: transform 0.22s ease, box-shadow 0.22s ease, background 0.22s ease;
  display: flex; flex-direction: column;
  animation: home-card-in 0.45s ease backwards;  /* backwards: 动画结束后回退到元素常态（无 transform 残留），both 会保持 translateY(0) 终态形成永久 stacking context，旧 Chromium 上可能穿透 fixed 弹窗 */
  animation-delay: calc(var(--stagger, 0) * 60ms);
  &:hover {
    transform: translateY(-5px);
    background: var(--mf-fill-3);
    box-shadow: 0 14px 34px rgba(0, 0, 0, 0.45);
    .card-cover { transform: scale(1.06); }
  }
  &:active { transform: translateY(-2px) scale(0.98); }
}
@keyframes home-card-in {
  from { opacity: 0; transform: translateY(14px); }
  to   { opacity: 1; transform: translateY(0); }
}
.card-cover-wrap { position: relative; overflow: hidden; border-radius: var(--fnos-radius-lg) var(--fnos-radius-lg) 0 0; background: var(--mf-fill-1); }
.card-cover { width: 100%; aspect-ratio: 1; object-fit: cover; display: block; transition: transform 0.5s ease; }
.card-cover-ph {
  width: 100%; aspect-ratio: 1;
  background: linear-gradient(135deg, rgba(246, 44, 85, 0.32), rgba(27, 115, 251, 0.30));
  display: flex; align-items: center; justify-content: center;
  color: rgba(255, 255, 255, 0.82);
}
.badge {
  position: absolute; top: 10px; left: 10px;
  background: var(--fnos-red); color: #fff;
  font-size: 12px; font-weight: 600;
  padding: 3px 10px; border-radius: 999px;
  box-shadow: 0 4px 12px rgba(246, 44, 85, 0.5);
}
/* 今日漫游卡刷新按钮 */
.refresh-btn {
  position: absolute; top: 10px; right: 10px;
  width: 32px; height: 32px; border-radius: 50%;
  border: none; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  color: #fff; background: rgba(0, 0, 0, 0.45);
  transition: background 0.18s ease, transform 0.18s ease;
  &:hover { background: rgba(0, 0, 0, 0.65); }
  &:disabled { cursor: default; opacity: 0.7; }
}
.refresh-btn .spinning { animation: mf-spin 0.9s linear infinite; }
@keyframes mf-spin { to { transform: rotate(360deg); } }
.card-cover-wrap { cursor: pointer; }
.card-body { padding: 10px 12px 12px; cursor: pointer; }
.card-body:hover .card-title { color: var(--mf-red-text); }
.card-title { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; transition: color 0.18s ease; }
.card-sub { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 占位骨架 */
.card.placeholder { cursor: default; &:hover { transform: none; box-shadow: none; background: var(--mf-fill-2); } }
/* 首屏占位不参与入场动画（见模板注释） */
.card.placeholder-static { animation: none; }
.sk-line { height: 10px; border-radius: 6px; background: var(--mf-fill-3); margin-bottom: 7px; }
.sk-line.short { width: 55%; }

/* 中间：随机专辑（横向网格，可换行） */
.grid-row {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 16px;
}

@media (max-width: 1100px) {
  /* 平板：8 张等大卡 3 列换行（3+3+2，占位补满） */
  .top-row { grid-template-columns: repeat(3, 1fr); grid-auto-rows: auto; }
  .grid-row { grid-template-columns: repeat(3, 1fr); }
}
@media (max-width: 768px) {
  /* .main-scroll 已提供 88px 底部安全区，这里不再叠加 */
  .home-page { padding: 18px 16px 20px; }
  .section { margin-bottom: 28px; }
  .section-title { font-size: 18px; margin-bottom: 12px; }
  /* 移动端：8 张等大卡 2 列（4 行），正好铺满 */
  .top-row { grid-template-columns: repeat(2, 1fr); gap: 12px; grid-auto-rows: auto; }
  .grid-row { grid-template-columns: repeat(2, 1fr); gap: 12px; }
  .card-body { padding: 8px 10px 10px; }
  .card-title { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .card-sub { font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge { font-size: 11px; padding: 2px 8px; }
}
</style>
