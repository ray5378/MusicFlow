<template>
  <el-dialog
    :model-value="modelValue"
    :append-to-body="true"
    :width="enlarged ? '96vw' : '980px'"
    :fullscreen="mobile"
    class="haos-dialog haos-hacard"
    :close-on-click-modal="false"
    @update:model-value="onVisibleChange"
    @open="initDraft"
  >
    <template #header>
      <div class="haos-hacard__header">
        <span class="haos-hacard__title">{{ t("haos.wall.cardConfig", { type: t("haos.cards." + type) }) }}</span>
        <el-button v-if="!mobile" size="small" text @click="enlarged = !enlarged">
          {{ t(enlarged ? "haos.wall.shrink" : "haos.wall.enlarge") }}
        </el-button>
      </div>
    </template>

    <div v-if="draft" class="haos-hacard__body">
      <!-- 左侧:HA 按钮卡片配置表单(实体 → 名称 → 图标/高度/颜色 → 显示项 → 互动) -->
      <div class="haos-hacard__form">
        <div v-if="type !== 'heading'" class="haos-field">
          <span class="haos-field__label">{{ t("haos.editor.entities") }}</span>
          <div class="haos-field__inline">
            <el-button size="small" @click="entityPickerOpen = true">
              <MfIcon name="Plus" :size="13" />{{ t("haos.editor.pickEntity") }}
            </el-button>
            <span class="haos-field__hint">{{ entityIds.map(entityLabel).join("、") || t("haos.editor.noEntity") }}</span>
          </div>
          <div v-if="entityIds.length > 1" class="haos-hacard__chips">
            <span v-for="id in entityIds" :key="id" class="haos-hacard__chip">
              {{ entityLabel(id) }}
              <button type="button" @click="removeEntity(id)">×</button>
            </span>
          </div>
        </div>

        <div class="haos-field">
          <span class="haos-field__label">{{ t("haos.editor.title") }}</span>
          <el-input v-model="draftTitle" maxlength="100" :placeholder="t('haos.editor.titlePlaceholder')" />
        </div>

        <div class="haos-field">
          <span class="haos-field__label">{{ t("haos.editor.icon") }}</span>
          <div class="haos-field__inline">
            <span class="haos-hacard__icon-preview"><HaosIcon :name="cardIconPreview" :size="22" /></span>
            <el-button size="small" @click="openIconPicker({ kind: 'card' })">{{ t("haos.editor.pickIcon") }}</el-button>
            <el-button v-if="draft.icon" size="small" text @click="draft.icon = ''">{{ t("haos.editor.restoreDefault") }}</el-button>
          </div>
        </div>

        <div class="haos-hacard__grid">
          <label class="haos-field">
            <span class="haos-field__label">{{ t("haos.wall.iconHeight") }}</span>
            <el-input-number v-model="draftIconHeight" :min="28" :max="64" :step="2" size="small" />
          </label>
          <label class="haos-field">
            <span class="haos-field__label">{{ t("haos.wall.color") }}</span>
            <el-select v-model="draftColor" size="small">
              <el-option v-for="c in COLOR_OPTIONS" :key="c.value" :label="t(c.labelKey)" :value="c.value" />
            </el-select>
          </label>
          <label v-if="draftColor === 'custom'" class="haos-field">
            <span class="haos-field__label">{{ t("haos.wall.colorCustom") }}</span>
            <el-input v-model="draftCustomColor" size="small" placeholder="#RRGGBB" maxlength="7" />
          </label>
        </div>

        <div class="haos-hacard__switches">
          <el-switch v-model="draftShowName" :active-text="t('haos.wall.showName')" />
          <el-switch v-model="draftShowState" :active-text="t('haos.wall.showState')" />
          <el-switch v-model="draftShowIcon" :active-text="t('haos.wall.showIcon')" />
        </div>

        <el-collapse class="haos-hacard__collapse">
          <el-collapse-item :title="t('haos.wall.interactions')" name="interactions">
            <div class="haos-field">
              <span class="haos-field__label">{{ t("haos.wall.tapAction") }}</span>
              <span class="haos-field__hint">{{ t("haos.wall.tapAuto") }}</span>
            </div>
          </el-collapse-item>
          <el-collapse-item :title="t('haos.editor.entityOverride')" name="override">
            <div v-for="id in entityIds" :key="id" class="haos-hacard__grid">
              <label class="haos-field">
                <span class="haos-field__label">{{ t("haos.editor.entityOverrideName") }} · {{ entityLabel(id) }}</span>
                <el-input
                  size="small"
                  :model-value="entityOverrideDraft[id]?.name ?? ''"
                  :placeholder="t('haos.editor.namePlaceholder')"
                  @update:model-value="(v: string) => setOverrideName(id, String(v))"
                />
              </label>
              <label class="haos-field">
                <span class="haos-field__label">{{ t("haos.editor.entityOverrideIcon") }}</span>
                <div class="haos-field__inline">
                  <el-button size="small" @click="openIconPicker({ kind: 'entity', entityId: id })">
                    <HaosIcon :name="overrideIconPreview(id)" :size="16" />{{ t("haos.editor.pickIcon") }}
                  </el-button>
                  <el-button v-if="entityOverrideDraft[id]" size="small" text @click="delete entityOverrideDraft[id]">
                    {{ t("haos.editor.restoreDefault") }}
                  </el-button>
                </div>
              </label>
            </div>
          </el-collapse-item>
        </el-collapse>
      </div>

      <!-- 右侧:HA 式实时预览 -->
      <div class="haos-hacard__preview">
        <div class="haos-hacard__preview-title">{{ t("haos.wall.preview") }}</div>
        <div class="haos-hacard__preview-stage">
          <IconWallCell
            v-if="previewCard.type === 'tile' || previewCard.type === 'button'"
            :card="previewCard"
            :square="square"
            preview
          />
          <CardHost v-else :card="previewCard" :editing="false" :zoomable="false" />
        </div>
      </div>
    </div>

    <template #footer>
      <el-button @click="onCancel">{{ t("haos.editor.cancel") }}</el-button>
      <el-button type="primary" :disabled="!canSubmit || (mode === 'edit' && !dirty)" @click="onSubmit">
        {{ t("haos.editor.save") }}
      </el-button>
    </template>
  </el-dialog>

  <EntityPicker
    v-model="entityPickerOpen"
    :multiple="type === 'entities'"
    :selected="entityIds"
    :locked-ids="type === 'entities' ? entityIds : []"
    @confirm="onEntitiesPicked"
  />
  <IconPicker
    v-model="iconPickerOpen"
    :current="iconPickerCurrent"
    :domain="iconPickerDomain"
    :entity="iconPickerEntity"
    @select="onIconSelected"
  />
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessageBox } from "element-plus";
import HaosIcon from "./HaosIcon.vue";
import IconWallCell from "./IconWallCell.vue";
import CardHost from "./CardHost.vue";
import EntityPicker from "./EntityPicker.vue";
import IconPicker from "./IconPicker.vue";
import { HAOS_CARD_DEFAULT_SIZE, HAOS_GRID_COLS, genHaosId } from "../grid";
import { cleanOverride, domainDefaultIcon, resolveEntityIcon, resolveEntityName } from "../iconMap";
import { useHaosStore } from "../store";
import type { HaosCard, HaosCardColor, HaosCardType, HaosEntityOverride, HaosRowOverride } from "../types";

type IconTarget = { kind: "card" } | { kind: "entity"; entityId: string };

const COLOR_OPTIONS: Array<{ value: string; labelKey: string }> = [
  { value: "state", labelKey: "haos.wall.colorState" },
  { value: "none", labelKey: "haos.wall.colorNone" },
  { value: "amber", labelKey: "haos.wall.colorAmber" },
  { value: "red", labelKey: "haos.wall.colorRed" },
  { value: "orange", labelKey: "haos.wall.colorOrange" },
  { value: "green", labelKey: "haos.wall.colorGreen" },
  { value: "blue", labelKey: "haos.wall.colorBlue" },
  { value: "purple", labelKey: "haos.wall.colorPurple" },
  { value: "cyan", labelKey: "haos.wall.colorCyan" },
  { value: "custom", labelKey: "haos.wall.colorCustom" },
];

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    mode: "add" | "edit";
    cardType?: HaosCardType;
    card?: HaosCard | null;
    initialEntities?: string[];
    mobile?: boolean;
    square?: boolean;
  }>(),
  { cardType: "tile", card: null, initialEntities: () => [], mobile: false, square: true },
);
const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "submit", card: HaosCard): void;
}>();

const { t } = useI18n();
const store = useHaosStore();
const enlarged = ref(false);
const entityPickerOpen = ref(false);
const iconPickerOpen = ref(false);
const iconTarget = ref<IconTarget>({ kind: "card" });
const draft = ref<HaosCard | null>(null);
const baseline = ref("");
const entityOverrideDraft = reactive<Record<string, HaosEntityOverride>>({});
const rowNames = reactive<Record<string, string>>({});
const rowIcons = reactive<Record<string, string>>({});
const customColor = ref("");
/** 保存提交后关闭弹窗不应再走取消路径的脏数据确认 */
const suppressCancel = ref(false);

const type = computed(() => draft.value?.type ?? props.cardType);
const entityIds = computed<string[]>(() => draft.value?.entities ?? []);
const dirty = computed(() => JSON.stringify(draft.value) !== baseline.value);
const canSubmit = computed(() => {
  if (!draft.value) return false;
  return type.value === "heading" ? true : entityIds.value.length >= 1;
});

const draftTitle = computed({
  get: () => draft.value?.title ?? "",
  set: (v: string) => { if (draft.value) draft.value.title = v; },
});
const draftShowName = computed({
  get: () => draft.value?.showName !== false,
  set: (v: boolean) => { if (draft.value) draft.value.showName = v; },
});
const draftShowState = computed({
  get: () => draft.value?.showState === true,
  set: (v: boolean) => { if (draft.value) draft.value.showState = v; },
});
const draftShowIcon = computed({
  get: () => draft.value?.showIcon !== false,
  set: (v: boolean) => { if (draft.value) draft.value.showIcon = v; },
});
const draftIconHeight = computed({
  get: () => draft.value?.iconHeight ?? 40,
  set: (v: number) => { if (draft.value) draft.value.iconHeight = Math.min(64, Math.max(28, Math.round(v || 40))); },
});
const draftColor = computed({
  get: () => {
    const c = draft.value?.color ?? "state";
    return COLOR_OPTIONS.some((o) => o.value === c) ? c : "custom";
  },
  set: (v: string) => {
    if (!draft.value) return;
    if (v === "custom") draft.value.color = customColor.value || "#FFAA00"; // theme-exempt: HA 自定义卡片颜色的默认 hex，非主题皮肤配色
    else { draft.value.color = v as HaosCardColor; customColor.value = ""; }
  },
});
const draftCustomColor = computed({
  get: () => customColor.value,
  set: (v: string) => {
    customColor.value = v;
    if (draft.value && /^#[0-9a-fA-F]{6}$/.test(v)) draft.value.color = v;
  },
});

const cardIconPreview = computed(() => {
  if (draft.value?.icon) return draft.value.icon;
  const first = entityIds.value[0];
  if (first) {
    const e = store.getEntity(first);
    if (e) return resolveEntityIcon(e, { entity: entityOverrideDraft[first], row: cardRow(first) });
  }
  return "mdi:home";
});

const iconPickerCurrent = computed(() => {
  const target = iconTarget.value;
  return target.kind === "card" ? draft.value?.icon ?? "" : entityOverrideDraft[target.entityId]?.icon ?? "";
});
const iconPickerDomain = computed(() => {
  const target = iconTarget.value;
  const id = target.kind === "card" ? entityIds.value[0] : target.entityId;
  return id ? store.getEntity(id)?.domain ?? "" : "";
});
const iconPickerEntity = computed(() => {
  const target = iconTarget.value;
  const id = target.kind === "card" ? entityIds.value[0] : target.entityId;
  return id ? store.getEntity(id) ?? null : null;
});

/** 预览卡片:合并表单草稿中的标题/图标/显示项/覆盖,但不修改 store。 */
const previewCard = computed<HaosCard>(() => {
  const base = draft.value;
  if (!base) return { id: "preview", type: type.value, x: 0, y: 0, w: 4, h: 2 };
  const out: HaosCard = { ...base };
  const rows: Record<string, HaosRowOverride> = { ...(base.rows ?? {}) };
  for (const id of entityIds.value) {
    const ov = entityOverrideDraft[id];
    if (ov?.name || ov?.icon) rows[id] = { ...(rows[id] ?? {}), ...(ov.name ? { name: ov.name } : {}), ...(ov.icon ? { icon: ov.icon } : {}) };
    else if (!rowNames[id] && !rowIcons[id]) delete rows[id];
  }
  out.rows = rows;
  return out;
});

function entityLabel(id: string): string {
  const e = store.getEntity(id);
  return e ? resolveEntityName(e, { entity: entityOverrideDraft[id] }) : id;
}
function cardRow(id: string): HaosRowOverride | undefined {
  const name = rowNames[id];
  const icon = rowIcons[id];
  return name || icon ? { ...(name ? { name } : {}), ...(icon ? { icon } : {}) } : undefined;
}
function overrideIconPreview(id: string): string {
  const ov = entityOverrideDraft[id];
  if (ov?.icon) return ov.icon;
  const e = store.getEntity(id);
  return e ? domainDefaultIcon(e) : "mdi:home";
}
function setOverrideName(id: string, value: string): void {
  if (value) entityOverrideDraft[id] = { ...(entityOverrideDraft[id] ?? {}), name: value };
  else if (entityOverrideDraft[id]) {
    delete entityOverrideDraft[id].name;
    if (!entityOverrideDraft[id].icon) delete entityOverrideDraft[id];
  }
}
function removeEntity(id: string): void {
  if (!draft.value) return;
  draft.value.entities = (draft.value.entities ?? []).filter((x) => x !== id);
}
function onEntitiesPicked(ids: string[]): void {
  if (!draft.value || !ids.length) return;
  draft.value.entities = type.value === "entities" ? [...new Set([...(draft.value.entities ?? []), ...ids])] : [ids[ids.length - 1]];
}
function openIconPicker(target: IconTarget): void {
  iconTarget.value = target;
  iconPickerOpen.value = true;
}
function onIconSelected(icon: string | null): void {
  const target = iconTarget.value;
  if (target.kind === "card") {
    if (draft.value) draft.value.icon = icon ?? "";
    return;
  }
  if (icon === null) delete entityOverrideDraft[target.entityId];
  else entityOverrideDraft[target.entityId] = { ...(entityOverrideDraft[target.entityId] ?? {}), icon: icon ?? "" };
}

function initDraft(): void {
  let base: HaosCard;
  if (props.mode === "edit" && props.card) {
    base = JSON.parse(JSON.stringify(props.card)) as HaosCard;
  } else {
    const size = HAOS_CARD_DEFAULT_SIZE[props.cardType];
    base = {
      id: genHaosId("c"),
      type: props.cardType,
      x: 0,
      y: 0,
      w: props.mobile ? HAOS_GRID_COLS : size.w,
      h: size.h,
      title: "",
      icon: "",
      showName: true,
      showState: false,
      showIcon: true,
      iconHeight: 40,
      color: "state",
    };
    if (props.cardType !== "heading") base.entities = [...props.initialEntities];
  }
  draft.value = base;
  baseline.value = JSON.stringify(base);
  for (const k of Object.keys(entityOverrideDraft)) delete entityOverrideDraft[k];
  for (const k of Object.keys(rowNames)) delete rowNames[k];
  for (const k of Object.keys(rowIcons)) delete rowIcons[k];
  for (const id of base.entities ?? []) {
    const ov = store.getEntityOverride(id);
    if (ov?.name || ov?.icon) entityOverrideDraft[id] = { ...ov };
    const row = base.rows?.[id];
    if (row?.name) rowNames[id] = row.name;
    if (row?.icon) rowIcons[id] = row.icon;
  }
  const color = base.color ?? "state";
  customColor.value = /^#[0-9a-fA-F]{6}$/.test(color) ? color : "";
  enlarged.value = false;
  suppressCancel.value = false;
}

function closeWithoutConfirm(): void {
  suppressCancel.value = false;
  emit("update:modelValue", false);
}

function onVisibleChange(v: boolean): void {
  if (!v) {
    if (suppressCancel.value) {
      closeWithoutConfirm();
      return;
    }
    void onCancel();
    return;
  }
  emit("update:modelValue", true);
}

async function onCancel(): Promise<void> {
  if (suppressCancel.value) {
    closeWithoutConfirm();
    return;
  }
  if (dirty.value) {
    try {
      await ElMessageBox.confirm(t("haos.wall.unsavedChanges"), t("haos.editor.cancel"), {
        type: "warning",
        confirmButtonText: t("haos.editor.cancel"),
        cancelButtonText: t("haos.editor.done"),
      });
    } catch {
      return;
    }
  }
  suppressCancel.value = true;
  emit("update:modelValue", false);
}

function onSubmit(): void {
  if (!draft.value || !canSubmit.value) return;
  const base = draft.value;
  const card: HaosCard = { ...base };
  card.title = (base.title ?? "").trim();
  if (!card.title) delete card.title;
  if (base.icon) card.icon = base.icon;
  else delete card.icon;
  if (type.value === "heading") {
    delete card.entities;
    delete card.rows;
  } else {
    card.entities = [...entityIds.value];
    const rows: Record<string, HaosRowOverride> = {};
    for (const id of entityIds.value) {
      const name = rowNames[id] ?? "";
      const icon = rowIcons[id] ?? "";
      const ov = entityOverrideDraft[id];
      // 实体级覆盖在此提交(取消则不改 store)
      if (ov) store.setEntityOverride(id, ov);
      const cleaned = cleanOverride({ name, icon });
      if (cleaned) rows[id] = cleaned;
    }
    card.rows = rows;
  }
  suppressCancel.value = true;
  emit("submit", card);
  emit("update:modelValue", false);
}

watch(() => props.modelValue, (open) => { if (open) initDraft(); });
</script>

<style lang="scss" scoped>
.haos-hacard__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-right: 24px;
}
.haos-hacard__title {
  font-size: 16px;
  font-weight: 600;
  color: var(--fnos-text-primary);
}
.haos-hacard__body {
  display: flex;
  gap: 20px;
  align-items: stretch;
  min-height: 380px;
}
.haos-hacard__form {
  flex: 1 1 440px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-height: 66vh;
  overflow: auto;
  padding-right: 4px;
}
.haos-hacard__preview {
  flex: 0 0 300px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-left: 1px solid var(--mf-border-1);
  padding-left: 20px;
}
.haos-hacard__preview-title {
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-hacard__preview-stage {
  width: 100%;
  min-height: 180px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  border-radius: var(--fnos-radius-lg);
  background: var(--mf-fill-1);
  border: 1px solid var(--mf-border-1);
}
.haos-hacard__preview-stage :deep(.haos-wall__cell) {
  width: 180px;
  height: 180px;
}
.haos-hacard__preview-stage :deep(.haos-card) {
  width: 100%;
}
.haos-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.haos-field__label {
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-field__hint {
  font-size: 12px;
  color: var(--fnos-text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.haos-field__inline {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.haos-hacard__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.haos-hacard__switches {
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  padding: 8px 0;
}
.haos-hacard__chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.haos-hacard__chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--mf-fill-2);
  color: var(--fnos-text-primary);
  button { border: none; background: transparent; cursor: pointer; color: inherit; padding: 0 2px; }
}
.haos-hacard__icon-preview {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--fnos-radius-sm);
  background: var(--mf-fill-2);
  color: var(--fnos-text-primary);
}
@media (max-width: 768px) {
  .haos-hacard__body {
    flex-direction: column;
    gap: 12px;
  }
  .haos-hacard__preview {
    flex: none;
    border-left: none;
    border-top: 1px solid var(--mf-border-1);
    padding-left: 0;
    padding-top: 12px;
  }
  .haos-hacard__preview-stage {
    min-height: 120px;
  }
  .haos-hacard__preview-stage :deep(.haos-wall__cell) {
    width: 120px;
    height: 120px;
  }
  .haos-hacard__grid {
    grid-template-columns: 1fr;
  }
}
</style>
