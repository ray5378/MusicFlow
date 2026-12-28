<template>
  <div class="admin-plugins">
    <el-tabs v-model="activeTab" @tab-change="onTabChange">
      <!-- ============ Installed plugins ============ -->
      <el-tab-pane :label="t('admin.plugins.tabInstalled')" name="installed" lazy>
        <InstalledTab v-bind="installedCtx" />
      </el-tab-pane>

      <!-- ============ Plugin marketplace ============ -->
      <el-tab-pane :label="t('admin.plugins.tabMarket')" name="market" lazy>
        <MarketTab v-bind="marketCtx" />
      </el-tab-pane>

      <!-- ============ Media fetch (lyrics / covers) — 能力级全局设置,独立于任何单个插件 ============ -->
      <el-tab-pane :label="t('admin.plugins.tabMedia')" name="media" lazy>
        <MediaTab v-bind="mediaCtx" />
      </el-tab-pane>
    </el-tabs>

    <!-- Add plugin dialog -->
    <el-dialog v-model="showAddDialog" :title="t('admin.plugins.addPlugin')" width="500px" :append-to-body="true">
      <el-form label-width="80px">
        <el-form-item :label="t('admin.plugins.pluginName')"><el-input v-model="newPlugin.name" /></el-form-item>
        <el-form-item :label="t('admin.plugins.description')"><el-input v-model="newPlugin.description" type="textarea" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showAddDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" @click="addPlugin">{{ t('common.add') }}</el-button>
      </template>
    </el-dialog>

    <!-- Add registry dialog -->
    <el-dialog v-model="showRegDialog" :title="t('admin.plugins.addRegistry')" width="500px" :append-to-body="true">
      <el-form label-width="80px">
        <el-form-item label="URL">
          <el-input v-model="newRegistryUrl" placeholder="https://example.com/registry.json" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showRegDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="addingReg" @click="addRegistry">{{ t('common.add') }}</el-button>
      </template>
    </el-dialog>

    <!-- Plugin detail dialog: 功能介绍 / 处理逻辑 / 能力 / 权限 / 配置 -->
    <el-dialog v-model="showConfigDialog" class="plugin-config-dialog" :title="`${t('admin.plugins.pluginDetail')} · ${displayName(editing)}`" width="720px" top="6vh" :append-to-body="true">
      <div class="pd-head">
        <span class="pd-id">{{ editing?.id }}@{{ editing?.version }}</span>
        <el-tag size="small" :type="typeTagColor(editing)" effect="light">{{ typeLabel(editing) }}</el-tag>
        <el-tag v-if="editing?.builtin" size="small" type="warning" effect="light">{{ t('admin.plugins.builtin') }}</el-tag>
        <el-tag v-else-if="editing" size="small" type="info" effect="light">{{ t('admin.plugins.external') }}</el-tag>
      </div>

      <div class="pd-section">
        <h4>{{ t('admin.plugins.funcIntro') }}</h4>
        <p class="pd-desc">{{ displayDesc(editing) || "—" }}</p>
      </div>

      <div class="pd-section">
        <h4>{{ t('admin.plugins.processingLogic') }}</h4>
        <div v-if="docMarkdown" class="pd-md" v-html="docMarkdown"></div>
        <template v-else>
          <ul class="pd-capdocs">
            <li v-for="cap in capabilityList(editing)" :key="cap">{{ capLabel(cap) }}{{ t('admin.plugins.capSep') }}{{ capDoc(cap) }}</li>
          </ul>
          <p v-if="capabilityList(editing).length" class="pd-hint">{{ t('admin.plugins.autoDocHint') }}</p>
          <p v-else class="pd-hint">{{ t('admin.plugins.noDocHint') }}</p>
        </template>
      </div>

      <div v-if="capabilityList(editing).length > 0" class="pd-section">
        <h4>{{ t('admin.plugins.capList') }}</h4>
        <div class="cap-row">
          <el-tag v-for="cap in capabilityList(editing)" :key="cap" size="small" effect="plain">{{ capLabel(cap) }}</el-tag>
        </div>
      </div>

      <div v-if="permissionList(editing).length > 0" class="pd-section">
        <h4>{{ t('admin.plugins.permissionsTitle') }}</h4>
        <div class="cap-row">
          <el-tag v-for="perm in permissionList(editing)" :key="perm" size="small" type="warning" effect="plain">{{ permLabel(perm) }}</el-tag>
        </div>
      </div>

      <div v-if="canSaveConfig && configFields.length > 0">
        <!-- 运行时信息常驻块:manifest.runtimeInfo=true 的插件(如 MA 渲染后端)在
             打开配置时调 GET /v1/plugins/:id/runtime,把返回的键值对只读展示
             (MA 连接状态/设备数/MF-MA 版本/commit/MA 上游版本/shim 补丁状态)。
             完全由 manifest 驱动,不写死插件 id。 -->
        <div v-if="runtimeBlockVisible" class="pd-section qr-status-block">
          <h4>
            {{ t('admin.plugins.runtimeTitle') }}
            <el-button
              link
              size="small"
              :loading="runtimeLoading"
              @click="loadRuntimeInfo"
            >{{ t('common.refresh') }}</el-button>
          </h4>
          <div v-if="runtimeFailed" class="qr-status-row">{{ t('admin.plugins.runtimeFailed') }}</div>
          <div v-else-if="runtimeRows.length === 0" class="qr-status-row">{{ t('admin.plugins.runtimeEmpty') }}</div>
          <template v-else>
            <div v-for="row in runtimeRows" :key="row.key" class="qr-status-row runtime-row">
              <span class="runtime-key">{{ row.key }}</span>
              <span class="runtime-val">{{ row.value }}</span>
            </div>
          </template>
        </div>
        <!-- 绑定状态常驻块(qrLogin 能力插件):打开配置/刷新时调 status 方法直显
             每平台「已绑定:昵称(凭据有效/已失效,请重新绑定)/未绑定」,失败显示状态未知 -->
        <div v-if="qrStatusBlockVisible" class="pd-section qr-status-block">
          <h4>{{ t('admin.plugins.qrStatusTitle') }}</h4>
          <div v-if="qrStatusFailed" class="qr-status-row">{{ t('admin.plugins.qrStatusUnknown') }}</div>
          <template v-else>
            <div v-for="row in qrStatusRows" :key="row.platform" class="qr-status-row">
              <img v-if="row.avatarUrl" :src="row.avatarUrl" class="qr-status-avatar" alt="" />
              <span :class="{ 'qr-status-invalid-text': row.invalid }">{{ row.text }}</span>
            </div>
          </template>
        </div>
        <template v-for="g in groupedConfigFields" :key="g.key">
          <div class="pd-section">
            <h4>{{ g.label }}</h4>
            <p v-if="g.hint" class="pd-section-hint">{{ g.hint }}</p>
            <el-form label-width="120px">
              <!-- Config form is driven entirely by the plugin manifest's configSchema.
                   No field is hardcoded to go-music-dl. -->
              <el-form-item v-for="f in g.fields" :key="f.key" :label="f.label">
                <!-- keywords 字段特殊处理：渲染为标签输入组件，内置搜索入库按钮（仅当字段不是
                     text-list 时；text-list 类型的关键词列表，如「关键词漫游」插件，走下方通用可增删行）。
                     必须在 type === 'text' 之前，否则 keywords (type: text) 会被普通文本输入框吃掉。 -->
                <div v-if="f.key === 'keywords' && f.type !== 'text-list'" class="tag-input-wrap">
                  <el-input
                    v-model="tagInputValue"
                    :placeholder="t('admin.plugins.tagPlaceholder')"
                    @keyup.enter="addTag(f.key)"
                  >
                    <template #append>
                      <el-button @click="addTag(f.key)">{{ t('common.add') }}</el-button>
                    </template>
                  </el-input>
                  <div v-if="getTags(f.key).length > 0" class="tag-list">
                    <el-tag
                      v-for="(tag, idx) in getTags(f.key)"
                      :key="idx"
                      closable
                      :disable-transitions="true"
                      @close="removeTag(f.key, idx)"
                    >{{ tag }}</el-tag>
                  </div>
                  <div class="tag-actions">
                    <el-button type="primary" plain :loading="refreshingPlugin" @click="refreshPlugin">
                      {{ t('admin.plugins.keywordSearchImport') }}
                    </el-button>
                    <span v-if="pluginRefreshResult" class="test-result" :class="{ ok: pluginRefreshResult.success }">{{ pluginRefreshResult.message }}</span>
                  </div>
                  <span v-if="f.help" class="field-hint">{{ f.help }}</span>
                </div>
                <template v-else-if="f.type === 'text' || f.type === 'url'">
                  <el-input
                    v-model="editConfig[f.key]"
                    :placeholder="f.help"
                    style="width: 100%"
                  />
                </template>
                <el-input
                  v-else-if="f.type === 'password'"
                  v-model="editConfig[f.key]"
                  type="password"
                  show-password
                  :placeholder="f.help"
                  style="width: 100%"
                />
                <el-input-number
                  v-else-if="f.type === 'number'"
                  v-model="editConfig[f.key]"
                  :min="typeof f.min === 'number' ? f.min : 0"
                  :max="typeof f.max === 'number' ? f.max : undefined"
                  controls-position="right"
                  style="width: 180px"
                />
                <el-radio-group v-else-if="f.type === 'radio'" v-model="editConfig[f.key]">
                  <el-radio v-for="o in (f.options || [])" :key="o.value" :value="o.value">{{ o.label }}</el-radio>
                </el-radio-group>
                <el-select v-else-if="f.type === 'select'" v-model="editConfig[f.key]" style="width: 100%">
                  <el-option v-for="o in (f.options || [])" :key="o.value" :label="o.label" :value="o.value" />
                </el-select>
                <el-select
                  v-else-if="f.type === 'multiselect' || f.type === 'multi-select'"
                  v-model="editConfig[f.key]"
                  multiple
                  collapse-tags
                  style="width: 100%"
                >
                  <el-option v-for="o in (f.options || [])" :key="o.value" :label="o.label" :value="o.value" />
                </el-select>
                <!-- playlist-multi:参考歌单多选(本地 + 平台导入歌单,可搜索),由 manifest configSchema 声明 -->
                <el-select
                  v-else-if="f.type === 'playlist-multi'"
                  v-model="editConfig[f.key]"
                  multiple
                  filterable
                  collapse-tags
                  clearable
                  :placeholder="t('admin.plugins.playlistPlaceholder')"
                  style="width: 100%"
                >
                  <el-option v-for="o in orderedPlaylistOptions(f.key)" :key="o.value" :label="o.label" :value="o.value" />
                </el-select>
                <!-- candidate-list:推荐榜单(平台 + URL + 显示名)可增删替换,由 manifest configSchema 声明 -->
                <div v-else-if="f.type === 'candidate-list'" class="candidate-list">
                  <div v-for="(item, idx) in (editConfig[f.key] || [])" :key="idx" class="candidate-row">
                    <el-select v-model="item.platform" style="width: 104px; flex: none">
                      <el-option :label="t('admin.plugins.platformNetease')" value="netease" />
                      <el-option :label="t('admin.plugins.platformQQ')" value="qq" />
                    </el-select>
                    <el-input v-model="item.url" :placeholder="t('admin.plugins.chartUrl')" style="flex: 1; min-width: 0" />
                    <el-input v-model="item.name" :placeholder="t('admin.plugins.chartNamePlaceholder')" style="width: 150px; flex: none" />
                    <el-button
                      circle
                      text
                      type="danger"
                      :disabled="(editConfig[f.key] || []).length <= 1"
                      :title="t('admin.plugins.removeChartTitle')"
                      @click="removeCandidate(f.key, idx)"
                    >✕</el-button>
                  </div>
                  <el-button text type="primary" @click="addCandidate(f.key)">+ {{ t('admin.plugins.addChart') }}</el-button>
                </div>
                <!-- text-list:一行一个字符串的可增删编辑行(如 lx-source 音源列表),由 manifest configSchema 声明 -->
                <div v-else-if="f.type === 'text-list'" class="candidate-list">
                  <div v-for="(row, idx) in (editConfig[f.key] || [])" :key="idx" class="candidate-row">
                    <!-- 顺序即配置数组顺序(如类合歌单的首页/风格页排序):上移/下移后保存生效 -->
                    <el-button
                      circle
                      text
                      :disabled="idx === 0"
                      :title="t('admin.plugins.moveRowUpTitle')"
                      @click="moveTextRow(f.key, idx, -1)"
                    >↑</el-button>
                    <el-button
                      circle
                      text
                      :disabled="idx === (editConfig[f.key] || []).length - 1"
                      :title="t('admin.plugins.moveRowDownTitle')"
                      @click="moveTextRow(f.key, idx, 1)"
                    >↓</el-button>
                    <el-input v-model="editConfig[f.key][idx]" style="flex: 1; min-width: 0" />
                    <el-button circle text type="danger" :title="t('admin.plugins.removeRowTitle')" @click="removeTextRow(f.key, idx)">✕</el-button>
                  </div>
                  <div class="candidate-row">
                    <el-button text type="primary" @click="addTextRow(f.key)">+ {{ t('admin.plugins.addRow') }}</el-button>
                    <!-- 字段级「恢复默认」:manifest 声明 resetDefault 且有 default 时显示;
                         只深拷贝回填当前表单,需再点「保存配置」才生效。 -->
                    <el-button
                      v-if="f.resetDefault && f.default !== undefined"
                      text
                      type="warning"
                      @click="resetTextListDefault(f)"
                    >{{ t('admin.plugins.fieldResetDefault') }}</el-button>
                  </div>
                </div>
                <el-switch v-else-if="f.type === 'switch'" v-model="editConfig[f.key]" />
                <!-- action:点击按钮 → POST /v1/plugins/:id/action 调用 f.action 指定的插件方法
                     (如扫码登录 startBind)。按钮文案 = manifest/i18n 的 label,核心不写死任何插件。 -->
                <el-button v-else-if="f.type === 'action'" type="primary" plain @click="openQrAction(f)">
                  {{ f.label || f.action || f.key }}
                </el-button>
                <span v-if="f.help && !(f.key === 'keywords' && f.type !== 'text-list')" class="field-hint">{{ f.help }}</span>
                <!-- 配置项下方的「获取链接」:点击快速进入对应申请 / 授权 / 说明页。
                     支持 ${fieldKey} 插值当前配置值(如把已填的 apiKey 拼进授权页 URL)。
                     纯 manifest 驱动,不写死任何插件。 -->
                <div v-if="(f.links || []).length" class="field-links">
                  <a
                    v-for="(lk, li) in resolvedLinks(f)"
                    :key="li"
                    :href="lk.url"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="field-link"
                  ><span class="field-link-icon">↗</span>{{ lk.text }}</a>
                </div>
              </el-form-item>
            </el-form>
          </div>
        </template>
      </div>

      <!-- 操作模块:独立于配置项,只要有相关操作能力的插件都显示 -->
      <div v-if="showOperationSection" class="pd-section">
        <h4>{{ t('admin.plugins.operations') }}</h4>
        <el-form label-width="120px">
          <el-form-item v-if="isSourcePlugin(editing) || hasWebRotation">
            <el-button v-if="isSourcePlugin(editing)" type="success" plain :loading="testing" @click="testSource">{{ t('common.testConnection') }}</el-button>
            <el-button v-if="hasWebRotation" type="warning" plain :loading="purging" @click="purgeWebSongs">{{ t('admin.plugins.purgeNow') }}</el-button>
            <span v-if="testResult" class="test-result" :class="{ ok: testResult.success }">{{ testResult.message }}</span>
          </el-form-item>

          <el-form-item v-if="isRecommenderPlugin(editing)">
            <el-button type="warning" plain :loading="refreshingPlugin" @click="refreshPlugin">
              {{ t('admin.plugins.refreshNow') }}
            </el-button>
            <span v-if="pluginRefreshResult" class="test-result" :class="{ ok: pluginRefreshResult.success }">{{ pluginRefreshResult.message }}</span>
            <span class="field-hint">{{ t('admin.plugins.refreshNowHint') }}</span>
          </el-form-item>

          <el-form-item v-if="isCleanupPlugin(editing)">
            <el-button type="danger" plain :loading="refreshingPlugin" @click="refreshPlugin">
              {{ t('admin.plugins.purgeNow') }}
            </el-button>
            <span v-if="pluginRefreshResult" class="test-result" :class="{ ok: pluginRefreshResult.success }">{{ pluginRefreshResult.message }}</span>
            <span class="field-hint">{{ t('admin.plugins.cleanupHint') }}</span>
          </el-form-item>

          <el-form-item v-if="isCoverRepairPlugin(editing)">
            <el-button type="primary" plain :loading="refreshingPlugin" @click="refreshPlugin">
              {{ t('admin.plugins.coverRepairNow') }}
            </el-button>
            <span v-if="pluginRefreshResult" class="test-result" :class="{ ok: pluginRefreshResult.success }">{{ pluginRefreshResult.message }}</span>
            <span class="field-hint">{{ t('admin.plugins.coverRepairHint') }}</span>
          </el-form-item>
        </el-form>
      </div>

      <!-- 订阅解析结果回显(v5.1.15):独立展示订阅地址解析到的音源与可用性 -->
      <div v-if="subscriptionEchoVisible" class="pd-section subscription-echo">
        <h4>{{ t('admin.plugins.subscriptionEchoTitle') }}</h4>
        <div class="subscription-echo-toolbar">
          <el-button size="small" plain :loading="subscriptionEchoLoading" @click="loadSubscriptionEcho">{{ t('admin.plugins.subscriptionEchoRefresh') }}</el-button>
          <span class="field-hint">{{ t('admin.plugins.subscriptionEchoOnlyUsable') }}</span>
          <el-switch v-model="subscriptionOnlyUsable" size="small" />
          <span v-if="subscriptionEcho.length" class="field-hint">{{ subscriptionEchoSummary }}</span>
          <span v-else-if="subscriptionEchoMessage" class="field-hint">{{ subscriptionEchoMessage }}</span>
        </div>
        <div v-if="subscriptionEchoFailed" class="qr-status-row">{{ t('admin.plugins.subscriptionEchoFailed') }}</div>
        <el-table v-else :data="subscriptionEchoRows" size="small" border style="width: 100%">
          <el-table-column type="index" :label="t('admin.plugins.subscriptionColIndex')" width="60" />
          <el-table-column prop="name" :label="t('admin.plugins.subscriptionColSource')" min-width="110" />
          <el-table-column prop="url" :label="t('admin.plugins.subscriptionColUrl')" min-width="240" show-overflow-tooltip />
          <el-table-column :label="t('admin.plugins.subscriptionColUsable')" width="100">
            <template #default="{ row }">
              <el-tag :type="row.usable ? 'success' : 'danger'" size="small">{{ row.usable ? t('admin.plugins.subscriptionUsable') : t('admin.plugins.subscriptionUnusable') }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column prop="version" :label="t('admin.plugins.subscriptionColVersion')" width="90" />
          <el-table-column prop="error" :label="t('admin.plugins.subscriptionColError')" min-width="180" show-overflow-tooltip />
        </el-table>
      </div>

      <el-alert
        v-if="canSaveConfig && configFields.length > 0"
        type="info"
        :closable="false"
        show-icon
        :title="t('admin.plugins.pluginTypeTitle', { type: typeLabel(editing) })"
        :description="pluginHint(editing)"
      />

      <template #footer>
        <el-button @click="showConfigDialog = false">{{ t('common.close') }}</el-button>
        <el-button v-if="canSaveConfig && configFields.length > 0" :loading="resetting" @click="() => resetConfig()">{{ t('admin.plugins.resetConfig') }}</el-button>
        <el-button v-if="canSaveConfig && configFields.length > 0" type="primary" :loading="saving" @click="() => saveConfig()">{{ t('admin.plugins.saveConfig') }}</el-button>
      </template>
    </el-dialog>

    <!-- 扫码登录弹窗:由 configSchema type:"action" 字段触发,零 QR 编码逻辑
         (后端归一化出 imageDataUrl 后 <img> 直显,守卫 check-frontend-no-qr.mjs)。 -->
    <QrLoginDialog
      v-model="qrDialogVisible"
      :plugin-id="qrPluginId"
      :method="qrMethod"
      :title="qrTitle"
      :params="qrParams"
      :platforms="qrPlatformOptions"
      @success="() => { loadPlugins(); loadQrStatus(); loadRuntimeInfo(); }"
    />

    <!-- 探测歌曲选择:搜索 + 分页(库有多大都不必一次拉全) -->
    <el-dialog v-model="probeSongDialog" :title="t('admin.plugins.probePickSong')" width="640px" destroy-on-close :append-to-body="true">
      <div class="mf-media-row">
        <el-input v-model="probeSongQuery" :placeholder="t('admin.plugins.probeSearchHint')" clearable size="small" style="max-width: 300px" @keyup.enter="loadProbeSongs" />
        <el-button size="small" @click="loadProbeSongs">{{ t('admin.plugins.probeSearch') }}</el-button>
      </div>
      <el-table :data="probeSongs" size="small" stripe highlight-current-row @row-click="onPickProbeSong">
        <el-table-column prop="title" :label="t('admin.plugins.colName')" min-width="180" show-overflow-tooltip />
        <el-table-column prop="artist" :label="t('admin.plugins.probeColArtist')" min-width="120" show-overflow-tooltip />
        <el-table-column prop="album" :label="t('admin.plugins.probeColAlbum')" min-width="140" show-overflow-tooltip />
      </el-table>
      <div class="mf-media-row" style="margin-top: 8px; justify-content: flex-end">
        <el-pagination layout="prev, pager, next" :total="probeSongsTotal" :page-size="20" :current-page="probeSongPage" small background @current-change="onProbeSongPage" />
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import QrLoginDialog from "@/components/QrLoginDialog.vue";
import InstalledTab from "./InstalledTab.vue";
import MarketTab from "./MarketTab.vue";
import MediaTab from "./MediaTab.vue";
import api, { formatApiError } from "@/api";
import { useIsMobile } from "@/composables/useIsMobile";
import { invalidateProvidersCache } from "@/composables/useEntitySearch";
import { parseManifest, parseConfig } from "@/utils/plugin";
import { resolveField, localName, localDesc, localDoc, resolvePluginI18n } from "@/utils/pluginI18n";

const { t } = useI18n();
const activeTab = ref<"installed" | "market" | "media">("installed");

// 移动端(≤768)把 el-table 切换为卡片列表,避免横向滚动(见 frontend-responsive CI 守卫)。
const isMobile = useIsMobile();

// ---- installed plugins ----
const plugins = ref<any[]>([]);
const loading = ref(false);

/** 已安装列表按 内置/外置 拆成两个模块展示(行字段 builtin 由 /v1/plugins 下发)。 */
const installedSections = computed(() => [
  { key: "builtin", title: t('admin.plugins.sectionBuiltin'), hint: t('admin.plugins.sectionBuiltinHint'), items: plugins.value.filter((p) => p.builtin) },
  { key: "external", title: t('admin.plugins.sectionExternal'), hint: t('admin.plugins.sectionExternalHint'), items: plugins.value.filter((p) => !p.builtin) },
]);
const showAddDialog = ref(false);
const newPlugin = reactive({ name: "", description: "" });

// ---- marketplace ----
const registries = ref<any[]>([]);
const marketPlugins = ref<any[]>([]);
const marketLoading = ref(false);
// 市场数据状态(4.12.12):stale = 后端返回的是过期缓存(正在后台刷新);
// error = 本次刷新失败(此时保留列表,不再像以前那样清空)。
const marketStale = ref(false);
const marketError = ref("");
const marketCachedAt = ref<number | null>(null);
const installing = ref<string>("");
const showRegDialog = ref(false);
const newRegistryUrl = ref("");
const addingReg = ref(false);

/** 市场按注册表分组:以「注册表来源」里每个启用的注册表为分组骨架,
 *  确保即便某个注册表加载失败(网络不可达),也会显示为一个分组并给出错误提示,
 *  而不是静默消失。官方内置核心插件已不在此列表(只在「已安装」tab 展示)。 */
const groupedMarket = computed<any[]>(() => {
  const groups: any[] = [];
  for (const r of registries.value) {
    if (!r.enabled) continue;
    const items = marketPlugins.value.filter((p) => p.registryUrl === r.url);
    groups.push({
      key: r.url,
      title: r.url,
      sourceLabel: sourceLabel(r.url),
      items,
      error: r.error || null,
    });
  }
  return groups;
});

// ---- config dialog ----
const showConfigDialog = ref(false);
const editing = ref<any>(null);
const editConfig = reactive<any>({});
const testing = ref(false);
const saving = ref(false);
const resetting = ref(false);
const purging = ref(false);
const testResult = ref<any>(null);

// ---- 歌词/封面按需获取(全局设置 + 批量补全) ----
const lyricsSettings = reactive({ providerId: "", providerPriority: [] as string[], onDemand: true, persist: false });
const coversSettings = reactive({ providerId: "", providerPriority: [] as string[], onDemand: true, persist: true });
const lyricsBackfill = reactive({ running: false, total: 0, done: 0, ok: 0, fail: 0, skipped: 0 });
const coversBackfill = reactive({ running: false, total: 0, done: 0, ok: 0, fail: 0, skipped: 0 });
const savingMedia = ref(false);

// ---- 播放来源优先级(播放平台歌曲时的取源顺序;与下载 sourcePriority 独立) ----
const streamSourcePriority = ref<string[]>([]);
const availableStreamSources = ref<Array<{ value: string; label: string }>>([]);
const savingStreamPriority = ref(false);

// ---- 整曲缓冲 / 预取候选超时(2026-12-23:Web 设置项为真源,不做 env 覆盖优先) ----
// 单位秒;后端 stream.buffer.settings 合并保存,保存后下一次取流立即生效。
const bufferSettings = reactive({
  playbackStallSec: 15,
  playbackDeadlineSec: 25,
  prefetchStallSec: 10,
  prefetchDeadlineSec: 25,
  prefetchGraceSec: 120,
});

// ---- 起播 TTFB 金丝雀探针(默认关;settings 存储,即存即切;开启需先钉死一首网络源歌曲) ----
const probeSettings = reactive({ enabled: false, songId: "" });
const probeSnapshot = ref<any>(null);
const savingProbe = ref(false);
const probeSongDialog = ref(false);
const probeSongQuery = ref("");
const probeSongs = ref<any[]>([]);
const probeSongsTotal = ref(0);
const probeSongPage = ref(1);

/** 探测歌曲行文本:库内在 → 标题·艺人;id 在行不在 → 提示换歌;都没选 → 提示必选。 */
const probeSongText = computed(() => {
  const s = probeSnapshot.value?.song;
  if (s?.title) return `${s.title}${s.artist ? " · " + s.artist : ""}`;
  if (probeSettings.songId) return t('admin.plugins.probeSongMissing');
  return t('admin.plugins.probeNoSong');
});

const probeHealthType = computed(() => {
  const h = probeSnapshot.value?.health;
  return h === "healthy" ? "success" : h === "failing" ? "danger" : "info";
});

/** 状态行补充说明:关闭/上次错误/上次 TTFB(超告警线加警示)/暂无数据。 */
const probeStatusText = computed(() => {
  const s = probeSnapshot.value;
  if (!s) return "";
  if (!s.enabled) return t('admin.plugins.probeStatusOff');
  if (s.lastError) return `${t('admin.plugins.probeLastError')}: ${s.lastError}`;
  if (s.lastTtfbMs != null) {
    const slow = s.lastTtfbMs > s.ttfbWarnMs;
    return `${t('admin.plugins.probeLastTtfb')}: ${s.lastTtfbMs}ms${slow ? " ⚠ " + t('admin.plugins.probeOverWarn') : ""}`;
  }
  return t('admin.plugins.probeNoData');
});

// ---- health ----
const healthMap = ref<Record<string, any>>({});

/** Config fields rendered in the dialog — driven by the plugin manifest.
 *  若 manifest 声明了 i18n 字典,按当前语言覆盖字段 label/help/options。 */
const configFields = computed<any[]>(() => {
  const m = parseManifest(editing.value);
  return (m.configSchema || []).map((f: any) => resolveField(m, f));
});

/** 按 group 字段分组的配置项,每组渲染为带标题的模块框。无 group 的字段归入"其他"。
 *  分组标题优先取插件 dict 覆盖,其次核心内置分组翻译,最后回退分组名。 */
const groupedConfigFields = computed(() => {
  const groups: Record<string, any[]> = {};
  const groupOrder = ['schedule', 'batch', 'backend', 'recommend', 'keyword', 'frontend'];
  const groupLabels: Record<string, string> = {
    schedule: t('admin.plugins.group.schedule'),
    batch: t('admin.plugins.group.batch'),
    backend: t('admin.plugins.group.backend'),
    recommend: t('admin.plugins.group.recommend'),
    keyword: t('admin.plugins.group.keyword'),
    frontend: t('admin.plugins.group.frontend'),
  };
  const resolvedI18n = resolvePluginI18n(parseManifest(editing.value));
  const dictGroups = resolvedI18n.groupLabels;
  const dictGroupHints = resolvedI18n.groupHints;
  for (const f of configFields.value) {
    const g = f.group || '_ungrouped';
    if (!groups[g]) groups[g] = [];
    groups[g].push(f);
  }
  const result: any[] = [];
  for (const k of groupOrder) {
    if (groups[k]) {
      result.push({ key: k, label: dictGroups[k] || groupLabels[k] || k, hint: dictGroupHints[k] || "", fields: groups[k] });
      delete groups[k];
    }
  }
  // 剩余未识别的 group 和未分组字段
  for (const k of Object.keys(groups).sort()) {
    result.push({ key: k, label: k === '_ungrouped' ? t('admin.plugins.group.other') : dictGroups[k] || k, hint: dictGroupHints[k] || "", fields: groups[k] });
  }
  return result;
});

// ---- playlist-multi(参考歌单多选):歌单选项(本地 + 平台导入),打开详情弹窗时懒加载 ----
const allPlaylists = ref<any[]>([]);
const playlistOptions = computed(() =>
  allPlaylists.value.map((p: any) => ({
    value: p.id,
    label: p.sourcePlatform ? `[${p.sourcePlatform}] ${p.name}` : p.name,
  })),
);
// 已选中的歌单置顶:打开下拉第一眼就能看到当前配置选了哪些(保持已选的相对
// 顺序),其余歌单维持原有排序。按字段 key 取各自的已选集合——多个插件字段
// (今日漫游「组合来源歌单」/本地推荐「参考歌单」)共用同一个选项源。
function orderedPlaylistOptions(key: string) {
  const opts = playlistOptions.value;
  const selected = Array.isArray(editConfig[key]) ? new Set<string>(editConfig[key]) : null;
  if (!selected?.size) return opts;
  const chosen: typeof opts = [];
  const rest: typeof opts = [];
  for (const o of opts) (selected.has(o.value) ? chosen : rest).push(o);
  return [...chosen, ...rest];
}
// 歌单多选器要能选到库里「任意」歌单,且搜索框(filterable 本地过滤)要能命中全部:
// 只拉一页时后端单页上限 100,实测 761 个歌单只能看到/搜到前 100 个,其余 661 个
// 既看不到也搜不到(今日漫游「组合来源歌单」、本地推荐「参考歌单」均受影响)。
// 因此循环分页拉全量,让本地过滤的候选集 = 库里全部歌单。
//
// 翻页终止条件必须以服务端返回的 total 为准,不能靠「本页条数 < pageSize」:
// 后端对 pageSize 有硬上限(旧版 100),请求 200 会被静默截断成 100 返回,
// 按条数判断会在第一页就误判为最后一页,仍然只拿到 100 个。
const PLAYLIST_OPTION_PAGE_SIZE = 200;
// 兜底页数:后端实际每页最少 100 条,50 页可覆盖 5000 个歌单。
const PLAYLIST_OPTION_MAX_PAGES = 50;
// 每批并发页数:762 个歌单 = 8 页 × 100 条。原实现逐页串行 → 8 个 RTT 顺序等待;
// 改为每批并发 5 页,整个拉取压到 2 个 RTT 级别,同时不至于把后端连接打满。
const PLAYLIST_OPTION_BATCH = 5;

function fetchPlaylistOptionPage(page: number) {
  return api
    .get("/rest/api/v1/playlists", { params: { page, pageSize: PLAYLIST_OPTION_PAGE_SIZE } })
    .then((res: any) => ({
      items: (res.data?.items || []) as any[],
      total: typeof res.data?.total === "number" ? (res.data.total as number) : null,
    }));
}

async function loadPlaylistOptions() {
  if (allPlaylists.value.length) return;
  const byId = new Map<string, any>();
  const absorb = (items: any[]) => {
    for (const p of items) if (p?.id) byId.set(p.id, p);
  };
  try {
    let total = Number.POSITIVE_INFINITY;
    let nextPage = 1;
    // 分批并发翻页,批间串行。终止条件沿用原语义:集齐 total 条或某批一页未返回即停。
    while (nextPage <= PLAYLIST_OPTION_MAX_PAGES) {
      const last = Math.min(nextPage + PLAYLIST_OPTION_BATCH - 1, PLAYLIST_OPTION_MAX_PAGES);
      const pages: number[] = [];
      for (let p = nextPage; p <= last; p++) pages.push(p);
      // 单页失败不拖垮整批(该页记为 null,保留其余页与已拿到的部分)。
      const results = await Promise.all(
        pages.map((p) => fetchPlaylistOptionPage(p).catch(() => null)),
      );
      let gotAny = false;
      for (const r of results) {
        if (!r) continue;
        if (r.total !== null) total = r.total;
        if (r.items.length > 0) gotAny = true;
        absorb(r.items);
      }
      if (!gotAny || byId.size >= total) break;
      nextPage = last + 1;
    }
  } catch {
    // 中途失败也保留已拿到的部分,总比空列表好。
  }
  allPlaylists.value = [...byId.values()];
}

/** Whether the plugin declares the web-rotation capability (shows the purge button). */
const hasWebRotation = computed<boolean>(() =>
  (parseManifest(editing.value).capabilities || []).includes("webRotation"),
);

/** 操作模块是否显示:插件有测试连接、立即清理、立即刷新、立即清理(cleanup)等操作按钮时显示。 */
const showOperationSection = computed<boolean>(() =>
  !!editing.value && (
    isSourcePlugin(editing.value) ||
    hasWebRotation.value ||
    isRecommenderPlugin(editing.value) ||
    isCleanupPlugin(editing.value) ||
    isCoverRepairPlugin(editing.value)
  ),
);

/** 歌词/封面 provider 候选:所有已安装且声明对应能力的插件(媒体获取页下拉用),
 *  不写死插件名 —— 未来装新歌词/封面插件自动出现,零代码改动。 */
const lyricProviderPlugins = computed<any[]>(() =>
  plugins.value.filter((p) => (parseManifest(p).capabilities || []).includes("lyricProvider")),
);
const coverProviderPlugins = computed<any[]>(() =>
  plugins.value.filter((p) => (parseManifest(p).capabilities || []).includes("coverProvider")),
);
/** 歌词/封面提供方候选:沿用插件列表按 capability 过滤的结果(不新增后端端点)。
 *  label 用插件展示名;下拉候选含已禁用项,但「可用」集合只含已启用项 → 禁用项打警示标签。 */
const lyricProviderOptions = computed(() => lyricProviderPlugins.value.map((p) => ({ value: p.id, label: displayName(p) })));
const coverProviderOptions = computed(() => coverProviderPlugins.value.map((p) => ({ value: p.id, label: displayName(p) })));
const lyricProviderAvailable = computed(() => lyricProviderPlugins.value.filter((p) => p.enabled).map((p) => p.id));
const coverProviderAvailable = computed(() => coverProviderPlugins.value.filter((p) => p.enabled).map((p) => p.id));

/** 三处来源优先级列表:变更即保存(播放来源用独立端点,歌词/封面并入各自媒体设置)。 */
function onStreamPriorityChange(v: string[]) { streamSourcePriority.value = v; saveStreamSourcePriority(); }
function onLyricsPriorityChange(v: string[]) { lyricsSettings.providerPriority = v; saveMediaSettings("lyrics"); }
function onCoversPriorityChange(v: string[]) { coversSettings.providerPriority = v; saveMediaSettings("covers"); }

function isSourcePlugin(plugin: any) {
  return parseManifest(plugin).type === "source";
}

/** 推荐歌单类插件(每日推荐 / 本地推荐 / 今日漫游 / 平台榜单入库如 QQ/网易/酷狗 / 第三方推荐歌单如 ListenBrainz):支持手动刷新。 */
function isRecommenderPlugin(plugin: any): boolean {
  const caps = parseManifest(plugin).capabilities || [];
  return ["dailyPlaylist", "localPlaylist", "comboPlaylist", "recommendPlaylist", "localPlatformRecommend"].some((c) => caps.includes(c));
}

/** 歌单清理类插件:支持手动触发清理。 */
function isCleanupPlugin(plugin: any): boolean {
  return (parseManifest(plugin).capabilities || []).includes("playlistCleanup");
}

/** 歌单封面修复类插件:支持手动触发修复。 */
function isCoverRepairPlugin(plugin: any): boolean {
  return (parseManifest(plugin).capabilities || []).includes("playlistCoverRepair");
}

/** 插件是否配置了 keywords 字段(关键词搜索导入)。 */
const hasKeywordsConfig = computed(() => {
  if (!editing.value) return false;
  const m = parseManifest(editing.value);
  return (m.configSchema || []).some((f: any) => f.key === "keywords");
});

// ---- tag-input 组件支持 ----
const tagInputValue = ref('');

/** 把 editConfig 中以换行分隔的关键词字符串转为数组。 */
function getTags(key: string): string[] {
  const v = editConfig[key];
  if (!v) return [];
  return String(v).split('\n').filter((s: string) => s.trim().length > 0);
}

/** 添加一个关键词标签。 */
function addTag(key: string) {
  const val = tagInputValue.value.trim();
  if (!val) return;
  const tags = getTags(key);
  if (tags.includes(val)) {
    tagInputValue.value = '';
    return;
  }
  tags.push(val);
  editConfig[key] = tags.join('\n');
  tagInputValue.value = '';
}

/** 删除指定索引的关键词标签。 */
function removeTag(key: string, idx: number) {
  const tags = getTags(key);
  tags.splice(idx, 1);
  editConfig[key] = tags.join('\n');
}

// 手动刷新:调 /v1/recommend/refresh 传 pluginId,只重新生成「该插件自身」的歌单。
// 后端为**异步任务通道**(立即返回 started),前端轮询 GET /v1/plugins/:id/job
// 直到任务完成——不再被沙箱 15s / axios 15s 卡死。
const refreshingPlugin = ref(false);
const pluginRefreshResult = ref<{ success: boolean; message: string } | null>(null);
let pluginJobPollTimer: ReturnType<typeof setInterval> | null = null;
function stopPluginJobPoll() {
  if (pluginJobPollTimer) { clearInterval(pluginJobPollTimer); pluginJobPollTimer = null; }
}
onUnmounted(stopPluginJobPoll);

// ESPHome 6053 的密钥/测试连接**已彻底退场** —— native 直连时代每台 Sendspin 设备
// 各有一把 api.encryption.key，随 ESPHome 6053 桥整块删除（v5.1.5）；现在设备身份
// 与加密全部由 MA 的 sendspin provider 负责，本页与播放器页都没有相关入口。

async function refreshPlugin() {
  if (!editing.value || refreshingPlugin.value) return;
  const m: any = parseManifest(editing.value);
  // 用户级插件(类合/固定推荐/漫游/随机歌曲)手动刷新会重建/覆盖托管内容,先二次确认。
  if (m?.playlistPolicy === "user-scoped" || m?.id === "keyword-roam") {
    try {
      await ElMessageBox.confirm(t("admin.plugins.refreshConfirm"), t("admin.plugins.refreshNow"), {
        type: "warning",
        confirmButtonText: t("common.confirm"),
        cancelButtonText: t("common.cancel"),
      });
    } catch { return; }
  }
  // 歌单封面修复会批量改歌单封面,先二次确认(说明会先原来源重取、取不到随机兜底)。
  if (isCoverRepairPlugin(editing.value)) {
    try {
      await ElMessageBox.confirm(t("admin.plugins.coverRepairConfirm"), t("admin.plugins.coverRepairNow"), {
        type: "warning",
        confirmButtonText: t("common.confirm"),
        cancelButtonText: t("common.cancel"),
      });
    } catch { return; }
  }
  const pluginId = editing.value.id;
  refreshingPlugin.value = true;
  pluginRefreshResult.value = null;
  let done = false;
  const finish = (r: { success: boolean; message: string }) => {
    if (done) return;
    done = true;
    stopPluginJobPoll();
    pluginRefreshResult.value = r;
    refreshingPlugin.value = false;
  };
  try {
    const res = await api.post("/rest/api/v1/recommend/refresh", { pluginId, keywordOnly: true });
    const d = res.data || {};
    if (!d.success) { finish({ success: false, message: d.error || t('admin.plugins.refreshFailed') }); return; }
    if (!d.started && !d.alreadyRunning) { finish({ success: true, message: t('admin.plugins.refreshDone') }); return; }
    finish({ success: true, message: d.alreadyRunning ? t('admin.plugins.refreshRunningQueued') : t('admin.plugins.refreshRunningStarted') });
    // 轮询任务状态(每 2s,上限 6 分钟;超过则提示仍在后台运行)
    let elapsed = 0;
    const POLL_MS = 2000;
    // 歌单封面修复需逐个查原来源(数千个歌单),轮询上限放宽到 30 分钟;其余插件维持 6 分钟。
    const MAX_POLL_MS = isCoverRepairPlugin(editing.value) ? 1800000 : 360000;
    const poll = async () => {
      try {
        const st = await api.get(`/rest/api/v1/plugins/${pluginId}/job`, { timeout: 10000 });
        const job = st.data?.job;
        if (job?.status === "ok") {
          finish({ success: true, message: job.summary ? String(job.summary) : t('admin.plugins.refreshDone') });
        } else if (job?.status === "error") {
          const err = job.sandboxCode
            ? `[${job.sandboxCode}] ${String(job.error || t('admin.plugins.refreshFailed'))}${job.hint ? t('admin.plugins.periodDot') + String(job.hint) : ""}`
            : String(job.error || t('admin.plugins.refreshFailed'));
          finish({ success: false, message: err });
        } else if (elapsed >= MAX_POLL_MS) {
          finish({ success: true, message: t('admin.plugins.refreshStillRunning') });
        }
      } catch { /* 单次轮询失败忽略,下一轮再试 */ }
    };
    pluginJobPollTimer = setInterval(() => { elapsed += POLL_MS; poll().catch(() => {}); }, POLL_MS);
  } catch (e: any) {
    finish({ success: false, message: formatApiError(e, t('admin.plugins.refreshFailed')) });
  }
}

/** Manifest display name, falling back to the stored row name (= plugin id).
 *  若 manifest 声明了 i18n 字典,按当前界面语言取本地化名字。 */
function displayName(plugin: any): string {
  const name = parseManifest(plugin).name || plugin?.name || "";
  return localName(parseManifest(plugin), name);
}

/** Manifest 简介文案(按字典本地化,未覆盖回退默认)。 */
function displayDesc(plugin: any): string {
  return localDesc(parseManifest(plugin), parseManifest(plugin).description || plugin?.description || "");
}

/** core 内置行为插件(同曲多源组 / 播放优选等):列表状态开关 = 总开关(整体启停,
 *  关 = 不再归组 / 不再优选),配置弹窗 configSchema = 功能子开关,两层叠加控制。 */
function isCore(plugin: any): boolean {
  return parseManifest(plugin).type === "core";
}

function hasConfig(plugin: any): boolean {
  return (parseManifest(plugin).configSchema || []).length > 0;
}

// 详情弹窗:处理逻辑(markdown)与配置可保存性(文档按插件 i18n 字典本地化,缺省回退默认)
const docMarkdown = computed(() => {
  const md = localDoc(parseManifest(editing.value), parseManifest(editing.value).documentation || "");
  return md ? renderMarkdown(md) : "";
});
const canSaveConfig = computed(() => !!editing.value && editing.value.installed !== false);

// Plugin taxonomy — labels only. The backend decides what each type can do via
// manifest capabilities; the UI just renders whatever it declares.
const TYPE_LABELS: Record<string, string> = {
  source: t('admin.plugins.type.source'),
  importer: t('admin.plugins.type.importer'),
  recommender: t('admin.plugins.type.recommender'),
  sync: t('admin.plugins.type.sync'),
  lyrics: t('admin.plugins.type.lyrics'),
  cover: t('admin.plugins.type.cover'),
  metadata: t('admin.plugins.type.metadata'),
  renderer: t('admin.plugins.type.renderer'),
  scrobbler: t('admin.plugins.type.scrobbler'),
  core: t('admin.plugins.type.core'),
  playerPage: t('admin.plugins.type.playerPage'),
};
const TYPE_COLORS: Record<string, string> = {
  source: "primary",
  importer: "success",
  recommender: "warning",
  sync: "info",
  lyrics: "danger",
  cover: "danger",
  renderer: "info",
  scrobbler: "info",
  core: "warning",
  playerPage: "info",
};
const CAP_LABELS: Record<string, string> = {
  search: t('admin.plugins.cap.search'),
  playlistSearch: t('admin.plugins.cap.playlistSearch'),
  songSearch: t('admin.plugins.cap.songSearch'),
  artistSearch: t('admin.plugins.cap.artistSearch'),
  albumSearch: t('admin.plugins.cap.albumSearch'),
  recommend: t('admin.plugins.cap.recommend'),
  playlistSongs: t('admin.plugins.cap.playlistSongs'),
  stream: t('admin.plugins.cap.stream'),
  lyrics: t('admin.plugins.cap.lyrics'),
  webRotation: t('admin.plugins.cap.webRotation'),
  playlistImport: t('admin.plugins.cap.playlistImport'),
  playlistFile: t('admin.plugins.cap.playlistFile'),
  dailyPlaylist: t('admin.plugins.cap.dailyPlaylist'),
  localPlaylist: t('admin.plugins.cap.localPlaylist'),
  comboPlaylist: t('admin.plugins.cap.comboPlaylist'),
  recommendPlaylist: t('admin.plugins.cap.recommendPlaylist'),
  localPlatformRecommend: t('admin.plugins.cap.localPlatformRecommend'),
  playlistSync: t('admin.plugins.cap.playlistSync'),
  autoMatch: t('admin.plugins.cap.autoMatch'),
  playlistCleanup: t('admin.plugins.cap.playlistCleanup'),
  playlistCoverRepair: t('admin.plugins.cap.playlistCoverRepair'),
  lyricProvider: t('admin.plugins.cap.lyricProvider'),
  coverProvider: t('admin.plugins.cap.coverProvider'),
  metadataProvider: t('admin.plugins.cap.metadataProvider'),
  renderer: t('admin.plugins.cap.renderer'),
  scrobbler: t('admin.plugins.cap.scrobbler'),
  songGroup: t('admin.plugins.cap.songGroup'),
  playPreference: t('admin.plugins.cap.playPreference'),
  artistInfo: t('admin.plugins.cap.artistInfo'),
  importGate: t('admin.plugins.cap.importGate'),
  streamFallback: t('admin.plugins.cap.streamFallback'),
  preProbe: t('admin.plugins.cap.preProbe'),
  contentJudge: t('admin.plugins.cap.contentJudge'),
  playerPage: t('admin.plugins.cap.playerPage'),
};
const PERM_LABELS: Record<string, string> = {
  log: t('admin.plugins.perm.log'),
  storage: t('admin.plugins.perm.storage'),
  net: t('admin.plugins.perm.net'),
  command: t('admin.plugins.perm.command'),
  fs: t('admin.plugins.perm.fs'),
  "fs:music": t('admin.plugins.perm.fsMusic'),
  "fs:external": t('admin.plugins.perm.fsExternal'),
  "songs:read": t('admin.plugins.perm.songsRead'),
  "songs:write": t('admin.plugins.perm.songsWrite'),
  "playlists:read": t('admin.plugins.perm.playlistsRead'),
  "playlists:write": t('admin.plugins.perm.playlistsWrite'),
  "inter-plugin": t('admin.plugins.perm.interPlugin'),
};

// 能力 → 处理逻辑说明(详情页在插件未提供 documentation 时按能力自动生成)
const CAP_DOCS: Record<string, string> = {
  search: t('admin.plugins.capDoc.search'),
  playlistSearch: t('admin.plugins.capDoc.playlistSearch'),
  songSearch: t('admin.plugins.capDoc.songSearch'),
  artistSearch: t('admin.plugins.capDoc.artistSearch'),
  albumSearch: t('admin.plugins.capDoc.albumSearch'),
  recommend: t('admin.plugins.capDoc.recommend'),
  playlistSongs: t('admin.plugins.capDoc.playlistSongs'),
  stream: t('admin.plugins.capDoc.stream'),
  lyrics: t('admin.plugins.capDoc.lyrics'),
  webRotation: t('admin.plugins.capDoc.webRotation'),
  playlistImport: t('admin.plugins.capDoc.playlistImport'),
  playlistFile: t('admin.plugins.capDoc.playlistFile'),
  dailyPlaylist: t('admin.plugins.capDoc.dailyPlaylist'),
  localPlaylist: t('admin.plugins.capDoc.localPlaylist'),
  comboPlaylist: t('admin.plugins.capDoc.comboPlaylist'),
  recommendPlaylist: t('admin.plugins.capDoc.recommendPlaylist'),
  localPlatformRecommend: t('admin.plugins.capDoc.localPlatformRecommend'),
  playlistSync: t('admin.plugins.capDoc.playlistSync'),
  autoMatch: t('admin.plugins.capDoc.autoMatch'),
  playlistCleanup: t('admin.plugins.capDoc.playlistCleanup'),
  playlistCoverRepair: t('admin.plugins.capDoc.playlistCoverRepair'),
  lyricProvider: t('admin.plugins.capDoc.lyricProvider'),
  coverProvider: t('admin.plugins.capDoc.coverProvider'),
  metadataProvider: t('admin.plugins.capDoc.metadataProvider'),
  renderer: t('admin.plugins.capDoc.renderer'),
  scrobbler: t('admin.plugins.capDoc.scrobbler'),
  songGroup: t('admin.plugins.capDoc.songGroup'),
  playPreference: t('admin.plugins.capDoc.playPreference'),
  artistInfo: t('admin.plugins.capDoc.artistInfo'),
  importGate: t('admin.plugins.capDoc.importGate'),
  streamFallback: t('admin.plugins.capDoc.streamFallback'),
  preProbe: t('admin.plugins.capDoc.preProbe'),
  contentJudge: t('admin.plugins.capDoc.contentJudge'),
  playerPage: t('admin.plugins.capDoc.playerPage'),
};

// 极简 markdown 渲染（文档为受控内容,先转义再套标签,防 XSS）
function renderMarkdown(md: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let html = esc(md);
  html = html.replace(/^```\n?([\s\S]*?)```$/gm, (_m, c) => `<pre class="md-code">${c}</pre>`);
  html = html.replace(/^### (.+)$/gm, "<h3>$1</h3>");
  html = html.replace(/^## (.+)$/gm, "<h2>$1</h2>");
  html = html.replace(/^\s*[-*] (.+)$/gm, "<li>$1</li>");
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  const out: string[] = [];
  let listOpen = false;
  for (const line of html.split("\n")) {
    if (line.startsWith("<li>")) {
      if (!listOpen) { out.push("<ul>"); listOpen = true; }
      out.push(line);
    } else {
      if (listOpen) { out.push("</ul>"); listOpen = false; }
      if (line.trim()) out.push(`<p>${line}</p>`);
    }
  }
  if (listOpen) out.push("</ul>");
  return out.join("\n");
}

function capDoc(cap: string): string {
  return t(CAP_DOCS[cap] || 'admin.plugins.capDoc.fallback');
}

function typeLabel(plugin: any): string {
  const ty = parseManifest(plugin).type;
  return t(TYPE_LABELS[ty] || ty || 'admin.plugins.typeUnknown');
}

function typeTagColor(plugin: any): any {
  return TYPE_COLORS[parseManifest(plugin).type] || "info";
}

function capabilityList(plugin: any): string[] {
  return parseManifest(plugin).capabilities || [];
}

function permissionList(plugin: any): string[] {
  return parseManifest(plugin).permissions || [];
}

/** 平台标签:优先 manifest.platformLabels 的中文名,缺省回退 slug。 */
function platformList(plugin: any): { slug: string; label: string }[] {
  const m = parseManifest(plugin);
  const slugs: string[] = Array.isArray(m.platforms) ? m.platforms : [];
  const labels: Record<string, string> = m.platformLabels || {};
  return slugs.map((s) => ({ slug: s, label: labels[s] || s }));
}

function capLabel(cap: string): string {
  return t(CAP_LABELS[cap] || cap);
}

function permLabel(perm: string): string {
  return t(PERM_LABELS[perm] || perm);
}

// Health status -> tag color / label.
function healthType(id: string): any {
  const s = healthMap.value[id]?.status;
  if (s === "green") return "success";
  if (s === "yellow") return "warning";
  if (s === "red" || s === "down") return "danger";
  return "info";
}
function healthLabel(id: string): string {
  const s: string = healthMap.value[id]?.status || "none";
  const key: Record<string, string> = {
    green: 'admin.plugins.health.green',
    yellow: 'admin.plugins.health.yellow',
    red: 'admin.plugins.health.red',
    down: 'admin.plugins.health.down',
    unknown: 'admin.plugins.health.unknown',
    none: 'admin.plugins.health.none',
  };
  return t(key[s] || 'admin.plugins.health.none');
}

const TYPE_HINTS: Record<string, string> = {
  source: t('admin.plugins.typeHint.source'),
  importer: t('admin.plugins.typeHint.importer'),
  recommender: t('admin.plugins.typeHint.recommender'),
  sync: t('admin.plugins.typeHint.sync'),
  lyrics: t('admin.plugins.typeHint.lyrics'),
  cover: t('admin.plugins.typeHint.cover'),
  renderer: t('admin.plugins.typeHint.renderer'),
  scrobbler: t('admin.plugins.typeHint.scrobbler'),
  core: t('admin.plugins.typeHint.core'),
};

function pluginHint(plugin: any): string {
  const m = parseManifest(plugin);
  const extra = hasConfig(plugin) ? "" : t('admin.plugins.noConfigHint');
  return [localDesc(m, m.description || ""), TYPE_HINTS[m.type], extra].filter(Boolean).join(" ");
}

function providerId(plugin: any): string {
  return parseManifest(plugin).id || "";
}

/** 配置项下方的「获取链接」:渲染为可点击外链,支持 ${fieldKey} 插值当前配置值。
 *  例:sessionKey 的 link.url = "https://last.fm/api/auth?api_key=${apiKey}"
 *  → 自动把用户已填的 apiKey 拼进去,点开即是带 Key 的授权页。 */
function resolvedLinks(f: any): { text: string; url: string }[] {
  const out: { text: string; url: string }[] = [];
  for (const lk of f.links || []) {
    const raw = typeof lk.url === "string" ? lk.url : "";
    const url = raw.replace(/\$\{(\w+)\}/g, (_m: string, k: string) => {
      const v = editConfig[k];
      return v === undefined || v === null ? "" : encodeURIComponent(String(v));
    });
    out.push({ text: lk.text || url, url });
  }
  return out;
}

async function loadPlugins() {
  loading.value = true;
  try {
    const res = await api.get("/rest/api/v1/plugins");
    plugins.value = (res.data || []).map((p: any) => ({ ...p, manifest: p.manifest, config: p.config }));
  } catch {
    plugins.value = [];
  } finally {
    loading.value = false;
  }
}

async function loadHealth() {
  try {
    const res = await api.get("/rest/api/v1/plugins/health");
    const map: Record<string, any> = {};
    for (const h of res.data?.health || []) map[h.pluginId] = h;
    healthMap.value = map;
  } catch {
    healthMap.value = {};
  }
}

async function togglePlugin(plugin: any) {
  await api.put(`/rest/api/v1/plugins/${plugin.id}/toggle`);
  ElMessage.success(t('common.updated'));
  loadHealth();
  invalidateProvidersCache();
}

/** 简单 semver 比较:<0 表示 a<b,=0 相等,>0 表示 a>b。 */
function verCmp(a: string, b: string): number {
  const pa = String(a).split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(".").map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const da = pa[i] || 0, db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** 已安装且市场版本比本地更高 → 显示「更新」按钮(覆盖安装即升级)。 */
function isUpdatable(row: any): boolean {
  return !!row.installed && !!row.installedVersion && verCmp(row.version, row.installedVersion) > 0;
}

/** 来源 host(如 raw.githubusercontent.com),用于区分同一插件的不同源头。 */
function sourceHost(url: string): string {
  try { return new URL(url).host; } catch { return url || "—"; }
}

/** 来源标识:github / gitee / 其他 host。 */
function sourceLabel(url: string): string {
  if (!url) return "";
  if (url.includes("gitee.com")) return "gitee";
  if (url.includes("github.com") || url.includes("githubusercontent.com")) return "github";
  return sourceHost(url);
}

/** 安装按钮的加载键:同 id 不同来源也要能独立显示 loading。 */
function installKey(row: any): string {
  return `${row.id}@${row.sourceUrl || "builtin"}`;
}

/** 删除外置插件(确认后调 DELETE /v1/plugins/:id)。 */
async function confirmDelete(row: any) {
  try {
    await ElMessageBox.confirm(
      t('admin.plugins.deleteConfirm', { name: displayName(row) }),
      t('admin.plugins.deleteTitle'),
      { type: "warning", confirmButtonText: t('common.delete'), cancelButtonText: t('common.cancel') },
    );
  } catch {
    return; // 用户取消
  }
  try {
    await api.delete(`/rest/api/v1/plugins/${row.id}`);
    ElMessage.success(t('common.deleted'));
    loadPlugins();
    loadHealth();
    loadMarketplace();
    invalidateProvidersCache();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('common.deleteFailed'));
  }
}

function editPlugin(plugin: any) {
  editing.value = plugin;
  const cfg = parseConfig(plugin);
  const schema = parseManifest(plugin).configSchema || [];
  for (const key of Object.keys(editConfig)) delete editConfig[key];
  for (const f of schema) {
    let v = cfg[f.key];
    if (v === undefined) v = f.default;
    if (v === undefined) {
      if (f.type === "multiselect" || f.type === "multi-select" || f.type === "select" || f.type === "playlist-multi" || f.type === "text-list") v = [];
      else if (f.type === "switch") v = false;
      else if (f.type === "number") v = 0;
      else v = "";
    }
    // 数组型默认值(如 candidate-list 的预填榜单)深拷贝,避免编辑行时污染 manifest 默认对象。
    if (Array.isArray(v)) v = JSON.parse(JSON.stringify(v));
    // number 字段按 manifest 声明的 min/max 归一(兼容旧库已存的越界值,如历史 concurrency=1)。
    if (f.type === "number" && typeof v === "number" && Number.isFinite(v)) {
      if (typeof f.min === "number" && v < f.min) v = f.min;
      if (typeof f.max === "number" && v > f.max) v = f.max;
    }
    editConfig[f.key] = v;
  }
  // 有 playlist-multi 字段时懒加载歌单选项(本地 + 平台导入)
  if (schema.some((f: any) => f.type === "playlist-multi")) loadPlaylistOptions();
  testResult.value = null;
  showConfigDialog.value = true;
}

// candidate-list:新增一行空白榜单(默认网易云)
function addCandidate(key: string) {
  if (!Array.isArray(editConfig[key])) editConfig[key] = [];
  editConfig[key].push({ platform: "netease", url: "", name: "" });
}

// candidate-list:删除指定行(至少保留 1 个,由按钮 disabled 兜底)
function removeCandidate(key: string, idx: number) {
  const arr = editConfig[key];
  if (Array.isArray(arr) && arr.length > 1) arr.splice(idx, 1);
}

// text-list:新增一行空字符串(如 lx-source 音源列表,一行一个音源)
function addTextRow(key: string) {
  if (!Array.isArray(editConfig[key])) editConfig[key] = [];
  editConfig[key].push("");
}

// text-list:删除指定行(允许删到空,插件侧判空并显式报错)
function removeTextRow(key: string, idx: number) {
  const arr = editConfig[key];
  if (Array.isArray(arr)) arr.splice(idx, 1);
}

// text-list:上移/下移一行(数组顺序即插件配置顺序,如类合歌单的首页/风格页显示顺序)
function moveTextRow(key: string, idx: number, delta: number) {
  const arr = editConfig[key];
  if (!Array.isArray(arr)) return;
  const target = idx + delta;
  if (target < 0 || target >= arr.length) return;
  const [item] = arr.splice(idx, 1);
  arr.splice(target, 0, item);
}

// text-list:把字段 default 深拷贝回填表单(只改表单,点「保存配置」后才真正生效)
function resetTextListDefault(f: any) {
  const d = f?.default;
  editConfig[f.key] = Array.isArray(d) ? JSON.parse(JSON.stringify(d)) : [];
}

// ---- 扫码登录弹窗(configSchema type:"action" 字段触发;零 QR 编码逻辑) ----
const qrDialogVisible = ref(false);
const qrPluginId = ref("");
const qrMethod = ref("");
const qrTitle = ref("");
// v4.3.2:action 字段的静态附加参数(manifest args,如 {platform:"qq"})——
// 与 sessionKey 合并后随 start/poll/cancel 全程透传,两平台独立绑定入口靠它区分。
const qrParams = ref<Record<string, unknown> | null>(null);
function openQrAction(f: any) {
  if (!editing.value) return;
  qrPluginId.value = String(editing.value.id ?? "");
  qrMethod.value = String(f.action || f.key || "");
  qrTitle.value = String(f.label || f.action || f.key || "");
  qrParams.value = f.args && typeof f.args === "object" ? { ...f.args } : null;
  qrDialogVisible.value = true;
}

// ---- 绑定状态常驻块(v4.3.2):qrLogin 能力插件打开配置时调 status 方法直显 ----
const qrStatus = ref<any>(null);
const qrStatusFailed = ref(false);
const qrStatusBlockVisible = computed(() => {
  if (!editing.value) return false;
  const m = parseManifest(editing.value);
  return (m.capabilities || []).includes("qrLogin") && configFields.value.some((f: any) => f.type === "action");
});
const qrStatusRows = computed(() => {
  const st = qrStatus.value;
  const plats = st && st.platforms && typeof st.platforms === "object" ? st.platforms : {};
  const rows: Array<{ platform: string; text: string; avatarUrl: string; invalid: boolean }> = [];
  for (const key of Object.keys(plats)) {
    const p = plats[key] || {};
    const name = String(p.label || key);
    if (!p.bound) {
      rows.push({ platform: key, text: `${name}：${t('admin.plugins.qrStatusUnbound')}`, avatarUrl: "", invalid: false });
      continue;
    }
    const suffix = p.valid === true ? t('admin.plugins.qrStatusValid') : p.valid === false ? t('admin.plugins.qrStatusInvalid') : t('admin.plugins.qrStatusUnknown');
    rows.push({
      platform: key,
      text: `${name}：${t('admin.plugins.qrStatusBound', { name: p.nickname || '-' })}（${suffix}）`,
      avatarUrl: String(p.avatarUrl || ""),
      invalid: p.valid === false,
    });
  }
  return rows;
});
/** 弹窗平台下拉选项:status 结果 platforms 下发({value,label});status 未就绪时
 *  为空数组 → 弹窗不渲染下拉(退化为基础单平台出码)。 */
const qrPlatformOptions = computed(() => {
  const st = qrStatus.value;
  const plats = st && st.platforms && typeof st.platforms === "object" ? st.platforms : {};
  return Object.keys(plats).map((k) => ({ value: k, label: String(plats[k]?.label || k) }));
});
async function loadQrStatus(): Promise<void> {
  if (!qrStatusBlockVisible.value || !editing.value) return;
  qrStatusFailed.value = false;
  qrStatus.value = null;
  try {
    const res = await api.post(`/rest/api/v1/plugins/${editing.value.id}/action`, { method: "status", params: {} });
    const data = res?.data ?? {};
    const st = data?.result ?? data;
    if (st && st.platforms && typeof st.platforms === "object") qrStatus.value = st;
    else qrStatusFailed.value = true;
  } catch {
    qrStatusFailed.value = true; // status 失败静默显示「状态未知」
  }
}
// ---- 运行时信息常驻块:manifest.runtimeInfo=true 的插件打开配置时拉只读状态 ----
// 数据来自 GET /v1/plugins/:id/runtime(插件 runtimeInfo() 的返回值)。
// 只看 manifest 字段,不写死插件 id(守卫 check-frontend-plugins 规则1)。
const runtimeInfo = ref<Record<string, string | number | boolean> | null>(null);
const runtimeFailed = ref(false);
const runtimeLoading = ref(false);
const runtimeBlockVisible = computed(() => {
  if (!editing.value) return false;
  const m = parseManifest(editing.value);
  return !!m.runtimeInfo;
});
const runtimeRows = computed(() => {
  const info = runtimeInfo.value;
  if (!info || typeof info !== "object") return [] as Array<{ key: string; value: string }>;
  const SKIP = new Set(["success"]);
  return Object.entries(info)
    .filter(([k]) => !SKIP.has(k))
    .map(([key, value]) => ({ key, value: String(value) }));
});
async function loadRuntimeInfo(): Promise<void> {
  if (!runtimeBlockVisible.value || !editing.value) return;
  runtimeLoading.value = true;
  runtimeFailed.value = false;
  try {
    const res = await api.get(`/rest/api/v1/plugins/${editing.value.id}/runtime`);
    const data = res?.data ?? {};
    const info = data?.info ?? data;
    runtimeInfo.value = info && typeof info === "object" ? info : {};
  } catch {
    runtimeFailed.value = true;
  } finally {
    runtimeLoading.value = false;
  }
}
watch(showConfigDialog, (v) => {
  if (v) {
    void loadQrStatus();
    void loadRuntimeInfo();
  }
});
// 订阅解析回显(v5.1.15):打开配置自动拉取 subscription() 结果,逐行显示可用性与错误
const subscriptionEcho = ref<any[]>([]);
const subscriptionEchoLoading = ref(false);
const subscriptionEchoFailed = ref(false);
const subscriptionEchoMessage = ref("");
const subscriptionEchoVisible = computed(() => configFields.value.some((f: any) => f.key === "subscriptionUrl"));
// v5.1.16: 默认展示订阅解析到的全部音源(可用在前),「仅看可用」只做筛选,不改变总数
const subscriptionOnlyUsable = ref(false);
const subscriptionEchoRows = computed(() => {
  const rows = subscriptionOnlyUsable.value
    ? subscriptionEcho.value.filter((r: any) => r.usable)
    : subscriptionEcho.value;
  return [...rows].sort((a: any, b: any) => {
    if (a.usable !== b.usable) return a.usable ? -1 : 1;
    return String(a.name || "").localeCompare(String(b.name || ""));
  });
});
const subscriptionEchoSummary = computed(() => {
  const total = subscriptionEcho.value.length;
  const usable = subscriptionEcho.value.filter((r: any) => r.usable).length;
  return t('admin.plugins.subscriptionEchoSummary', { total, usable });
});
async function loadSubscriptionEcho() {
  if (!subscriptionEchoVisible.value || !editing.value) return;
  subscriptionEchoLoading.value = true;
  subscriptionEchoFailed.value = false;
  subscriptionEcho.value = [];
  subscriptionEchoMessage.value = "";
  try {
    const res = await api.get(`/rest/api/v1/plugins/${editing.value.id}/subscription`);
    const data: any = res?.data ?? {};
    if (!data.success) throw new Error(data.error || data.message || t('admin.plugins.subscriptionParseFailed'));
    subscriptionEcho.value = (data.result?.rows || []).map((r: any) => ({
      name: r.name || "-",
      url: r.url || "",
      usable: r.usable === true,
      version: r.version || "",
      error: r.error || "",
    }));
    subscriptionEchoMessage.value = data.result?.message || "";
  } catch {
    subscriptionEchoFailed.value = true;
  } finally {
    subscriptionEchoLoading.value = false;
  }
}
watch(showConfigDialog, (v) => { if (v) void loadSubscriptionEcho(); });


async function testSource() {
  if (!editing.value) return;
  testing.value = true;
  testResult.value = null;
  try {
    await saveConfig({ silent: true });
    const res = await api.post(`/rest/api/v1/online/${providerId(editing.value)}/test`, {});
    testResult.value = { success: res.data.success, message: res.data.message || res.data.error || t('admin.plugins.unknownResult') };
  } catch (e: any) {
    testResult.value = { success: false, message: e?.response?.data?.error || e.message || t('admin.plugins.connectionFailed') };
  } finally {
    testing.value = false;
  }
}

/** 恢复默认配置:从插件 manifest.configSchema.default 重建,让新版内置默认值生效
 *  (外置插件升级只同步 manifest/version,不覆盖用户 config)。破坏性操作先确认。 */
async function resetConfig() {
  if (!editing.value) return;
  try {
    await ElMessageBox.confirm(
      t('admin.plugins.resetConfigConfirm'),
      t('admin.plugins.resetConfig'),
      { type: 'warning', confirmButtonText: t('common.confirm'), cancelButtonText: t('common.cancel') },
    );
  } catch { return; }
  resetting.value = true;
  try {
    await api.put(`/rest/api/v1/plugins/${editing.value.id}/reset-config`);
    ElMessage.success(t('admin.plugins.resetConfigDone'));
    showConfigDialog.value = false;
    loadPlugins();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('admin.plugins.resetConfigFailed'));
  } finally {
    resetting.value = false;
  }
}

async function saveConfig(opts?: { silent?: boolean }) {
  if (!editing.value) return;
  saving.value = true;
  try {
    const cfg: any = {};
    for (const f of configFields.value) {
      let v = editConfig[f.key];
      // candidate-list:清洗空行 + 至少保留 1 个有效榜单,与后端 cleanCandidates 对齐。
      if (f.type === "candidate-list") {
        const arr = Array.isArray(v) ? v : [];
        const cleaned = arr
          .filter((c: any) => c && c.url && String(c.url).trim() && c.platform)
          .map((c: any) => ({
            platform: c.platform,
            url: String(c.url).trim(),
            name: (c.name || "").trim() || undefined,
          }));
        if (cleaned.length === 0) {
          ElMessage.error(t('admin.plugins.candidateRequired'));
          saving.value = false;
          return;
        }
        v = cleaned;
      }
      // text-list:清洗空行后提交(全空允许,插件侧判空并显式报「未配置音源」)。
      if (f.type === "text-list") {
        v = (Array.isArray(v) ? v : []).map((r: any) => String(r ?? "").trim()).filter(Boolean);
      }
      cfg[f.key] = v;
    }
    await api.put(`/rest/api/v1/plugins/${editing.value.id}`, { config: cfg });
    if (!opts?.silent) {
      ElMessage.success(t('common.saveSuccess'));
      showConfigDialog.value = false;
      loadPlugins();
    }
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('common.saveFailed'));
  } finally {
    saving.value = false;
  }
}

async function addPlugin() {
  if (!newPlugin.name) {
    ElMessage.warning(t('admin.plugins.nameRequired'));
    return;
  }
  await api.post("/rest/api/v1/plugins", newPlugin);
  showAddDialog.value = false;
  newPlugin.name = "";
  newPlugin.description = "";
  ElMessage.success(t('common.addSuccess'));
  loadPlugins();
}

async function purgeWebSongs() {
  if (!editing.value) return;
  purging.value = true;
  try {
    await saveConfig({ silent: true });
    const res = await api.post(`/rest/api/v1/online/${providerId(editing.value)}/purge-web-songs`, {});
    if (res.data.success) {
      if (res.data.mode === "rotate") {
        ElMessage.success(t('admin.plugins.purgeDone', { songs: res.data.purged, covers: res.data.covers }));
      } else {
        ElMessage.info(t('admin.plugins.purgeSkipNoExpiry'));
      }
    } else {
      ElMessage.warning(res.data.error || t('admin.plugins.purgeFailed'));
    }
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || e.message || t('admin.plugins.purgeFailed'));
  } finally {
    purging.value = false;
  }
}

// ---- 歌词/封面按需获取设置 + 批量补全 ----
async function loadMediaSettings() {
  try {
    const l = await api.get("/rest/api/v1/lyrics/settings");
    if (l.data) {
      Object.assign(lyricsSettings, l.data);
      // 兼容旧后端(无 providerPriority 字段):旧 providerId 视作列表首项。
      if (!Array.isArray(lyricsSettings.providerPriority)) {
        lyricsSettings.providerPriority = l.data.providerId ? [l.data.providerId] : [];
      }
    }
    const c = await api.get("/rest/api/v1/covers/settings");
    if (c.data) {
      Object.assign(coversSettings, c.data);
      if (!Array.isArray(coversSettings.providerPriority)) {
        coversSettings.providerPriority = c.data.providerId ? [c.data.providerId] : [];
      }
    }
    // 播放来源优先级:与歌词/封面同一批次加载。
    const p = await api.get("/rest/api/v1/playback-sources/settings");
    if (Array.isArray(p.data?.priority)) streamSourcePriority.value = p.data.priority;
    if (Array.isArray(p.data?.available)) availableStreamSources.value = p.data.available;
    // 整曲缓冲/预取候选超时(2026-12-23):与媒体获取设置同批次加载。
    await loadBufferSettings();
    // 起播 TTFB 探针开关(默认关):与预取参数同一批次加载,附带运行快照。
    await loadProbeSettings();
  } catch { /* 后端旧版本无此端点时保持默认 */ }
}

async function saveMediaSettings(kind: "lyrics" | "covers"): Promise<boolean> {
  const s = kind === "lyrics" ? lyricsSettings : coversSettings;
  try {
    // providerPriority 为真源;providerId 同步为列表首项(后端也会据此覆写),兼容旧消费方。
    await api.put(`/rest/api/v1/${kind}/settings`, {
      providerPriority: s.providerPriority,
      providerId: s.providerPriority[0] ?? "",
      onDemand: s.onDemand,
      persist: s.persist,
    });
    return true;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('admin.plugins.mediaSaveFailed'));
    return false;
  }
}

async function saveStreamSourcePriority(): Promise<boolean> {
  savingStreamPriority.value = true;
  try {
    await api.put("/rest/api/v1/playback-sources/settings", { priority: streamSourcePriority.value });
    return true;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('admin.plugins.streamSourceSaveFailed'));
    return false;
  } finally {
    savingStreamPriority.value = false;
  }
}

/** 整曲缓冲/预取候选超时加载(后端旧版本无此端点时保持默认值)。 */
async function loadBufferSettings(): Promise<void> {
  try {
    const r = await api.get("/rest/api/v1/playback-sources/buffer-settings");
    if (r.data?.settings) Object.assign(bufferSettings, r.data.settings);
  } catch { /* 旧版本无此端点:保持默认 15/25/10/25/120 */ }
}

/** 整曲缓冲/预取候选超时保存(合并语义;后端 clamp 后返回生效值)。 */
async function saveBufferSettings(): Promise<boolean> {
  try {
    const r = await api.put("/rest/api/v1/playback-sources/buffer-settings", { ...bufferSettings });
    if (r.data?.settings) Object.assign(bufferSettings, r.data.settings);
    return true;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('admin.plugins.mediaSaveFailed'));
    return false;
  }
}

/** 探针设置加载(自带 try/catch:后端旧版本无此端点时保持默认「关」)。 */
async function loadProbeSettings(): Promise<void> {
  try {
    const r = await api.get("/rest/api/v1/playback-sources/probe-settings");
    if (r.data) {
      probeSettings.enabled = !!r.data.enabled;
      probeSettings.songId = r.data.songId || "";
      probeSnapshot.value = r.data.snapshot || null;
    }
  } catch { /* 旧版本无此端点:保持默认(关、无歌) */ }
}

/** 探针设置保存(PUT 合并语义;返回体带最新快照,直接刷新状态行)。 */
async function saveProbeSettings(): Promise<boolean> {
  savingProbe.value = true;
  try {
    const r = await api.put("/rest/api/v1/playback-sources/probe-settings", { ...probeSettings });
    if (r.data) {
      probeSettings.enabled = !!r.data.enabled;
      probeSettings.songId = r.data.songId || "";
      probeSnapshot.value = r.data.snapshot || null;
    }
    return true;
  } catch (e: any) {
    ElMessage.error(formatApiError(e, t('admin.plugins.probeSaveFailed')));
    return false;
  } finally {
    savingProbe.value = false;
  }
}

/** 开关切换:开启前必须已钉死歌曲(后端同样拒绝,双保险;失败回弹开关)。 */
async function onProbeToggle(val: boolean | string | number): Promise<void> {
  const on = val === true; // el-switch 的 change 入参类型是 string|number|boolean
  if (on && !probeSettings.songId) {
    ElMessage.warning(t('admin.plugins.probeSongRequired'));
    probeSettings.enabled = false;
    return;
  }
  const ok = await saveProbeSettings();
  if (!ok) probeSettings.enabled = !on; // 保存失败 ⇒ 回弹,UI 与后端一致
}

function openProbeSongPicker(): void {
  probeSongDialog.value = true;
  probeSongPage.value = 1;
  void loadProbeSongs();
}

async function loadProbeSongs(): Promise<void> {
  try {
    const r = await api.get("/rest/api/v1/songs", {
      params: { page: probeSongPage.value, pageSize: 20, query: probeSongQuery.value },
    });
    probeSongs.value = r.data?.items || [];
    probeSongsTotal.value = r.data?.total || 0;
  } catch {
    probeSongs.value = [];
    probeSongsTotal.value = 0;
  }
}

function onProbeSongPage(p: number): void {
  probeSongPage.value = p;
  void loadProbeSongs();
}

/** 点行即选:带歌保存。开启态下后端会立即探一次(不必等下一个整点 tick)。 */
async function onPickProbeSong(row: any): Promise<void> {
  if (!row?.id) return;
  probeSettings.songId = row.id;
  probeSongDialog.value = false;
  await saveProbeSettings();
}

/** 一次性保存「歌词获取」+「封面获取」+「播放来源优先级」+「整曲缓冲/预取候选超时」。 */
async function saveAllMedia() {
  savingMedia.value = true;
  const [a, b, c, d] = await Promise.all([
    saveMediaSettings("lyrics"),
    saveMediaSettings("covers"),
    saveStreamSourcePriority(),
    saveBufferSettings(),
  ]);
  savingMedia.value = false;
  if (a && b && c && d) ElMessage.success(t('admin.plugins.mediaSaved'));
}

async function startBackfill(kind: "lyrics" | "covers") {
  const st = kind === "lyrics" ? lyricsBackfill : coversBackfill;
  if (st.running) return;
  try {
    const res = await api.post(`/rest/api/v1/${kind}/backfill`);
    if (res.data.running) {
      st.running = true;
      if (res.data.total !== undefined) st.total = res.data.total;
      ElMessage.success(t('admin.plugins.backfillStarted', { total: st.total, kind: kind === "lyrics" ? t('admin.plugins.kindLyrics') : t('admin.plugins.kindCovers') }));
      pollBackfill(kind);
    } else if (res.data.accepted === false && res.data.error) {
      ElMessage.error(res.data.error);
    }
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('admin.plugins.backfillStartFailed'));
  }
}

function pollBackfill(kind: "lyrics" | "covers") {
  const st = kind === "lyrics" ? lyricsBackfill : coversBackfill;
  const timer = window.setInterval(async () => {
    try {
      const res = await api.get(`/rest/api/v1/${kind}/backfill/status`);
      if (res.data) Object.assign(st, res.data);
      if (!res.data?.running) {
        window.clearInterval(timer);
        st.running = false;
        ElMessage.success(t('admin.plugins.backfillDone', { ok: st.ok, fail: st.fail, skipped: st.skipped || 0 }));
      }
    } catch {
      window.clearInterval(timer);
      st.running = false;
    }
  }, 2000);
}

function backfillText(kind: "lyrics" | "covers"): string {
  const st = kind === "lyrics" ? lyricsBackfill : coversBackfill;
  let tOut = t('admin.plugins.backfillProgress', { done: st.done, total: st.total, ok: st.ok, fail: st.fail });
  if (st.skipped) tOut += t('admin.plugins.backfillSkipped', { skipped: st.skipped });
  tOut += st.running ? t('admin.plugins.backfillRunning') : t('admin.plugins.backfillFinished');
  return tOut;
}

// ---- marketplace ----
async function loadMarketplace(force = false) {
  marketLoading.value = true;
  try {
    // 后端冷启动要并发拉 2 个注册表 + 11 份 plugin.json(实测 2~3 s),而全局 axios
    // 超时是 6 s —— 这里单独放宽到 30 s,避免"后端还在拉,前端先超时清空"。
    const res = await api.get("/rest/api/v1/plugins/registry", {
      params: force ? { force: 1 } : undefined,
      timeout: 30000,
    });
    registries.value = res.data?.registries || [];
    marketPlugins.value = res.data?.plugins || [];
    marketStale.value = !!res.data?.stale;
    marketCachedAt.value = typeof res.data?.cachedAt === "number" ? res.data.cachedAt : null;
    marketError.value = "";
  } catch (e: any) {
    const msg = e?.response?.data?.error || t('admin.plugins.marketLoadFailed');
    // 失败不再清空:已经展示的插件列表继续保留,只提示"这是上次的结果"。
    marketError.value = msg;
    if (marketPlugins.value.length || registries.value.length) {
      ElMessage.warning(t('admin.plugins.marketStaleKeep'));
    } else {
      ElMessage.error(msg);
    }
  } finally {
    marketLoading.value = false;
  }
}

/** 「刷新」按钮:绕过服务端 SWR 缓存,等真实上游结果。 */
async function refreshMarketplace() {
  await loadMarketplace(true);
}

async function addRegistry() {
  if (!/^https?:\/\//.test(newRegistryUrl.value)) {
    ElMessage.warning(t('admin.plugins.registryUrlInvalid'));
    return;
  }
  addingReg.value = true;
  try {
    await api.post("/rest/api/v1/plugins/registry", { url: newRegistryUrl.value });
    newRegistryUrl.value = "";
    showRegDialog.value = false;
    ElMessage.success(t('admin.plugins.added'));
    loadMarketplace();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('admin.plugins.addFailed'));
  } finally {
    addingReg.value = false;
  }
}

async function removeRegistry(row: any) {
  try {
    await api.delete(`/rest/api/v1/plugins/registry/${row.id}`);
    ElMessage.success(t('common.deleted'));
    loadMarketplace();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('common.deleteFailed'));
  }
}

async function installPlugin(row: any) {
  const key = installKey(row);
  installing.value = key;
  try {
    await api.post("/rest/api/v1/plugins/registry/install", { downloadUrl: row.downloadUrl || row.url });
    ElMessage.success(t('admin.plugins.installed', { name: row.name }));
    loadMarketplace();
    loadPlugins();
    loadHealth();
    invalidateProvidersCache();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t('admin.plugins.installFailed'));
  } finally {
    installing.value = "";
  }
}

/** 切到「插件市场」标签页时自动刷新一次市场;切到「媒体获取」时刷新一次全局设置。 */
function onTabChange(name: string | number) {
  if (name === "market") loadMarketplace();
  else if (name === "media") loadMediaSettings();
}

// 子组件只读父级状态,凡「写父级状态」的交互都收敛为这几个回调。
function openAddDialog() { showAddDialog.value = true; }
function openRegDialog() { showRegDialog.value = true; }
function goMarket() { activeTab.value = "market"; }

// 三个页签的渲染上下文:把各自模板里出现的绑定汇总成对象,经 v-bind 透传给子组件。
// 用 computed 求值 —— 模板里 v-bind="ctx" 取的是计算值,ref 在此展开为当前值,
// 依赖变化时重算并驱动子组件重渲染(子组件只读;写操作一律走上面的回调 props)。
const installedCtx = computed(() => ({
  t,
  plugins: plugins.value,
  installedSections: installedSections.value,
  isMobile: isMobile.value,
  loading: loading.value,
  displayName,
  typeTagColor,
  typeLabel,
  displayDesc,
  healthType,
  healthLabel,
  togglePlugin,
  hasConfig,
  editPlugin,
  confirmDelete,
  openAddDialog,
  goMarket,
}));

const marketCtx = computed(() => ({
  t,
  marketLoading: marketLoading.value,
  loadMarketplace,
  refreshMarketplace,
  marketStale: marketStale.value,
  marketCachedAt: marketCachedAt.value,
  marketError: marketError.value,
  openRegDialog,
  isMobile: isMobile.value,
  registries: registries.value,
  removeRegistry,
  groupedMarket: groupedMarket.value,
  typeTagColor,
  typeLabel,
  capabilityList,
  capLabel,
  togglePlugin,
  installing: installing.value,
  installKey,
  installPlugin,
  isUpdatable,
  editPlugin,
  displayName,
  displayDesc,
}));

const mediaCtx = computed(() => ({
  t,
  lyricProviderPlugins: lyricProviderPlugins.value,
  coverProviderPlugins: coverProviderPlugins.value,
  goMarket,
  lyricsSettings,
  coversSettings,
  lyricProviderOptions: lyricProviderOptions.value,
  coverProviderOptions: coverProviderOptions.value,
  lyricProviderAvailable: lyricProviderAvailable.value,
  coverProviderAvailable: coverProviderAvailable.value,
  onLyricsPriorityChange,
  onCoversPriorityChange,
  saveMediaSettings,
  lyricsBackfill,
  coversBackfill,
  startBackfill,
  backfillText,
  streamSourcePriority: streamSourcePriority.value,
  availableStreamSources: availableStreamSources.value,
  onStreamPriorityChange,
  bufferSettings,
  probeSettings,
  savingProbe: savingProbe.value,
  onProbeToggle,
  openProbeSongPicker,
  probeSongText: probeSongText.value,
  probeSnapshot: probeSnapshot.value,
  probeHealthType: probeHealthType.value,
  probeStatusText: probeStatusText.value,
  savingMedia: savingMedia.value,
  saveAllMedia,
}));

onMounted(() => {
  loadPlugins();
  loadHealth();
  // 三个页签均为 el-tab-pane `lazy`:非当前页签的内容不挂载。默认页签是「已安装」,
  // 故首屏只拉它需要的 plugins + health(健康列);「插件市场」「媒体获取」的数据
  // 分别由 onTabChange 在切到该页签时再拉(媒体设置较重,原先在首屏就一并请求)。
});
</script>

<style lang="scss" scoped>
.admin-plugins { padding: 24px 32px 130px; max-width: 1200px; margin: 0 auto; }
.test-result { margin-left: 12px; font-size: 13px; color: var(--el-color-danger); &.ok { color: var(--el-color-success); } }
.cap-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 12px; }
.cap-label { font-size: 12px; color: var(--el-text-color-secondary); margin-right: 2px; }
.field-hint { margin-left: 12px; font-size: 12px; color: var(--el-text-color-secondary); line-height: 1.5; display: inline-block; max-width: 360px; }
.qr-status-block { margin-bottom: 8px; }
.qr-status-block h4 { margin: 0 0 8px; }
.qr-status-row { display: flex; align-items: center; gap: 8px; font-size: 13px; line-height: 1.8; color: var(--el-text-color-primary); }
.qr-status-avatar { width: 22px; height: 22px; border-radius: 50%; object-fit: cover; flex: none; }
.qr-status-invalid-text { color: var(--el-color-danger); }
/* 运行时信息块：左键右值，长值换行不撑破面板 */
.runtime-row { align-items: flex-start; }
.runtime-key { flex: none; min-width: 96px; color: var(--el-text-color-secondary); font-size: 12px; }
.runtime-val { flex: 1; word-break: break-all; font-family: var(--el-font-family-mono, ui-monospace, Menlo, monospace); font-size: 12px; }
.tag-input-wrap { width: 100%; }
.tag-input-wrap .tag-list { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
.tag-input-wrap .tag-actions { margin-top: 10px; }
.tag-input-wrap .tag-actions .test-result { margin-left: 12px; }
.field-links { display: flex; flex-wrap: wrap; gap: 6px 16px; margin: 6px 0 0 12px; }
.field-link { font-size: 12px; color: var(--el-color-primary); text-decoration: none; display: inline-flex; align-items: center; gap: 3px; line-height: 1.6; }
.field-link:hover { text-decoration: underline; }
.field-link-icon { font-size: 11px; transform: translateY(0.5px); }
.candidate-list { display: flex; flex-direction: column; gap: 8px; max-width: 640px; }
.candidate-row { display: flex; align-items: center; gap: 8px; }
.candidate-row .el-input { margin: 0; }
/* 探测歌曲选择弹窗(已随模板搬至共享弹窗区)的行布局 */
.mf-media-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.src-host { font-size: 13px; font-weight: 600; line-height: 1.4; }
.src-url { font-size: 11px; color: var(--el-text-color-secondary); line-height: 1.4; word-break: break-all; }
.src-builtin { font-size: 13px; color: var(--el-text-color-secondary); }
.pd-head { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
.pd-id { font-family: var(--font-mono, monospace); font-size: 12px; color: var(--el-text-color-secondary); }
.pd-section { margin-bottom: 18px; border: 1px solid var(--el-border-color-light); border-radius: 8px; padding: 14px 16px; background: var(--el-fill-color-blank); }
.pd-section h4 { margin: 0 0 8px; font-size: 14px; font-weight: 600; color: var(--el-text-color-primary); }
.pd-section-hint { margin: -2px 0 10px; font-size: 12px; line-height: 1.6; color: var(--el-text-color-secondary); }
.pd-desc { margin: 0; font-size: 13px; line-height: 1.7; color: var(--el-text-color-regular); }
.pd-md { font-size: 13px; line-height: 1.75; color: var(--el-text-color-regular); }
.pd-md h2 { font-size: 15px; margin: 14px 0 6px; }
.pd-md h3 { font-size: 14px; margin: 12px 0 6px; }
.pd-md p { margin: 6px 0; }
.pd-md ul { margin: 6px 0; padding-left: 20px; }
.pd-md li { margin: 3px 0; }
.pd-md strong { font-weight: 600; }
.pd-md code { font-family: var(--font-mono, monospace); font-size: 12px; background: var(--el-fill-color-light); padding: 1px 5px; border-radius: 4px; }
.pd-md pre.md-code { background: var(--el-fill-color-light); padding: 10px 12px; border-radius: 8px; overflow-x: auto; }
.pd-capdocs { margin: 0; padding-left: 20px; }
.pd-capdocs li { font-size: 13px; line-height: 1.8; color: var(--el-text-color-regular); }
.pd-hint { margin: 8px 0 0; font-size: 12px; color: var(--el-text-color-secondary); }

@media (max-width: 768px) {
  .admin-plugins { padding: 20px 16px; }
  :deep(.el-table) { font-size: 13px; }
  /* 候选榜单行在窄屏换行,每个输入占满一行 */
  .candidate-row { flex-wrap: wrap; }
  .candidate-row .el-input,
  .candidate-row .el-select { flex: 1 1 100% !important; width: 100% !important; }
  .candidate-row .el-button { flex: 0 0 auto; }
}
</style>

<style lang="scss">
/* 非 scoped:el-dialog 经 teleport 渲染到 body,scoped 的 class 选择器带 [data-v] 匹配不到其根节点,
   因此插件配置/详情弹窗的手机端高地适配必须放在全局作用域(用 .plugin-config-dialog 限定唯一)。
   schedules 分组加入后弹窗内容变长,在 390/360 视口超出可视高度,中心点越界会被层级守卫误判为遮挡;
   限制 max-height 让内容区内部滚动、footer 常驻可见,弹窗始终完整落在视口内。 */
@media (max-width: 768px) {
  .plugin-config-dialog {
    max-height: calc(100vh - 12vh);
    display: flex;
    flex-direction: column;
  }
  .plugin-config-dialog .el-dialog__header,
  .plugin-config-dialog .el-dialog__footer { flex-shrink: 0; }
  .plugin-config-dialog .el-dialog__body { flex: 1 1 auto; overflow-y: auto; }
}
</style>
