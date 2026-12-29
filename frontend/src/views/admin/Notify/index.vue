<template>
  <div class="notify-page">
    <div class="page-header">
      <h2>{{ t('notify.title') }}</h2>
      <div class="header-actions">
        <el-button :loading="running" @click="runNow"><MfIcon name="Zap" />{{ t('monitor.runNow') }}</el-button>
        <el-button type="primary" @click="openCreate"><MfIcon name="Plus" />{{ t('notify.new') }}</el-button>
      </div>
    </div>
    <div class="notify-tip">{{ t('notify.tip') }}</div>

    <!-- 监控状态总览 -->
    <div class="status-panel">
      <div class="section-head">
        <h3>{{ t('monitor.statusTitle') }}</h3>
        <span class="section-tip">{{ t('monitor.activeHooks', { count: monitorStatus.activeHooks }) }}</span>
        <span v-if="monitorStatus.inGrace" class="grace-tag">{{ t('monitor.inGrace') }}</span>
      </div>
      <div class="status-list" v-if="monitorStatus.statuses.length">
        <div v-for="s in monitorStatus.statuses" :key="s.id" class="status-item">
          <span class="status-dot" :class="s.disabled ? 'disabled' : s.status"></span>
          <span class="status-name">{{ s.name }}</span>
          <span class="status-id">{{ s.id }}</span>
          <span class="status-state" :class="s.disabled ? 'disabled' : s.status">{{ statusText(s.disabled ? 'disabled' : s.status) }}</span>
          <span v-if="s.reason && !s.disabled" class="status-reason" :title="s.reason">{{ s.reason }}</span>
        </div>
      </div>
      <el-empty v-else :description="t('monitor.noTargets')" :image-size="48" />
    </div>

    <!-- 通知通道列表 -->
    <div class="section-head">
      <h3>{{ t('notify.hooksTitle') }}</h3>
      <span class="section-tip">{{ t('notify.hooksTip') }}</span>
    </div>
    <div class="hooks-list" v-loading="loading">
      <div v-for="n in hooks" :key="n.id" class="hook-card">
        <div class="hook-head">
          <div class="hook-name">
            <span class="flow-flag" :class="{ disabled: !n.enabled }"></span>
            <span class="hook-name-text">{{ n.name }}</span>
            <span class="type-tag">{{ typeLabel(n.type) }}</span>
          </div>
          <div class="hook-flags">
            <span class="switch-label">{{ t('notify.monitorEnabled') }}</span>
            <el-switch :model-value="!!n.monitorEnabled" @change="(v: any) => toggleMonitor(n, v)" />
            <span class="switch-label">{{ t('notify.enabled') }}</span>
            <el-switch :model-value="!!n.enabled" @change="(v: any) => toggleEnabled(n, v)" />
          </div>
        </div>
        <div class="hook-urls">
          <div v-for="u in hookUrls(n)" :key="u" class="hook-url" :title="u">{{ u }}</div>
        </div>
        <div class="hook-targets" v-if="n.monitorEnabled">
          <div class="targets-label">{{ t('monitor.subscribedTargets') }}</div>
          <div v-for="tgt in n.monitorTargets" :key="tgt" class="target-row">
            <span class="target-chip">{{ targetName(tgt) }}</span>
            <span v-if="isTargetDisabled(tgt)" class="target-disabled-tag">{{ t('monitor.status.disabled') }}</span>
            <span class="target-id">{{ tgt }}</span>
            <el-button size="small" link type="primary" :loading="testingId === tgt + '|' + n.id" @click="testTarget(n, tgt)">
              <MfIcon name="Zap" />{{ t('monitor.testConnection') }}
            </el-button>
            <el-button size="small" link type="success" :loading="testingId === tgt + '|' + n.id + '|ok'" @click="simulateTarget(n, tgt, 'ok')">
              <MfIcon name="CircleCheck" />{{ t('monitor.simulateOk') }}
            </el-button>
            <el-button size="small" link type="danger" :loading="testingId === tgt + '|' + n.id + '|error'" @click="simulateTarget(n, tgt, 'error')">
              <MfIcon name="TriangleAlert" />{{ t('monitor.simulateFail') }}
            </el-button>
          </div>
          <div v-if="!n.monitorTargets.length" class="targets-empty">{{ t('monitor.noTargets') }}</div>
        </div>
        <div class="hook-last" v-if="n.lastDelivery">
          {{ t('notify.lastDelivery', { time: formatTime(n.lastDelivery.at), result: n.lastDelivery.ok ? t('notify.ok') : t('notify.fail') }) }}
          <span v-if="n.lastDelivery.error" class="meta-error" :title="n.lastDelivery.error">{{ n.lastDelivery.error }}</span>
        </div>
        <div class="hook-actions">
          <el-button size="small" type="primary" @click="openEdit(n)"><MfIcon name="Pencil" />{{ t('notify.edit') }}</el-button>
          <el-popconfirm
            :title="t('notify.deleteConfirm')"
            :confirm-button-text="t('common.delete')"
            :cancel-button-text="t('common.cancel')"
            width="240"
            @confirm="removeHook(n)"
          >
            <template #reference>
              <el-button size="small" type="danger" plain><MfIcon name="Trash2" />{{ t('common.delete') }}</el-button>
            </template>
          </el-popconfirm>
        </div>
        <div class="deliveries" v-if="n.deliveries && n.deliveries.length">
          <div class="deliveries-title">{{ t('notify.deliveries') }}</div>
          <div v-for="d in n.deliveries.slice(0, 5)" :key="d.id" class="delivery-row">
            <span class="delivery-tag" :class="d.ok ? 'ok' : 'fail'">{{ d.ok ? t('notify.ok') : t('notify.fail') }}</span>
            <span v-if="d.url" class="delivery-url" :title="d.url">{{ urlHost(d.url) }}</span>
            <span>{{ d.event }}</span>
            <span>{{ d.objectName || d.objectId || '-' }}</span>
            <span class="delivery-time">{{ formatTime(d.at) }}</span>
          </div>
        </div>
      </div>
      <el-empty v-if="!loading && hooks.length === 0" :description="t('notify.empty')">
        <el-button type="primary" @click="openCreate"><MfIcon name="Plus" />{{ t('notify.new') }}</el-button>
      </el-empty>
    </div>

    <!-- 新建/编辑弹窗 -->
    <el-dialog v-model="dialog" :title="form.id ? t('notify.editTitle') : t('notify.createTitle')" width="720px" destroy-on-close :append-to-body="true">
      <el-form label-width="120px">
        <el-form-item :label="t('notify.name')">
          <el-input v-model="form.name" :placeholder="t('notify.namePlaceholder')" maxlength="60" />
        </el-form-item>
        <el-form-item :label="t('notify.type')">
          <el-select v-model="form.type" style="width: 260px">
            <el-option :label="t('notify.typeWebhook')" value="webhook" />
            <el-option :label="t('notify.typeWecomBot')" value="wecom_bot" />
          </el-select>
          <span class="form-hint inline">{{ t('notify.typeHint') }}</span>
        </el-form-item>
        <el-form-item :label="t('notify.url')">
          <div class="url-list">
            <div v-for="(u, idx) in form.urls" :key="idx" class="url-row">
              <el-input
                v-model="form.urls[idx]"
                :placeholder="form.type === 'wecom_bot' ? t('notify.wecomUrlPlaceholder') : t('notify.urlPlaceholder')"
                @blur="normalizeFormUrl(idx)"
              />
              <el-button
                class="url-btn"
                :title="t('notify.removeUrl')"
                :disabled="form.urls.length <= 1"
                @click="removeUrl(idx)"
              >−</el-button>
              <el-button class="url-btn" :title="t('notify.addUrl')" @click="addUrl(idx)">+</el-button>
            </div>
            <div class="form-hint">{{ urlHint }}</div>
          </div>
        </el-form-item>
        <el-form-item v-if="form.type === 'webhook'" :label="t('notify.headers')">
          <el-input v-model="form.headersText" type="textarea" :rows="3" :placeholder="t('notify.headersPlaceholder')" />
        </el-form-item>
        <el-form-item v-if="form.type === 'webhook'" :label="t('notify.ignoreTls')">
          <el-switch v-model="form.ignoreTls" />
          <span class="form-hint inline">{{ t('notify.ignoreTlsHint') }}</span>
        </el-form-item>
        <el-form-item :label="t('notify.enabled')">
          <el-switch v-model="form.enabled" />
        </el-form-item>
        <el-form-item :label="t('notify.monitorEnabled')">
          <el-switch v-model="form.monitorEnabled" />
          <span class="form-hint inline">{{ t('notify.monitorEnabledHint') }}</span>
        </el-form-item>
        <el-form-item :label="t('monitor.subscribedTargets')" v-if="form.monitorEnabled">
          <div class="target-groups">
            <div v-for="g in targetGroups" :key="g.key" class="target-group">
              <div class="group-title">{{ t('monitor.groups.' + g.key) }}</div>
              <div v-for="item in g.items" :key="item.id" class="group-row">
                <el-checkbox :model-value="form.monitorTargets.includes(item.id)" @change="(v: any) => toggleTarget(item.id, v)">
                  {{ item.name }}
                  <span class="group-hint" v-if="item.hint">{{ item.hint }}</span>
                </el-checkbox>
                <div class="group-actions">
                  <el-button size="small" link type="primary" :loading="testingId === item.id + '|dialog'" @click="testTargetInDialog(item.id)">
                    <MfIcon name="Zap" />{{ t('monitor.testConnection') }}
                  </el-button>
                  <el-button size="small" link type="success" :loading="testingId === item.id + '|dialog|ok'" @click="simulateTargetInDialog(item.id, 'ok')">
                    <MfIcon name="CircleCheck" />{{ t('monitor.simulateOk') }}
                  </el-button>
                  <el-button size="small" link type="danger" :loading="testingId === item.id + '|dialog|error'" @click="simulateTargetInDialog(item.id, 'error')">
                    <MfIcon name="TriangleAlert" />{{ t('monitor.simulateFail') }}
                  </el-button>
                </div>
              </div>
            </div>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="saving" @click="saveHook">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>

    <!-- 测试结果弹窗 -->
    <el-dialog v-model="testDialog" :title="testMode ? t('monitor.simulateResult', { mode: testMode }) : t('monitor.testResult')" width="680px" destroy-on-close :append-to-body="true">
      <div v-if="testError" class="test-error">{{ testError }}</div>
      <div v-if="testMessage" class="test-message">
        <div class="deliveries-title">{{ t('monitor.messageSent') }}</div>
        <div class="test-message-text">{{ testMessage }}</div>
      </div>
      <div v-if="testResults.length" class="test-details">
        <div class="deliveries-title">{{ t('monitor.sendResults') }}</div>
        <div v-for="(r, idx) in testResults" :key="idx" class="delivery-row">
          <span class="delivery-tag" :class="r.ok ? 'ok' : 'fail'">{{ r.ok ? t('notify.ok') : t('notify.fail') }}</span>
          <span class="delivery-url" :title="r.url">{{ r.url }}</span>
          <span class="status-reason" :title="r.errorMessage">
            {{ r.ok ? `${r.statusCode} · ${r.elapsedMs}ms` : `${r.statusCode || r.errorCode || ''} ${r.errorMessage || ''}`.trim() }}
          </span>
        </div>
      </div>
      <div v-if="testDetails.length" class="test-details">
        <div class="deliveries-title">{{ t('monitor.testDetails') }}</div>
        <div v-for="d in testDetails" :key="d.id" class="delivery-row">
          <span class="delivery-tag" :class="d.status === 'ok' ? 'ok' : 'fail'">{{ d.status }}</span>
          <span>{{ d.name }}</span>
          <span class="status-reason" :title="d.reason">{{ d.reason }}</span>
        </div>
      </div>
      <template #footer>
        <el-button type="primary" @click="testDialog = false">{{ t('common.close') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage } from "element-plus";
import api from "@/api";
import MfIcon from "@/components/MfIcon.vue";

const { t } = useI18n();
const loading = ref(false);
const running = ref(false);
const hooks = ref<any[]>([]);
const monitorStatus = ref<any>({ statuses: [], activeHooks: 0, inGrace: false });
const targetGroups = ref<any[]>([]);
const dialog = ref(false);
const saving = ref(false);
const testingId = ref("");
const testDialog = ref(false);
const testMessage = ref("");
const testResults = ref<any[]>([]);
const testError = ref("");
const testMode = ref("");
const testDetails = ref<any[]>([]);
const form = ref<any>(emptyForm());

function emptyForm() {
  return { id: "", name: "", type: "webhook", urls: [""] as string[], headersText: "", ignoreTls: false, enabled: true, monitorEnabled: false, monitorTargets: [] as string[] };
}
function typeLabel(type: any): string {
  return type === "wecom_bot" ? t("notify.typeWecomBot") : t("notify.typeWebhook");
}
const urlHint = computed(() => {
  const url = String((form.value.urls || []).find((u: string) => String(u || "").trim()) || "").trim();
  if (form.value.type === "wecom_bot") {
    if (!url) return t("notify.wecomUrlHint");
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url) ? url : `https://${url}`;
    try {
      const u = new URL(withScheme);
      if (u.hostname.toLowerCase() === "qyapi.weixin.qq.com" && u.pathname.includes("/cgi-bin/webhook/send")) {
        return t("notify.wecomDetected");
      }
      return withScheme;
    } catch { return t("notify.urlInvalid"); }
  }
  if (!url) return t("notify.urlHint");
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url) ? url : `http://${url}`;
  try {
    const u = new URL(withScheme);
    if (u.pathname.includes("/api/webhook/")) return t("notify.haDetected");
    return withScheme;
  } catch { return t("notify.urlInvalid"); }
});

function formatTime(s: string): string {
  if (!s) return "";
  try { return new Date(s).toLocaleString(); } catch { return s; }
}
function statusText(s: string): string {
  return (t as any)(`monitor.status.${s}`) || s;
}
function headersToText(h: Record<string, string> | undefined): string {
  return Object.entries(h || {}).map(([k, v]) => `${k}: ${v}`).join("\n");
}
function textToHeaders(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(s || "").split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    if (k) out[k] = line.slice(idx + 1).trim();
  }
  return out;
}
function normalizeFormUrl(idx = 0) {
  const cur = String(form.value.urls?.[idx] || "").trim();
  if (cur && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cur)) form.value.urls[idx] = `http://${cur}`;
}
function normalizeFormUrls() {
  for (let i = 0; i < (form.value.urls || []).length; i++) normalizeFormUrl(i);
}
function addUrl(idx: number) {
  form.value.urls.splice(idx + 1, 0, "");
}
function removeUrl(idx: number) {
  if (form.value.urls.length <= 1) return;
  form.value.urls.splice(idx, 1);
}
function formUrls(): string[] {
  return (form.value.urls || []).map((u: string) => String(u || "").trim()).filter(Boolean);
}
function hookUrls(n: any): string[] {
  const arr = Array.isArray(n?.urls) ? n.urls.filter((u: string) => String(u || "").trim()) : [];
  if (arr.length) return arr;
  return n?.url ? [n.url] : [];
}
function urlHost(u: string): string {
  try { return new URL(String(u)).host || String(u); } catch { return String(u || ""); }
}
function targetName(id: string): string {
  for (const g of targetGroups.value) {
    const hit = g.items.find((x: any) => x.id === id);
    if (hit) return hit.name;
  }
  const st = (monitorStatus.value.statuses || []).find((s: any) => s.id === id);
  return st?.name || id;
}
function isTargetDisabled(id: string): boolean {
  return !!(monitorStatus.value.statuses || []).find((s: any) => s.id === id)?.disabled;
}

async function load() {
  loading.value = true;
  try {
    const [h, s, tg] = await Promise.all([
      api.get("/rest/api/v1/notify-hooks"),
      api.get("/rest/api/v1/monitor/status"),
      api.get("/rest/api/v1/monitor/targets"),
    ]);
    hooks.value = h.data?.items || [];
    monitorStatus.value = s.data || monitorStatus.value;
    const g = tg.data?.groups || {};
    targetGroups.value = [
      { key: "maDevices", items: g.maDevices || [] },
      { key: "sourcePlugins", items: g.sourcePlugins || [] },
      { key: "mediaSources", items: g.mediaSources || [] },
      { key: "maBackend", items: g.maBackend || [] },
      { key: "credentials", items: g.credentials || [] },
    ];
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("common.operationFailed"));
  } finally {
    loading.value = false;
  }
}

async function runNow() {
  running.value = true;
  try {
    await api.post("/rest/api/v1/monitor/run");
    ElMessage.success(t("monitor.runDone"));
    await load();
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("common.operationFailed"));
  } finally { running.value = false; }
}

function openCreate() {
  form.value = emptyForm();
  dialog.value = true;
}
function openEdit(n: any) {
  const urls = hookUrls(n);
  form.value = {
    id: n.id, name: n.name || "", type: n.type === "wecom_bot" ? "wecom_bot" : "webhook",
    urls: urls.length ? [...urls] : [""], headersText: headersToText(n.headers),
    ignoreTls: !!n.ignoreTls, enabled: !!n.enabled, monitorEnabled: !!n.monitorEnabled,
    monitorTargets: [...(n.monitorTargets || [])],
  };
  dialog.value = true;
}
function toggleTarget(id: string, checked: any) {
  const arr = form.value.monitorTargets as string[];
  if (checked && !arr.includes(id)) arr.push(id);
  else if (!checked) form.value.monitorTargets = arr.filter((x) => x !== id);
}
async function saveHook() {
  if (saving.value) return;
  normalizeFormUrls();
  const isWecom = form.value.type === "wecom_bot";
  const body = {
    name: form.value.name, type: form.value.type, urls: formUrls(),
    headers: isWecom ? {} : textToHeaders(form.value.headersText),
    ignoreTls: isWecom ? false : !!form.value.ignoreTls,
    enabled: !!form.value.enabled,
    monitorEnabled: !!form.value.monitorEnabled, monitorTargets: form.value.monitorTargets,
  };
  saving.value = true;
  try {
    if (form.value.id) await api.put(`/rest/api/v1/notify-hooks/${form.value.id}`, body);
    else await api.post("/rest/api/v1/notify-hooks", body);
    ElMessage.success(t("notify.saved"));
    dialog.value = false;
    await load();
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("common.operationFailed"));
  } finally { saving.value = false; }
}
async function toggleEnabled(n: any, v: any) {
  try { await api.put(`/rest/api/v1/notify-hooks/${n.id}`, { enabled: !!v }); await load(); }
  catch { ElMessage.error(t("common.operationFailed")); }
}
async function toggleMonitor(n: any, v: any) {
  try { await api.put(`/rest/api/v1/notify-hooks/${n.id}`, { monitorEnabled: !!v }); await load(); }
  catch { ElMessage.error(t("common.operationFailed")); }
}
async function removeHook(n: any) {
  try { await api.delete(`/rest/api/v1/notify-hooks/${n.id}`); ElMessage.success(t("notify.deleted", { name: n.name })); await load(); }
  catch { ElMessage.error(t("common.operationFailed")); }
}

function showTestResponse(data: any, mode = "") {
  testMode.value = mode;
  testError.value = data?.error || (data?.ok === false ? t("notify.fail") : "");
  testDetails.value = data?.details || [];
  testMessage.value = data?.sentMessage || data?.payload?.message || "";
  const rs = Array.isArray(data?.results) ? data.results : (data?.result ? [data.result] : []);
  testResults.value = rs.map((r: any) => ({
    url: r?.request?.url || r?.url || "",
    ok: !!r?.ok,
    statusCode: r?.statusCode || 0,
    elapsedMs: r?.elapsedMs || 0,
    errorCode: r?.errorCode || "",
    errorMessage: r?.errorMessage || "",
  }));
  testDialog.value = true;
}
async function testTarget(n: any, targetId: string) {
  testingId.value = `${targetId}|${n.id}`;
  try {
    const r = await api.post("/rest/api/v1/notify-hooks/test", { hookId: n.id, targetId });
    showTestResponse(r.data);
  } catch (e: any) {
    showTestResponse({ error: e.response?.data?.error || e?.message || String(e) });
  } finally { testingId.value = ""; }
}
function dialogTestBody() {
  const isWecom = form.value.type === "wecom_bot";
  return {
    hookId: form.value.id || undefined,
    name: form.value.name,
    type: form.value.type,
    urls: formUrls(),
    headers: isWecom ? {} : textToHeaders(form.value.headersText),
    ignoreTls: isWecom ? false : !!form.value.ignoreTls,
  };
}
async function testTargetInDialog(targetId: string) {
  normalizeFormUrls();
  testingId.value = `${targetId}|dialog`;
  try {
    const r = await api.post("/rest/api/v1/notify-hooks/test", {
      ...dialogTestBody(),
      targetId,
    });
    showTestResponse(r.data);
  } catch (e: any) {
    showTestResponse({ error: e.response?.data?.error || e?.message || String(e) });
  } finally { testingId.value = ""; }
}

async function postSimulate(body: Record<string, any>, key: string, mode: "ok" | "error") {
  testingId.value = key;
  const label = mode === "ok" ? t("monitor.simulateOk") : t("monitor.simulateFail");
  try {
    const r = await api.post("/rest/api/v1/notify-hooks/test", { ...body, simulate: mode });
    showTestResponse(r.data, label);
  } catch (e: any) {
    showTestResponse({ error: e.response?.data?.error || e?.message || String(e) }, label);
  } finally { testingId.value = ""; }
}
async function simulateTarget(n: any, targetId: string, mode: "ok" | "error") {
  await postSimulate({ hookId: n.id, targetId }, `${targetId}|${n.id}|${mode}`, mode);
}
async function simulateTargetInDialog(targetId: string, mode: "ok" | "error") {
  normalizeFormUrls();
  await postSimulate({
    ...dialogTestBody(),
    targetId,
  }, `${targetId}|dialog|${mode}`, mode);
}

onMounted(load);
</script>

<style lang="scss" scoped>
.notify-page { padding: 24px 32px 130px; max-width: 1200px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; flex-wrap: wrap; gap: 12px;
  h2 { font-size: 28px; font-weight: 700; margin: 0; }
}
.header-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.notify-tip { font-size: 12px; color: var(--fnos-text-tertiary); background: var(--mf-fill-1);
  border: 1px solid var(--mf-border-2); border-left: 3px solid var(--fnos-red);
  border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; line-height: 1.6; }
.section-head { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 12px;
  h3 { font-size: 20px; font-weight: 700; margin: 0; }
  .section-tip { font-size: 12px; color: var(--fnos-text-tertiary); }
}
.grace-tag { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--mf-fill-2); color: var(--fnos-orange); }
.status-panel { background: var(--mf-fill-1); border: 1px solid var(--mf-border-1); border-radius: var(--fnos-radius); padding: 16px; margin-bottom: 24px; }
.status-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 8px; }
.status-item { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: var(--mf-fill-2); border-radius: 8px; font-size: 12px; min-width: 0;
  .status-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: var(--fnos-text-muted);
    &.ok, &.green { background: var(--fnos-green); }
    &.error, &.red, &.down { background: var(--mf-red-text); }
    &.unknown, &.unconfigured { background: var(--fnos-orange); }
    &.disabled { background: var(--fnos-text-muted); }
  }
  .status-name { font-weight: 600; white-space: nowrap; }
  .status-id { color: var(--fnos-text-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .status-state { margin-left: auto; white-space: nowrap; color: var(--fnos-text-tertiary); }
  .status-state.disabled { opacity: 0.75; }
  .status-reason { width: 100%; font-size: 11px; color: var(--mf-red-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
}
.hooks-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(420px, 1fr)); gap: 16px; }
.hook-card { background: var(--mf-fill-1); border: 1px solid var(--mf-border-1); border-radius: var(--fnos-radius); padding: 16px; }
.hook-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px;
  .hook-name { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .flow-flag { width: 8px; height: 8px; border-radius: 50%; background: var(--fnos-red); flex-shrink: 0; &.disabled { background: var(--fnos-text-muted); } }
  .hook-name-text { font-size: 16px; font-weight: 600; }
  .type-tag { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--mf-fill-2); color: var(--fnos-text-secondary); white-space: nowrap; }
  .hook-flags { display: flex; align-items: center; gap: 6px; }
  .switch-label { font-size: 11px; color: var(--fnos-text-tertiary); }
}
.hook-urls { margin-bottom: 10px; }
.hook-url { font-size: 12px; color: var(--fnos-text-secondary); word-break: break-all; line-height: 1.5; }
.hook-targets { margin-bottom: 10px; }
.targets-label { font-size: 11px; color: var(--fnos-text-tertiary); margin-bottom: 6px; }
.target-row { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 12px; min-width: 0; flex-wrap: wrap;
  .target-chip { font-weight: 600; white-space: nowrap; }
  .target-id { color: var(--fnos-text-tertiary); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  .el-button { white-space: nowrap; flex-shrink: 0; margin-left: 0; }
}
.targets-empty { font-size: 12px; color: var(--fnos-text-tertiary); }
.hook-last { font-size: 11px; color: var(--fnos-text-tertiary); margin-bottom: 10px;
  .meta-error { color: var(--mf-red-text); margin-left: 8px; }
}
.hook-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.deliveries { border-top: 1px solid var(--mf-border-2); margin-top: 12px; padding-top: 8px; }
.deliveries-title { font-size: 12px; font-weight: 600; margin-bottom: 6px; }
.delivery-row { display: flex; gap: 8px; align-items: center; font-size: 11px; color: var(--fnos-text-secondary); padding: 3px 0; min-width: 0; }
.delivery-tag { font-size: 10px; padding: 1px 6px; border-radius: 4px; background: var(--mf-fill-2);
  &.ok { color: var(--fnos-green); } &.fail { color: var(--mf-red-text); }
}
.delivery-time { margin-left: auto; color: var(--fnos-text-tertiary); white-space: nowrap; }
.delivery-url { color: var(--fnos-text-tertiary); max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.url-list { width: 100%; }
.url-row { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.url-row .el-input { flex: 1; }
.url-row .url-btn { width: 32px; padding: 0; margin-left: 0; flex-shrink: 0; }
.target-groups { width: 100%; max-height: 320px; overflow: auto; }
.target-group { border: 1px solid var(--mf-border-2); border-radius: 8px; padding: 8px 12px; margin-bottom: 8px; }
.group-title { font-size: 12px; font-weight: 600; margin-bottom: 4px; }
.group-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; flex-wrap: wrap; }
.group-actions { display: flex; align-items: center; gap: 4px; justify-content: flex-end; flex-wrap: wrap; }
.group-hint { font-size: 11px; color: var(--fnos-text-tertiary); margin-left: 6px; }
.form-hint { font-size: 11px; color: var(--fnos-text-tertiary); line-height: 1.5; margin-top: 4px; &.inline { margin-top: 0; margin-left: 10px; } }
.test-error { font-size: 13px; color: var(--mf-red-text); margin-bottom: 10px; }
.test-message { margin-bottom: 10px; }
.test-message-text { font-size: 13px; font-weight: 600; padding: 8px 10px; border-radius: 8px; background: var(--mf-fill-2); word-break: break-all; }
.test-details { margin-bottom: 10px; }
.target-disabled-tag { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--mf-fill-2); color: var(--fnos-text-tertiary); }
.test-result { max-height: 360px; overflow: auto; background: var(--mf-input-bg); border: 1px solid var(--mf-border-2);
  border-radius: 8px; padding: 10px; font-size: 11px; line-height: 1.5; white-space: pre-wrap; word-break: break-all; }
@media (max-width: 768px) {
  .notify-page { padding: 20px 16px; }
  .hooks-list, .status-list { grid-template-columns: 1fr; }
}
</style>
