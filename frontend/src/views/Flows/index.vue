<template>
  <div class="flows-page">
    <div class="page-header">
      <h2>{{ t('flows.title') }}</h2>
      <div class="header-actions">
        <el-button @click="openNotifyCreate"><MfIcon name="Bell" />{{ t('notify.new') }}</el-button>
        <el-button type="primary" @click="createFlow"><MfIcon name="Plus" />{{ t('flows.new') }}</el-button>
      </div>
    </div>
    <div class="flows-tip">
      {{ t('flows.tip') }}
    </div>

    <!-- 通用播放器控制(独立模块,与音流流程解耦;音流的对外链接复用其渠道 token 做鉴权) -->
    <PlayerControl />

    <div class="flows-list" v-loading="loading">
      <div v-for="f in flows" :key="f.id" class="flow-card">
        <div class="flow-card-head">
          <div class="flow-name">
            <span class="flow-flag" :class="{ disabled: !f.enabled }"></span>
            <span class="flow-name-text">{{ f.name }}</span>
          </div>
          <div class="flow-status" :class="f.lastRunStatus || 'idle'">
            <MfIcon name="Loader2" v-if="f.lastRunStatus === 'waiting' || f.lastRunStatus === 'playing'" spin class="flow-status-icon" />
            <span>{{ statusText(f) }}</span>
          </div>
        </div>

        <div class="flow-webhook">
          <span class="wh-label">{{ t('flows.webhookLabel') }}</span>
          <IdBadge :id="f.webhookUrl || ''" :copy-label="t('flows.webhookLabel')" style="min-width: 0" />
        </div>

        <!-- 节点流程预览(节点化) -->
        <div class="flow-steps" v-if="nodeList(f).length">
          <template v-for="(n, i) in nodeList(f)" :key="i">
            <div class="step">
              <span class="step-icon" :style="{ background: nodeMeta(n.type).bg, color: nodeMeta(n.type).fg }"><MfIcon :name="nodeMeta(n.type).icon" /></span>
              <span class="step-body">
                <span class="step-title">{{ t(nodeMeta(n.type).titleKey) }}</span>
                <span class="step-desc">{{ nodeSummary(n) }}</span>
              </span>
            </div>
            <div v-if="i < nodeList(f).length - 1" class="step-arrow"><span class="step-arrow-line"></span></div>
          </template>
        </div>
        <div v-else class="flow-steps flow-steps--empty">{{ t('flows.noNodes') }}</div>

        <div class="flow-meta">
          <span v-if="f.lastRunAt" class="meta-time">{{ t('flows.lastRunAt', { time: formatTime(f.lastRunAt) }) }}</span>
          <span v-if="f.lastRunError" class="meta-error" :title="f.lastRunError">{{ f.lastRunError }}</span>
        </div>

        <div class="flow-actions">
          <el-button size="small" type="primary" @click="openEditor(f)"><MfIcon name="Pencil" />{{ t('flows.edit') }}</el-button>
          <el-button size="small" :disabled="!f.enabled" :loading="runningId === f.id" @click="runFlow(f)"><MfIcon name="Play" />{{ t('flows.run') }}</el-button>
          <el-button size="small" @click="toggleEnabled(f)">
            <MfIcon :name="f.enabled ? 'CircleSlash' : 'CircleCheck'" />
            {{ f.enabled ? t('flows.disable') : t('flows.enable') }}
          </el-button>
          <el-popconfirm
            :title="t('flows.deleteConfirm')"
            :confirm-button-text="t('common.delete')"
            :cancel-button-text="t('common.cancel')"
            width="240"
            @confirm="removeFlow(f)"
          >
            <template #reference>
              <el-button size="small" type="danger" plain><MfIcon name="Trash2" />{{ t('common.delete') }}</el-button>
            </template>
          </el-popconfirm>
        </div>
      </div>

      <el-empty v-if="!loading && flows.length === 0" :description="t('flows.empty')">
        <el-button type="primary" @click="createFlow"><MfIcon name="Plus" />{{ t('flows.new') }}</el-button>
      </el-empty>
    </div>

    <!-- 通知:设备不可用/恢复时对外发送 webhook(如 Home Assistant 自动断电重启) -->
    <div class="notify-section">
      <div class="section-head">
        <h3>{{ t('notify.title') }}</h3>
        <span class="section-tip">{{ t('notify.tip') }}</span>
      </div>
      <div class="flows-list" v-loading="notifyLoading">
        <div v-for="n in notifications" :key="n.id" class="flow-card notify-card">
          <div class="flow-card-head">
            <div class="flow-name">
              <span class="flow-flag" :class="{ disabled: !n.enabled }"></span>
              <span class="flow-name-text">{{ n.name }}</span>
            </div>
            <div class="flow-status" :class="n.lastDelivery ? (n.lastDelivery.ok ? 'success' : 'error') : 'idle'">
              {{ notifyStatusText(n) }}
            </div>
          </div>
          <div class="notify-url" :title="n.url">{{ n.url }}</div>
          <div class="notify-meta">
            <span>{{ t('notify.conditionUnavailable') }}</span>
            <span class="dot">·</span>
            <span>{{ notifyScopeText(n) }}</span>
            <span class="dot">·</span>
            <span>{{ t('notify.repeatText', { max: n.repeatMax || t('notify.unlimited') }) }}</span>
          </div>
          <div class="notify-last" v-if="n.lastDelivery">
            {{ t('notify.lastDelivery', { time: formatTime(n.lastDelivery.at), result: n.lastDelivery.ok ? t('notify.ok') : t('notify.fail') }) }}
            <span v-if="n.lastDelivery.error" class="meta-error" :title="n.lastDelivery.error">{{ n.lastDelivery.error }}</span>
          </div>
          <div class="flow-actions">
            <el-button size="small" type="primary" @click="openNotifyEdit(n)"><MfIcon name="Pencil" />{{ t('notify.edit') }}</el-button>
            <el-button size="small" @click="toggleNotify(n)">
              <MfIcon :name="n.enabled ? 'CircleSlash' : 'CircleCheck'" />
              {{ n.enabled ? t('flows.disable') : t('flows.enable') }}
            </el-button>
            <el-popconfirm
              :title="t('notify.deleteConfirm')"
              :confirm-button-text="t('common.delete')"
              :cancel-button-text="t('common.cancel')"
              width="240"
              @confirm="removeNotify(n)"
            >
              <template #reference>
                <el-button size="small" type="danger" plain><MfIcon name="Trash2" />{{ t('common.delete') }}</el-button>
              </template>
            </el-popconfirm>
          </div>
        </div>
        <el-empty v-if="!notifyLoading && notifications.length === 0" :description="t('notify.empty')">
          <el-button @click="openNotifyCreate"><MfIcon name="Bell" />{{ t('notify.new') }}</el-button>
        </el-empty>
      </div>
    </div>

    <el-dialog v-model="notifyDialog" :title="notifyForm.id ? t('notify.editTitle') : t('notify.createTitle')" width="600px" destroy-on-close :append-to-body="true">
      <el-form label-width="96px">
        <el-form-item :label="t('notify.name')">
          <el-input v-model="notifyForm.name" :placeholder="t('notify.namePlaceholder')" maxlength="60" />
        </el-form-item>
        <el-form-item :label="t('notify.url')">
          <el-input v-model="notifyForm.url" placeholder="http://192.168.10.x:8123/api/webhook/..." @blur="normalizeFormUrl" />
          <div class="form-hint">{{ notifyUrlHint }}</div>
        </el-form-item>
        <el-form-item :label="t('notify.headers')">
          <el-input v-model="notifyForm.headersText" type="textarea" :rows="3" :placeholder="t('notify.headersPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('notify.ignoreTls')">
          <el-switch v-model="notifyForm.ignoreTls" />
          <span class="form-hint inline">{{ t('notify.ignoreTlsHint') }}</span>
        </el-form-item>
        <el-form-item :label="t('notify.devices')">
          <el-select v-model="notifyForm.deviceIds" multiple collapse-tags :placeholder="t('notify.devicesPlaceholder')" style="width: 100%">
            <el-option v-for="d in notifyDevices" :key="d.id" :value="d.id" :label="`${d.name} (${d.host || d.id})`" />
          </el-select>
          <div class="form-hint">{{ t('notify.devicesHint') }}</div>
        </el-form-item>
        <el-form-item :label="t('notify.repeatMax')">
          <el-input-number v-model="notifyForm.repeatMax" :min="0" :max="999" />
          <span class="form-hint inline">{{ t('notify.repeatMaxHint') }}</span>
        </el-form-item>
        <el-form-item :label="t('notify.enabled')">
          <el-switch v-model="notifyForm.enabled" />
        </el-form-item>
      </el-form>

      <div class="notify-test">
        <div class="test-head">{{ t('notify.testTitle') }}</div>
        <div class="test-row">
          <el-select v-model="testForm.deviceId" :placeholder="t('notify.testDevicePlaceholder')" style="flex: 1">
            <el-option v-for="d in notifyDevices" :key="d.id" :value="d.id" :label="`${d.name} (${d.host || d.id})`" />
          </el-select>
          <el-select v-model="testForm.event" style="width: 150px">
            <el-option value="unavailable" :label="t('notify.eventUnavailable')" />
            <el-option value="recovered" :label="t('notify.eventRecovered')" />
          </el-select>
          <el-button :loading="testing" @click="runNotifyTest"><MfIcon name="Zap" />{{ t('notify.testSend') }}</el-button>
        </div>
        <pre v-if="testResult" class="test-result">{{ testResult }}</pre>
      </div>

      <template #footer>
        <el-button @click="notifyDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="notifySaving" @click="saveNotify">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onActivated } from "vue";
import { useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { ElMessage } from "element-plus";
import api from "@/api";
import IdBadge from "@/components/IdBadge.vue";
import { isCastTarget } from "@/utils/playerTargetMeta";
import PlayerControl from "./PlayerControl.vue";

const router = useRouter();
const { t } = useI18n();
const flows = ref<any[]>([]);
const loading = ref(false);
const runningId = ref("");
const peers = ref<any[]>([]);

const MODE_TEXT: Record<string, string> = { order: "flows.modeOrder", shuffle: "flows.modeShuffle", all: "flows.modeAll", one: "flows.modeOne" };
function modeText(m: string): string { return MODE_TEXT[m] ? t(MODE_TEXT[m]) : m; }

const NODE_META: Record<string, { icon: string; titleKey: string; bg: string; fg: string }> = {
  trigger: { icon: "Zap", titleKey: "flows.nodeTrigger", bg: "rgba(255,197,45,0.18)", fg: "#ffc52d" },
  target: { icon: "Radar", titleKey: "flows.nodeTarget", bg: "rgba(90,162,255,0.18)", fg: "#5aa2ff" },
  content: { icon: "ListMusic", titleKey: "flows.nodeContent", bg: "rgba(255,90,90,0.18)", fg: "var(--fnos-red)" },
  playmode: { icon: "Shuffle", titleKey: "flows.nodePlaymode", bg: "rgba(232,121,249,0.18)", fg: "#e879f9" },
  volume: { icon: "Speaker", titleKey: "flows.nodeVolume", bg: "rgba(52,211,153,0.18)", fg: "#34d399" },
  delay: { icon: "Clock", titleKey: "flows.nodeDelay", bg: "rgba(34,211,238,0.18)", fg: "#22d3ee" },
};

function nodeMeta(t: string) { return NODE_META[t] || { icon: "Workflow", titleKey: "", bg: "rgba(255,255,255,0.1)", fg: "var(--fnos-text-secondary)" }; }

function nodeList(f: any): any[] { return f.definition?.nodes || []; }

function nodeSummary(n: any): string {
  switch (n.type) {
    case "trigger": return t('flows.summaryTrigger');
    case "target": {
      const tgt = n.targets || [];
      return tgt.length ? tgt.map(peerName).join("、") : t('flows.noTarget');
    }
    case "content": {
      if (!n.id) return t('flows.noContent');
      const prefix: Record<string, string> = { playlist: "flows.contentPlaylist", album: "flows.contentAlbum", artist: "flows.contentArtist", genre: "flows.contentGenre" };
      return `${t(prefix[n.contentType] || "flows.contentPlaylist")}:${n.name || n.id}`;
    }
    case "playmode": return modeText(n.mode);
    case "volume": return `${n.value ?? 0}%`;
    case "delay": return `${n.ms ?? 0}ms`;
    default: return "";
  }
}

function peerName(peerId: string): string {
  const p = peers.value.find((x) => x.peerId === peerId);
  // 目标清单已按 meta 过滤(非本机 + 可遥控),这里直接用设备名。
  if (p) return p.name;
  const id = peerId.split(":")[1] || peerId;
  return id.slice(0, 8) + "…";
}
function statusText(f: any): string {
  if (!f.enabled) return t('flows.statusDisabled');
  const map: Record<string, string> = { waiting: "flows.statusWaiting", playing: "flows.statusPlaying", success: "flows.statusSuccess", error: "flows.statusError", timeout: "flows.statusTimeout" };
  return f.lastRunAt ? (map[f.lastRunStatus] ? t(map[f.lastRunStatus]) : t('flows.statusNotRun')) : t('flows.statusNotRun');
}
function formatTime(t: string): string {
  if (!t) return "";
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function hasTargets(f: any): boolean { return (f.definition?.nodes || []).some((n: any) => n.type === "target" && (n.targets || []).length > 0); }

async function loadPeers() {
  try {
    const res = await api.get("/rest/api/v1/peers?slim=1");
    peers.value = (res.data?.peers || []).filter((p: any) => isCastTarget(p));
  } catch { peers.value = []; }
}

async function load() {
  loading.value = true;
  try {
    const res = await api.get("/rest/api/v1/flows");
    flows.value = res.data?.items || [];
  } catch { flows.value = []; }
  finally { loading.value = false; }
}

async function createFlow() {
  // 不立即创建(避免"没点保存就默认保存"):跳转新建模式,点保存才 POST 创建。
  router.push("/flows/new");
}
function openEditor(f: any) { router.push(`/flows/${f.id}`); }

async function runFlow(f: any) {
  if (runningId.value) return;
  runningId.value = f.id;
  try {
    await api.post(`/rest/api/v1/flows/${f.id}/run`);
    ElMessage.success(t('flows.triggered'));
    setTimeout(load, 1500);
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t('flows.triggerFailed'));
  } finally { runningId.value = ""; }
}

async function toggleEnabled(f: any) {
  try {
    await api.put(`/rest/api/v1/flows/${f.id}`, { enabled: !f.enabled });
    await load();
  } catch { ElMessage.error(t('common.operationFailed')); }
}

async function removeFlow(f: any) {
  try {
    await api.delete(`/rest/api/v1/flows/${f.id}`);
    ElMessage.success(t('flows.deleted', { name: f.name }));
    await load();
  } catch { ElMessage.error(t('flows.deleteFailed')); }
}

// ==================== 通知(设备不可用/恢复 → 外部 webhook) ====================
const notifications = ref<any[]>([]);
const notifyDevices = ref<any[]>([]);
const notifyLoading = ref(false);
const notifyDialog = ref(false);
const notifySaving = ref(false);
const notifyForm = ref<any>({ id: "", name: "", url: "", headersText: "", ignoreTls: false, deviceIds: [], repeatMax: 6, enabled: true });
const testing = ref(false);
const testResult = ref("");
const testForm = ref<{ deviceId: string; event: "unavailable" | "recovered" }>({ deviceId: "", event: "unavailable" });

const notifyUrlHint = computed(() => {
  const url = String(notifyForm.value.url || "").trim();
  if (!url) return t('notify.urlHint');
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url) ? url : `http://${url}`;
  try {
    const u = new URL(withScheme);
    if (u.pathname.includes("/api/webhook/")) return t('notify.haDetected');
    return withScheme;
  } catch {
    return t('notify.urlInvalid');
  }
});

const headersToText = (h: Record<string, string> | undefined) =>
  Object.entries(h || {}).map(([k, v]) => `${k}: ${v}`).join("\n");

function textToHeaders(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(s || "").split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    if (!k) continue;
    out[k] = line.slice(idx + 1).trim();
  }
  return out;
}

function normalizeFormUrl() {
  const url = String(notifyForm.value.url || "").trim();
  if (!url) return;
  notifyForm.value.url = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url) ? url : `http://${url}`;
}

function notifyScopeText(n: any): string {
  const ids: string[] = n.deviceIds || [];
  if (!ids.length) return t('notify.scopeAll');
  const names = ids.map((id) => notifyDevices.value.find((d) => d.id === id)?.name || id);
  return names.join("、");
}

function notifyStatusText(n: any): string {
  if (!n.enabled) return t('flows.statusDisabled');
  const d = n.lastDelivery;
  if (!d) return t('notify.neverSent');
  return d.ok ? t('notify.ok') : t('notify.fail');
}

async function loadNotify() {
  notifyLoading.value = true;
  try {
    const [res, dev] = await Promise.all([
      api.get("/rest/api/v1/notify-hooks"),
      api.get("/rest/api/v1/notify-hooks/devices"),
    ]);
    notifications.value = res.data?.items || [];
    notifyDevices.value = dev.data?.items || [];
  } catch {
    notifications.value = [];
  } finally {
    notifyLoading.value = false;
  }
}

function openNotifyCreate() {
  notifyForm.value = { id: "", name: "", url: "", headersText: "", ignoreTls: false, deviceIds: [], repeatMax: 6, enabled: true };
  testResult.value = "";
  testForm.value = { deviceId: notifyDevices.value[0]?.id || "", event: "unavailable" };
  notifyDialog.value = true;
}

function openNotifyEdit(n: any) {
  notifyForm.value = {
    id: n.id,
    name: n.name || "",
    url: n.url || "",
    headersText: headersToText(n.headers),
    ignoreTls: !!n.ignoreTls,
    deviceIds: [...(n.deviceIds || [])],
    repeatMax: n.repeatMax ?? 6,
    enabled: !!n.enabled,
  };
  testResult.value = "";
  testForm.value = { deviceId: notifyForm.value.deviceIds[0] || notifyDevices.value[0]?.id || "", event: "unavailable" };
  notifyDialog.value = true;
}

async function saveNotify() {
  if (notifySaving.value) return;
  normalizeFormUrl();
  const body = {
    name: notifyForm.value.name,
    url: notifyForm.value.url,
    headers: textToHeaders(notifyForm.value.headersText),
    ignoreTls: !!notifyForm.value.ignoreTls,
    deviceIds: notifyForm.value.deviceIds || [],
    repeatMax: notifyForm.value.repeatMax,
    enabled: !!notifyForm.value.enabled,
  };
  notifySaving.value = true;
  try {
    if (notifyForm.value.id) await api.put(`/rest/api/v1/notify-hooks/${notifyForm.value.id}`, body);
    else await api.post("/rest/api/v1/notify-hooks", body);
    ElMessage.success(t('notify.saved'));
    notifyDialog.value = false;
    await loadNotify();
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t('common.operationFailed'));
  } finally {
    notifySaving.value = false;
  }
}

async function toggleNotify(n: any) {
  try {
    await api.put(`/rest/api/v1/notify-hooks/${n.id}`, { enabled: !n.enabled });
    await loadNotify();
  } catch { ElMessage.error(t('common.operationFailed')); }
}

async function removeNotify(n: any) {
  try {
    await api.delete(`/rest/api/v1/notify-hooks/${n.id}`);
    ElMessage.success(t('notify.deleted', { name: n.name }));
    await loadNotify();
  } catch { ElMessage.error(t('common.operationFailed')); }
}

async function runNotifyTest() {
  if (testing.value) return;
  if (!testForm.value.deviceId) { ElMessage.warning(t('notify.testDevicePlaceholder')); return; }
  normalizeFormUrl();
  testing.value = true;
  testResult.value = t('notify.testSending');
  try {
    const res = await api.post("/rest/api/v1/notify-hooks/test", {
      name: notifyForm.value.name,
      url: notifyForm.value.url,
      headers: textToHeaders(notifyForm.value.headersText),
      ignoreTls: !!notifyForm.value.ignoreTls,
      deviceId: testForm.value.deviceId,
      event: testForm.value.event,
    });
    testResult.value = JSON.stringify(res.data, null, 2);
  } catch (e: any) {
    testResult.value = JSON.stringify(e.response?.data || { error: e?.message || String(e) }, null, 2);
  } finally {
    testing.value = false;
  }
}

onMounted(() => { load(); loadPeers(); loadNotify(); });
// keep-alive 下组件复用,onMounted 不重跑;从编辑器保存返回时激活即刷新列表,
// 无需手动刷新(参考 Playlists/index.vue 同模式)。
onActivated(() => { load(); loadNotify(); });
</script>

<style lang="scss" scoped>
.flows-page { padding: 24px 32px 130px; max-width: 1200px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; flex-wrap: wrap; gap: 12px;
  h2 { font-size: 28px; font-weight: 700; margin: 0; }
}
.flows-tip {
  font-size: 12px; color: var(--fnos-text-tertiary); background: rgba(255,255,255,0.04);
  border: 1px solid rgba(255,255,255,0.08); border-left: 3px solid var(--fnos-red);
  border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; line-height: 1.6;
}
.flows-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(380px, 1fr)); gap: 16px; }
.flow-card {
  background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.06);
  border-radius: var(--fnos-radius); padding: 16px;
  transition: transform 0.2s ease, background 0.2s ease, box-shadow 0.2s ease;
  &:hover { transform: translateY(-2px); background: rgba(255,255,255,0.07); box-shadow: 0 12px 30px rgba(0,0,0,0.4); }
  &:active { transform: translateY(0) scale(0.99); }
  .flow-card-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 8px;
    .flow-name { display: flex; align-items: center; gap: 8px; min-width: 0;
      .flow-flag { width: 8px; height: 8px; border-radius: 50%; background: var(--fnos-red); flex-shrink: 0;
        &.disabled { background: var(--fnos-text-muted); }
      }
      .flow-name-text { font-size: 16px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    }
    .flow-status { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; padding: 2px 8px; border-radius: 999px; background: rgba(255,255,255,0.06);
      color: var(--fnos-text-tertiary); white-space: nowrap;
      &.waiting, &.playing { color: var(--fnos-orange); }
      &.success { color: var(--fnos-green); }
      &.error, &.timeout { color: var(--fnos-red); }
    }
  }
  .flow-webhook { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; min-width: 0;
    .webhook-label { font-size: 12px; color: var(--fnos-text-tertiary); flex-shrink: 0; }
  }
  .flow-steps {
    background: rgba(0,0,0,0.18); border: 1px solid rgba(255,255,255,0.06); border-radius: 10px; padding: 10px 12px;
    &.flow-steps--empty { font-size: 12px; color: var(--fnos-text-tertiary); text-align: center; padding: 14px; }
    .step { display: flex; align-items: center; gap: 8px; opacity: 1;
      &.off { opacity: 0.45; }
      .step-icon { width: 24px; height: 24px; border-radius: 6px; background: var(--fnos-red-soft); color: var(--fnos-red); display: inline-flex; align-items: center; justify-content: center; font-size: 13px; flex-shrink: 0; }
      .step-body { min-width: 0;
        .step-title { display: block; font-size: 12px; font-weight: 500; }
        .step-desc { display: block; font-size: 12px; color: var(--fnos-text-tertiary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      }
    }
    .step-arrow { display: flex; justify-content: center; padding: 1px 0;
      .step-arrow-line { width: 2px; height: 10px; background: rgba(255,255,255,0.18); border-radius: 2px; position: relative;
        &::after { content: ''; position: absolute; left: 50%; bottom: -2px; transform: translateX(-50%); border: 3px solid transparent; border-top-color: rgba(255,255,255,0.18); }
      }
    }
  }
  .flow-meta { margin: 10px 0 12px; font-size: 11px; color: var(--fnos-text-tertiary);
    .meta-error { color: var(--fnos-red); margin-left: 10px; display: inline-block; max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
  }
  .flow-actions { display: flex; gap: 8px; flex-wrap: wrap; }
}
.header-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.notify-section { margin-top: 28px; }
.section-head {
  display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 12px;
  h3 { font-size: 20px; font-weight: 700; margin: 0; }
  .section-tip { font-size: 12px; color: var(--fnos-text-tertiary); }
}
.notify-card {
  .notify-url { font-size: 12px; color: var(--fnos-text-secondary); word-break: break-all; margin-bottom: 8px; }
  .notify-meta { font-size: 12px; color: var(--fnos-text-tertiary); margin-bottom: 8px;
    .dot { margin: 0 6px; opacity: 0.6; }
  }
  .notify-last { font-size: 11px; color: var(--fnos-text-tertiary); margin-bottom: 12px;
    .meta-error { color: var(--fnos-red); margin-left: 8px; }
  }
}
.form-hint { font-size: 11px; color: var(--fnos-text-tertiary); line-height: 1.5; margin-top: 4px;
  &.inline { margin-top: 0; margin-left: 10px; }
}
.notify-test {
  border-top: 1px solid rgba(255,255,255,0.08); padding-top: 12px; margin-top: 4px;
  .test-head { font-size: 13px; font-weight: 600; margin-bottom: 8px; }
  .test-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .test-result {
    margin-top: 10px; max-height: 260px; overflow: auto; background: rgba(0,0,0,0.35);
    border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; padding: 10px;
    font-size: 11px; line-height: 1.5; white-space: pre-wrap; word-break: break-all;
  }
}
@media (max-width: 768px) {
  .flows-page { padding: 20px 16px; }
  .flows-list { grid-template-columns: 1fr; }
  .flow-card { padding: 12px; }
}
</style>