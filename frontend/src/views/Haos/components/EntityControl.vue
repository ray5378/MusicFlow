<template>
  <div v-if="showControls" class="haos-ctl" :class="{ 'haos-ctl--disabled': disabled }" @click.stop>
    <!-- 通用开关 -->
    <div v-if="cap.toggle" class="haos-ctl-row">
      <el-switch
        :model-value="isOn"
        :disabled="disabled || busy"
        :loading="busy && pendingKind === 'toggle'"
        @update:model-value="onToggle"
      />
      <span class="haos-ctl-hint" v-if="disabled">{{ disabledReason }}</span>
    </div>

    <!-- 风扇百分比 -->
    <div v-if="cap.fanPercentage" class="haos-ctl-row haos-ctl-row--slider">
      <el-slider
        :model-value="fanPct"
        :min="0"
        :max="100"
        size="small"
        :disabled="disabled || busy"
        @update:model-value="onFanPctInput"
        @change="onFanPctCommit"
      />
      <span class="haos-ctl-val">{{ fanPct }}%</span>
    </div>

    <!-- 灯:亮度 / 色温 / 颜色 -->
    <div v-if="cap.brightness && isLightOn" class="haos-ctl-row haos-ctl-row--slider">
      <el-slider
        :model-value="brightnessPct"
        :min="0"
        :max="100"
        size="small"
        :disabled="disabled || busy"
        @update:model-value="onBrightnessInput"
        @change="onBrightnessCommit"
      />
      <span class="haos-ctl-val">{{ brightnessPct }}%</span>
    </div>
    <div v-if="cap.colorTemp && isLightOn" class="haos-ctl-row haos-ctl-row--slider">
      <el-slider
        :model-value="colorTempValue"
        :min="colorTempMin"
        :max="colorTempMax"
        :step="1"
        size="small"
        :disabled="disabled || busy"
        @update:model-value="onColorTempInput"
        @change="onColorTempCommit"
      />
      <span class="haos-ctl-val">{{ colorTempValue }}K</span>
    </div>
    <div v-if="cap.color && isLightOn" class="haos-ctl-row haos-ctl-swatches">
      <button
        v-for="preset in RGB_PRESETS"
        :key="preset.key"
        type="button"
        class="haos-ctl-swatch"
        :class="'haos-ctl-swatch--' + preset.key"
        :disabled="disabled || busy"
        :title="preset.key"
        :aria-label="preset.key"
        @click="run('set_color', preset.rgb, 'color')"
      />
    </div>

    <!-- 温控 -->
    <template v-if="entity.domain === 'climate'">
      <div class="haos-ctl-row">
        <el-input-number
          :model-value="targetTemp"
          :min="cap.temperatureRange.min"
          :max="cap.temperatureRange.max"
          :step="cap.temperatureRange.step"
          size="small"
          controls-position="right"
          :disabled="disabled || busy"
          @change="onTargetTempChange"
        />
        <span class="haos-ctl-unit">{{ tempUnit }}</span>
      </div>
      <div v-if="cap.hvacModes.length" class="haos-ctl-row">
        <el-select
          :model-value="entity.state"
          size="small"
          :disabled="disabled || busy"
          @change="onHvacModeChange"
        >
          <el-option v-for="mode in cap.hvacModes" :key="mode" :label="mode" :value="mode" />
        </el-select>
      </div>
      <div v-if="cap.fanModes.length" class="haos-ctl-row">
        <el-select
          :model-value="String(entity.attributes.fan_mode ?? '')"
          size="small"
          :disabled="disabled || busy"
          @change="onFanModeChange"
        >
          <el-option v-for="mode in cap.fanModes" :key="mode" :label="mode" :value="mode" />
        </el-select>
      </div>
      <div v-if="cap.presetModes.length" class="haos-ctl-row">
        <el-select
          :model-value="String(entity.attributes.preset_mode ?? '')"
          size="small"
          :disabled="disabled || busy"
          @change="onPresetModeChange"
        >
          <el-option v-for="mode in cap.presetModes" :key="mode" :label="mode" :value="mode" />
        </el-select>
      </div>
    </template>

    <!-- 窗帘 -->
    <template v-if="cap.cover">
      <div class="haos-ctl-row">
        <el-button size="small" :disabled="disabled || busy" @click="run('open_cover', undefined, 'cover')">
          {{ t("haos.control.open") }}
        </el-button>
        <el-button size="small" :disabled="disabled || busy" @click="run('stop_cover', undefined, 'cover')">
          {{ t("haos.control.stop") }}
        </el-button>
        <el-button size="small" :disabled="disabled || busy" @click="run('close_cover', undefined, 'cover')">
          {{ t("haos.control.close") }}
        </el-button>
      </div>
      <div v-if="cap.coverPosition" class="haos-ctl-row haos-ctl-row--slider">
        <el-slider
          :model-value="coverPosition"
          :min="0"
          :max="100"
          size="small"
          :disabled="disabled || busy"
          @update:model-value="onCoverPositionInput"
          @change="onCoverPositionCommit"
        />
        <span class="haos-ctl-val">{{ coverPosition }}%</span>
      </div>
    </template>

    <!-- 媒体播放 -->
    <template v-if="cap.media">
      <div class="haos-ctl-row haos-ctl-row--media">
        <el-button size="small" circle :disabled="disabled || busy" :aria-label="t('haos.control.prev')" @click="run('media_previous_track', undefined, 'media')">
          <MfIcon name="SkipBack" :size="14" />
        </el-button>
        <el-button size="small" circle :disabled="disabled || busy" :aria-label="t('haos.control.playPause')" @click="run('media_play_pause', undefined, 'media')">
          <MfIcon :name="isMediaPlaying ? 'Pause' : 'Play'" :size="14" />
        </el-button>
        <el-button size="small" circle :disabled="disabled || busy" :aria-label="t('haos.control.next')" @click="run('media_next_track', undefined, 'media')">
          <MfIcon name="SkipForward" :size="14" />
        </el-button>
        <el-button v-if="cap.mute" size="small" circle :disabled="disabled || busy" :aria-label="t('haos.control.mute')" @click="onToggleMute">
          <MfIcon :name="isMuted ? 'VolumeX' : 'Volume2'" :size="14" />
        </el-button>
      </div>
      <div v-if="cap.mediaSources.length" class="haos-ctl-row">
        <el-select
          :model-value="String(entity.attributes.source ?? '')"
          size="small"
          :disabled="disabled || busy"
          :placeholder="t('haos.control.source')"
          @change="onSourceChange"
        >
          <el-option v-for="src in cap.mediaSources" :key="src" :label="src" :value="src" />
        </el-select>
      </div>
      <div v-if="cap.volume" class="haos-ctl-row haos-ctl-row--slider">
        <el-slider
          :model-value="volumePct"
          :min="0"
          :max="100"
          size="small"
          :disabled="disabled || busy"
          @update:model-value="onVolumeInput"
          @change="onVolumeCommit"
        />
        <span class="haos-ctl-val">{{ volumePct }}%</span>
      </div>
    </template>

    <!-- 门锁 -->
    <div v-if="cap.lock" class="haos-ctl-row">
      <el-button
        size="small"
        :type="lockState === 'locked' ? 'default' : 'primary'"
        plain
        :disabled="disabled || busy"
        @click="onToggleLock"
      >
        {{ lockState === "locked" ? t("haos.control.unlock") : t("haos.control.lock") }}
      </el-button>
    </div>

    <!-- 场景 / 脚本 / 按钮 -->
    <div v-if="cap.push" class="haos-ctl-row">
      <el-button size="small" type="primary" plain :disabled="disabled || busy" @click="run(cap.pushAction, undefined, 'push')">
        {{ pushLabel }}
      </el-button>
    </div>

    <!-- 数值 -->
    <div v-if="cap.number" class="haos-ctl-row">
      <el-input-number
        :model-value="numberValue"
        :min="cap.numberRange.min"
        :max="cap.numberRange.max"
        :step="cap.numberRange.step"
        size="small"
        controls-position="right"
        :disabled="disabled || busy"
        @change="onNumberChange"
      />
    </div>

    <!-- 下拉选项 -->
    <div v-if="cap.selectOptions.length" class="haos-ctl-row">
      <el-select :model-value="entity.state" size="small" :disabled="disabled || busy" @change="onSelectOptionChange">
        <el-option v-for="opt in cap.selectOptions" :key="opt" :label="opt" :value="opt" />
      </el-select>
    </div>

    <!-- 文本 -->
    <div v-if="cap.text" class="haos-ctl-row">
      <el-input
        v-model="textDraft"
        size="small"
        :maxlength="cap.textMax"
        :disabled="disabled || busy"
        @keyup.enter="onTextSubmit"
      />
      <el-button size="small" :disabled="disabled || busy" @click="onTextSubmit">{{ t("haos.control.submit") }}</el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { isEntityUnavailable } from "../format";
import { RGB_PRESETS, getEntityCapabilities } from "../entityControl";
import { useHaosStore } from "../store";
import type { HaEntity } from "../types";

const props = defineProps<{ entity: HaEntity }>();
const { t } = useI18n();
const store = useHaosStore();

const cap = computed(() => getEntityCapabilities(props.entity, store.status.toggleDomains ?? []));
const connected = computed(() => store.status.connected);
const unavailable = computed(() => isEntityUnavailable(props.entity));
const disabled = computed(() => !connected.value || unavailable.value);
const disabledReason = computed(() => (!connected.value ? t("haos.control.notConnected") : t("haos.control.entityUnavailable")));
const busy = ref(false);
const pendingKind = ref("");

const attrs = computed<Record<string, any>>(() => props.entity.attributes || {});
const isLightOn = computed(() => props.entity.domain === "light" && props.entity.state === "on");

// 开关乐观状态:点击即切换视觉,等 WS 推送/动作失败/超时后回退到实体真实状态。
const optimisticOn = ref<boolean | null>(null);
let optimisticTimer: ReturnType<typeof setTimeout> | null = null;
const isOn = computed(() => (optimisticOn.value !== null ? optimisticOn.value : props.entity.state === "on"));

function clearOptimisticOn(): void {
  if (optimisticTimer) {
    clearTimeout(optimisticTimer);
    optimisticTimer = null;
  }
  optimisticOn.value = null;
}
watch(() => props.entity.state, clearOptimisticOn);
onBeforeUnmount(clearOptimisticOn);
const isMediaPlaying = computed(() => props.entity.state === "playing");

// 静音 / 门锁的乐观状态:避免 WS 回推前快速二次点击基于旧状态发错动作;超时回退真实状态。
const mutedOptimistic = ref<boolean | null>(null);
let mutedTimer: ReturnType<typeof setTimeout> | null = null;
const isMuted = computed(() => (mutedOptimistic.value !== null ? mutedOptimistic.value : !!attrs.value.is_volume_muted));
function clearMutedOptimistic(): void {
  if (mutedTimer) {
    clearTimeout(mutedTimer);
    mutedTimer = null;
  }
  mutedOptimistic.value = null;
}
watch(() => attrs.value.is_volume_muted, clearMutedOptimistic);

const lockOptimistic = ref<string | null>(null);
let lockTimer: ReturnType<typeof setTimeout> | null = null;
const lockState = computed(() => lockOptimistic.value ?? props.entity.state);
function clearLockOptimistic(): void {
  if (lockTimer) {
    clearTimeout(lockTimer);
    lockTimer = null;
  }
  lockOptimistic.value = null;
}
watch(() => props.entity.state, clearLockOptimistic);
onBeforeUnmount(() => {
  clearMutedOptimistic();
  clearLockOptimistic();
});
const tempUnit = computed(() => (typeof attrs.value.unit_of_measurement === "string" ? attrs.value.unit_of_measurement : "°C"));

const showControls = computed(() => {
  const c = cap.value;
  if (c.toggle || c.push || c.cover || c.media || c.lock || c.number || c.text) return true;
  if (c.selectOptions.length || c.hvacModes.length) return true;
  if (c.brightness || c.colorTemp || c.color || c.fanPercentage) return true;
  if (props.entity.domain === "climate") return true;
  return false;
});

const pushLabel = computed(() => {
  if (props.entity.domain === "button" || props.entity.domain === "input_button") return t("haos.control.press");
  return t("haos.control.activate");
});

// ---- 本地拖动值(避免等待 WS 推送时滑块回弹) ----
const brightnessDraft = ref<number | null>(null);
const colorTempDraft = ref<number | null>(null);
const fanPctDraft = ref<number | null>(null);
const coverPosDraft = ref<number | null>(null);
const volumeDraft = ref<number | null>(null);
const tempDraft = ref<number | null>(null);
const textDraft = ref(String(attrs.value[props.entity.domain === "text" || props.entity.domain === "input_text" ? "value" : "state"] ?? ""));

watch(
  () => [props.entity.state, attrs.value.brightness, attrs.value.color_temp_kelvin, attrs.value.percentage, attrs.value.current_position, attrs.value.volume_level, attrs.value.temperature],
  () => {
    brightnessDraft.value = null;
    colorTempDraft.value = null;
    fanPctDraft.value = null;
    coverPosDraft.value = null;
    volumeDraft.value = null;
    tempDraft.value = null;
  },
);
watch(
  () => props.entity.entity_id,
  () => {
    textDraft.value = String(attrs.value.value ?? "");
  },
);

const brightnessPct = computed(() => {
  if (brightnessDraft.value !== null) return brightnessDraft.value;
  const b = Number(attrs.value.brightness ?? 0);
  return Math.max(0, Math.min(100, Math.round((b / 255) * 100)));
});
const colorTempMin = computed(() => Number(attrs.value.min_color_temp_kelvin ?? 2000));
const colorTempMax = computed(() => Number(attrs.value.max_color_temp_kelvin ?? 6500));
const colorTempValue = computed(() => {
  if (colorTempDraft.value !== null) return colorTempDraft.value;
  return Number(attrs.value.color_temp_kelvin ?? Math.round((colorTempMin.value + colorTempMax.value) / 2));
});
const fanPct = computed(() => {
  if (fanPctDraft.value !== null) return fanPctDraft.value;
  return Math.round(Number(attrs.value.percentage ?? 0));
});
const targetTemp = computed(() => {
  if (tempDraft.value !== null) return tempDraft.value;
  return Number(attrs.value.temperature ?? attrs.value.current_temperature ?? 20);
});
const coverPosition = computed(() => {
  if (coverPosDraft.value !== null) return coverPosDraft.value;
  return Math.round(Number(attrs.value.current_position ?? 0));
});
const volumePct = computed(() => {
  if (volumeDraft.value !== null) return volumeDraft.value;
  return Math.round(Number(attrs.value.volume_level ?? 0) * 100);
});
const numberValue = computed(() => Number(props.entity.state) || 0);

function toNumber(v: unknown): number {
  if (Array.isArray(v)) return Number(v[0]);
  return Number(v);
}

async function run(action: string, value?: unknown, kind = "act"): Promise<boolean> {
  if (disabled.value || busy.value) return false;
  busy.value = true;
  pendingKind.value = kind;
  try {
    return await store.runAction(props.entity.entity_id, action, value);
  } finally {
    busy.value = false;
    pendingKind.value = "";
  }
}

async function onToggleMute(): Promise<void> {
  if (disabled.value || busy.value) return;
  const want = !isMuted.value;
  if (mutedTimer) clearTimeout(mutedTimer);
  mutedOptimistic.value = want;
  mutedTimer = setTimeout(clearMutedOptimistic, 3000);
  const ok = await run("volume_mute", want, "media");
  if (!ok) clearMutedOptimistic();
}

async function onToggleLock(): Promise<void> {
  if (disabled.value || busy.value) return;
  const action = lockState.value === "locked" ? "unlock" : "lock";
  if (lockTimer) clearTimeout(lockTimer);
  lockOptimistic.value = action === "unlock" ? "unlocked" : "locked";
  lockTimer = setTimeout(clearLockOptimistic, 3000);
  const ok = await run(action, undefined, "lock");
  if (!ok) clearLockOptimistic();
}

async function onToggle(next: unknown): Promise<void> {
  if (disabled.value || busy.value) return;
  const want = !!next;
  if (optimisticTimer) clearTimeout(optimisticTimer);
  optimisticOn.value = want;
  // 若实体状态长时间未被 WS 推送变更(如不反映状态的虚拟实体),超时回退到真实状态
  optimisticTimer = setTimeout(() => {
    if (optimisticOn.value !== null) clearOptimisticOn();
  }, 3000);
  const ok = await run("toggle", undefined, "toggle");
  if (!ok) clearOptimisticOn();
}

function onBrightnessInput(v: unknown) {
  brightnessDraft.value = toNumber(v);
}
function onBrightnessCommit(v: unknown) {
  const pct = toNumber(v);
  brightnessDraft.value = pct;
  void run("set_brightness", Math.round((pct / 100) * 255), "brightness");
}
function onColorTempInput(v: unknown) {
  colorTempDraft.value = toNumber(v);
}
function onColorTempCommit(v: unknown) {
  const k = toNumber(v);
  colorTempDraft.value = k;
  void run("set_color_temp", Math.round(k), "colorTemp");
}
function onFanPctInput(v: unknown) {
  fanPctDraft.value = toNumber(v);
}
function onFanPctCommit(v: unknown) {
  const pct = toNumber(v);
  fanPctDraft.value = pct;
  void run("set_percentage", Math.round(pct), "fan");
}
function onCoverPositionInput(v: unknown) {
  coverPosDraft.value = toNumber(v);
}
function onCoverPositionCommit(v: unknown) {
  const pos = toNumber(v);
  coverPosDraft.value = pos;
  void run("set_position", Math.round(pos), "cover");
}
function onVolumeInput(v: unknown) {
  volumeDraft.value = toNumber(v);
}
function onVolumeCommit(v: unknown) {
  const pct = toNumber(v);
  volumeDraft.value = pct;
  void run("volume_set", Math.round(pct) / 100, "volume");
}
function onTargetTempChange(v: unknown) {
  if (v === undefined || v === null) return;
  tempDraft.value = Number(v);
  void run("set_temperature", Number(v), "temp");
}
function onHvacModeChange(v: unknown) {
  if (typeof v === "string") void run("set_hvac_mode", v, "mode");
}
function onFanModeChange(v: unknown) {
  if (typeof v === "string") void run("set_fan_mode", v, "mode");
}
function onPresetModeChange(v: unknown) {
  if (typeof v === "string") void run("set_preset_mode", v, "mode");
}
function onSourceChange(v: unknown) {
  if (typeof v === "string") void run("select_source", v, "source");
}
function onNumberChange(v: unknown) {
  if (v === undefined || v === null) return;
  void run("set_value", Number(v), "number");
}
function onSelectOptionChange(v: unknown) {
  if (typeof v === "string") void run("select_option", v, "select");
}
function onTextSubmit() {
  void run("set_value", textDraft.value, "text");
}
</script>

<style lang="scss" scoped>
.haos-ctl {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  min-width: 0;
}
.haos-ctl--disabled {
  opacity: 0.72;
}
.haos-ctl-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 24px;
  min-width: 0;
}
.haos-ctl-row--slider {
  gap: 10px;
}
.haos-ctl-row--slider :deep(.el-slider) {
  flex: 1;
  min-width: 0;
}
.haos-ctl-row--media {
  flex-wrap: wrap;
  gap: 4px;
}
.haos-ctl-row :deep(.el-select) {
  width: 100%;
}
.haos-ctl-row :deep(.el-input-number) {
  width: 128px;
}
.haos-ctl-val {
  flex: 0 0 auto;
  min-width: 40px;
  text-align: right;
  font-size: 12px;
  color: var(--fnos-text-secondary);
  font-variant-numeric: tabular-nums;
}
.haos-ctl-unit {
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-ctl-hint {
  font-size: 12px;
  color: var(--fnos-text-tertiary);
}
.haos-ctl-swatches {
  flex-wrap: wrap;
  gap: 6px;
}
.haos-ctl-swatch {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 1px solid var(--mf-border-3);
  padding: 0;
  cursor: pointer;
  appearance: none;
  transition: transform 0.12s ease;
}
.haos-ctl-swatch:hover {
  transform: scale(1.12);
}
.haos-ctl-swatch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.haos-ctl-swatch--red { background: var(--fnos-red); }
.haos-ctl-swatch--orange { background: var(--fnos-orange); }
.haos-ctl-swatch--yellow { background: var(--fnos-yellow); }
.haos-ctl-swatch--green { background: var(--fnos-green); }
.haos-ctl-swatch--cyan { background: var(--fnos-cyan); }
.haos-ctl-swatch--blue { background: var(--fnos-blue); }
.haos-ctl-swatch--purple { background: var(--fnos-purple); }
.haos-ctl-swatch--pink { background: var(--fnos-pink); }
</style>
