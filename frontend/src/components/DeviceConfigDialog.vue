<template>
  <el-dialog
    :model-value="modelValue"
    :title="t('groups.pluginConfig')"
    width="460px"
    :append-to-body="true"
    @update:model-value="(v: boolean) => emit('update:modelValue', v)"
    @open="load"
  >
    <div v-if="loading" v-loading="true" style="height: 96px" />
    <el-empty v-else-if="!supported" :description="t('groups.pluginConfigUnsupported')" :image-size="64" />
    <el-form v-else label-width="150px" label-position="left">
      <el-form-item v-for="f in schema" :key="f.key" :label="f.label">
        <el-switch v-if="f.type === 'switch'" v-model="values[f.key]" />
        <el-input-number v-else-if="f.type === 'number'" v-model="values[f.key]" style="width: 100%" />
        <el-select
          v-else-if="f.type === 'select' || f.type === 'radio'"
          v-model="values[f.key]"
          style="width: 100%"
        >
          <el-option v-for="o in f.options || []" :key="o.value" :label="o.label" :value="o.value" />
        </el-select>
        <el-select v-else-if="f.type === 'multiselect'" v-model="values[f.key]" multiple style="width: 100%">
          <el-option v-for="o in f.options || []" :key="o.value" :label="o.label" :value="o.value" />
        </el-select>
        <el-input v-else-if="f.type === 'text' || f.type === 'url'" v-model="values[f.key]" />
        <div v-else class="config-help">{{ f.type }}</div>
        <div v-if="f.help" class="config-help">{{ f.help }}</div>
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</el-button>
      <el-button type="primary" :loading="saving" :disabled="!supported" @click="save">
        {{ t('groups.outputSave') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
// 设备级配置弹窗(阶段 5.7):完全按插件返回的 schema 动态渲染。
// 插件未实现 getDeviceConfigSchema → supported:false → 只显示「不支持」,零新增字段。
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage } from "element-plus";
import api from "@/api";

interface ConfigField {
  key: string;
  label: string;
  type: string;
  required?: boolean;
  default?: unknown;
  options?: { label: string; value: string }[];
  help?: string;
}

const props = defineProps<{ modelValue: boolean; peerId: string }>();
const emit = defineEmits<{ (e: "update:modelValue", v: boolean): void; (e: "saved"): void }>();
const { t } = useI18n();

const loading = ref(false);
const saving = ref(false);
const supported = ref(false);
const schema = ref<ConfigField[]>([]);
const values = ref<Record<string, any>>({});

function errorText(e: any): string {
  return e?.response?.data?.error || e?.message || String(e);
}

function applyDefaults() {
  const next: Record<string, any> = {};
  for (const f of schema.value) {
    if (f.type === "action") continue;
    if (f.default !== undefined) next[f.key] = f.default;
  }
  values.value = next;
}

async function load() {
  if (!props.peerId) return;
  loading.value = true;
  supported.value = false;
  schema.value = [];
  values.value = {};
  try {
    const res = await api.get(`/v1/peers/${encodeURIComponent(props.peerId)}/device-config`);
    supported.value = !!res.data?.supported;
    schema.value = Array.isArray(res.data?.schema) ? res.data.schema : [];
    applyDefaults();
    if (res.data?.config && typeof res.data.config === "object") {
      values.value = { ...values.value, ...res.data.config };
    }
  } catch (e: any) {
    ElMessage.error(errorText(e) || t("groups.pluginConfigLoadFailed"));
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (saving.value) return;
  saving.value = true;
  try {
    await api.put(`/v1/peers/${encodeURIComponent(props.peerId)}/device-config`, { config: values.value });
    ElMessage.success(t("groups.pluginConfigSaved"));
    emit("saved");
    emit("update:modelValue", false);
  } catch (e: any) {
    ElMessage.error(errorText(e) || t("groups.pluginConfigSaveFailed"));
  } finally {
    saving.value = false;
  }
}

watch(
  () => props.peerId,
  () => {
    if (props.modelValue) void load();
  },
);
</script>

<style scoped>
.config-help {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.4;
  margin-top: 2px;
}
</style>
