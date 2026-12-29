<template>
  <el-dialog
    :model-value="modelValue"
    :append-to-body="true"
    :title="mode === 'add' ? t('haos.editor.cardTitleAdd') : t('haos.editor.cardTitleEdit')"
    width="680px"
    class="haos-dialog"
    @update:model-value="onVisibleChange"
  >
    <div v-if="draft" class="haos-editor">
      <div class="haos-editor__row">
        <span class="haos-editor__label">{{ t("haos.editor.type") }}</span>
        <span class="haos-editor__type">{{ t("haos.cards." + type) }}</span>
      </div>

      <div class="haos-editor__row">
        <span class="haos-editor__label">{{ t("haos.editor.title") }}</span>
        <el-input
          :model-value="draft.title ?? ''"
          :placeholder="t('haos.editor.titlePlaceholder')"
          maxlength="100"
          @update:model-value="(v: string) => setDraftTitle(String(v))"
        />
      </div>

      <div class="haos-editor__row">
        <span class="haos-editor__label">{{ t("haos.editor.icon") }}</span>
        <div class="haos-editor__icon-field">
          <span class="haos-editor__icon-preview"><HaosIcon :name="cardIconPreview" :size="22" /></span>
          <el-button size="small" @click="openIconPicker({ kind: 'card' })">{{ t("haos.editor.pickIcon") }}</el-button>
          <el-button v-if="draft.icon" size="small" text @click="setDraftIcon('')">{{ t("haos.editor.restoreDefault") }}</el-button>
        </div>
      </div>

      <template v-if="type !== 'heading'">
        <div class="haos-editor__section-head">
          <span class="haos-editor__label">{{ t("haos.editor.entities") }}</span>
          <el-button size="small" :disabled="singleEntity && entityIds.length >= 1" @click="openEntityPicker">
            <MfIcon name="Plus" :size="13" />{{ t("haos.editor.pickEntity") }}
          </el-button>
        </div>
        <div v-if="entityIds.length === 0" class="haos-editor__empty">{{ t("haos.editor.noEntity") }}</div>

        <div v-for="id in entityIds" :key="id" class="haos-editor__entity">
          <div class="haos-editor__entity-head">
            <span class="haos-editor__entity-icon"><HaosIcon :name="entityIconOf(id)" :size="20" /></span>
            <span class="haos-editor__entity-name">{{ entityDisplayName(id) }}</span>
            <span class="haos-editor__entity-id">{{ id }}</span>
            <el-button size="small" text :aria-label="t('haos.editor.removeEntity')" @click="removeEntity(id)">
              <MfIcon name="X" :size="14" />
            </el-button>
          </div>
          <div class="haos-editor__entity-grid">
            <label class="haos-editor__field">
              <span class="haos-editor__field-label">{{ t("haos.editor.rowName") }}</span>
              <el-input
                size="small"
                :model-value="rowNames[id] ?? ''"
                :placeholder="t('haos.editor.namePlaceholder')"
                maxlength="100"
                @update:model-value="(v: string) => (rowNames[id] = String(v))"
              />
            </label>
            <label class="haos-editor__field">
              <span class="haos-editor__field-label">{{ t("haos.editor.rowIcon") }}</span>
              <div class="haos-editor__inline">
                <el-button size="small" @click="openIconPicker({ kind: 'row', entityId: id })">
                  <HaosIcon :name="rowIconPreview(id)" :size="16" />
                  {{ t("haos.editor.pickIcon") }}
                </el-button>
                <el-button v-if="rowIcons[id]" size="small" text @click="rowIcons[id] = ''">
                  {{ t("haos.editor.restoreDefault") }}
                </el-button>
              </div>
            </label>
          </div>
          <div class="haos-editor__override">
            <div class="haos-editor__override-title">{{ t("haos.editor.entityOverride") }}</div>
            <div class="haos-editor__entity-grid">
              <label class="haos-editor__field">
                <span class="haos-editor__field-label">{{ t("haos.editor.entityOverrideName") }}</span>
                <el-input
                  size="small"
                  :model-value="store.getEntityOverride(id)?.name ?? ''"
                  :placeholder="t('haos.editor.namePlaceholder')"
                  maxlength="100"
                  @update:model-value="(v: string) => onEntityOverrideName(id, String(v))"
                />
              </label>
              <label class="haos-editor__field">
                <span class="haos-editor__field-label">{{ t("haos.editor.entityOverrideIcon") }}</span>
                <div class="haos-editor__inline">
                  <el-button size="small" @click="openIconPicker({ kind: 'entity', entityId: id })">
                    <HaosIcon :name="entityOverrideIconPreview(id)" :size="16" />
                    {{ t("haos.editor.pickIcon") }}
                  </el-button>
                  <el-button v-if="store.getEntityOverride(id)" size="small" text @click="store.removeEntityOverride(id)">
                    {{ t("haos.editor.restoreDefault") }}
                  </el-button>
                </div>
              </label>
            </div>
          </div>
        </div>
      </template>
    </div>

    <template #footer>
      <el-button @click="close">{{ t("haos.editor.cancel") }}</el-button>
      <el-button type="primary" :disabled="!canSubmit" @click="submit">{{ t("haos.editor.done") }}</el-button>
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
import HaosIcon from "./HaosIcon.vue";
import EntityPicker from "./EntityPicker.vue";
import IconPicker from "./IconPicker.vue";
import { HAOS_CARD_DEFAULT_SIZE, HAOS_GRID_COLS, genHaosId } from "../grid";
import { cleanOverride, domainDefaultIcon, resolveEntityIcon, resolveEntityName } from "../iconMap";
import { useHaosStore } from "../store";
import type { HaosCard, HaosCardType, HaosRowOverride } from "../types";

type IconTarget = { kind: "card" } | { kind: "row" | "entity"; entityId: string };

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    mode: "add" | "edit";
    cardType?: HaosCardType;
    card?: HaosCard | null;
    mobile?: boolean;
  }>(),
  { cardType: "tile", card: null, mobile: false },
);

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "submit", card: HaosCard): void;
}>();

const { t } = useI18n();
const store = useHaosStore();

const draft = ref<HaosCard | null>(null);
const entityPickerOpen = ref(false);
const iconPickerOpen = ref(false);
const iconTarget = ref<IconTarget>({ kind: "card" });
const rowNames = reactive<Record<string, string>>({});
const rowIcons = reactive<Record<string, string>>({});

const type = computed<HaosCardType>(() => draft.value?.type ?? props.cardType);
const singleEntity = computed(() => type.value === "tile" || type.value === "button" || type.value === "camera");
const entityIds = computed<string[]>(() => draft.value?.entities ?? []);

const cardIconPreview = computed(() => {
  const icon = draft.value?.icon;
  if (icon) return icon;
  const firstId = entityIds.value[0];
  if (firstId) return entityIconOf(firstId);
  return "mdi:home";
});

const canSubmit = computed(() => {
  if (!draft.value) return false;
  if (type.value === "heading") return true;
  return entityIds.value.length >= 1;
});

const iconPickerCurrent = computed(() => {
  const target = iconTarget.value;
  if (target.kind === "card") return draft.value?.icon ?? "";
  if (target.kind === "row") return rowIcons[target.entityId] ?? "";
  return store.getEntityOverride(target.entityId)?.icon ?? "";
});
const iconPickerDomain = computed(() => {
  const target = iconTarget.value;
  const entityId = target.kind === "card" ? entityIds.value[0] : target.entityId;
  const entity = entityId ? store.getEntity(entityId) : undefined;
  return entity?.domain ?? "";
});
const iconPickerEntity = computed(() => {
  const target = iconTarget.value;
  const entityId = target.kind === "card" ? entityIds.value[0] : target.entityId;
  return entityId ? store.getEntity(entityId) ?? null : null;
});

function createBlank(t: HaosCardType): HaosCard {
  const size = HAOS_CARD_DEFAULT_SIZE[t];
  const card: HaosCard = {
    id: genHaosId("c"),
    type: t,
    x: 0,
    y: 0,
    w: props.mobile ? HAOS_GRID_COLS : size.w,
    h: size.h,
    title: "",
    icon: "",
  };
  if (t !== "heading") {
    card.entities = [];
    card.rows = {};
  }
  return card;
}

function initDraft(): void {
  const t0 = props.mode === "edit" && props.card ? props.card.type : props.cardType;
  const base: HaosCard = props.mode === "edit" && props.card ? JSON.parse(JSON.stringify(props.card)) : createBlank(t0);
  draft.value = base;
  for (const k of Object.keys(rowNames)) delete rowNames[k];
  for (const k of Object.keys(rowIcons)) delete rowIcons[k];
  for (const id of base.entities ?? []) {
    const row = base.rows?.[id];
    if (row?.name) rowNames[id] = row.name;
    if (row?.icon) rowIcons[id] = row.icon;
  }
}

function setDraftTitle(value: string): void {
  if (draft.value) draft.value.title = value;
}

function setDraftIcon(icon: string): void {
  if (draft.value) draft.value.icon = icon;
}

function entityOf(id: string) {
  return store.getEntity(id);
}

function entityDisplayName(id: string): string {
  const entity = entityOf(id);
  return entity ? resolveEntityName(entity, {}) : id;
}

function entityIconOf(id: string): string {
  const entity = entityOf(id);
  if (!entity) return "mdi:home";
  const override = store.getEntityOverride(id);
  return resolveEntityIcon(entity, { entity: override });
}

function rowIconPreview(id: string): string {
  return rowIcons[id] || entityIconOf(id);
}

function entityOverrideIconPreview(id: string): string {
  const entity = entityOf(id);
  const override = store.getEntityOverride(id);
  if (override?.icon) return override.icon;
  if (!entity) return "mdi:home";
  return domainDefaultIcon(entity);
}

function onEntityOverrideName(id: string, value: string): void {
  store.setEntityOverride(id, { name: value });
}

function removeEntity(id: string): void {
  if (!draft.value) return;
  draft.value.entities = (draft.value.entities ?? []).filter((x) => x !== id);
  delete rowNames[id];
  delete rowIcons[id];
}

function openEntityPicker(): void {
  entityPickerOpen.value = true;
}

function onEntitiesPicked(ids: string[]): void {
  if (!draft.value || !ids.length) return;
  if (type.value === "entities") {
    const merged = [...(draft.value.entities ?? [])];
    for (const id of ids) if (!merged.includes(id)) merged.push(id);
    draft.value.entities = merged;
  } else {
    draft.value.entities = [ids[ids.length - 1]];
  }
}

function openIconPicker(target: IconTarget): void {
  iconTarget.value = target;
  iconPickerOpen.value = true;
}

function onIconSelected(icon: string | null): void {
  const target = iconTarget.value;
  if (target.kind === "card") {
    setDraftIcon(icon ?? "");
  } else if (target.kind === "row") {
    rowIcons[target.entityId] = icon ?? "";
  } else {
    if (icon === null) store.setEntityOverride(target.entityId, { icon: undefined });
    else store.setEntityOverride(target.entityId, { icon });
  }
}

function onVisibleChange(v: boolean): void {
  emit("update:modelValue", v);
}

function close(): void {
  emit("update:modelValue", false);
}

function submit(): void {
  if (!draft.value || !canSubmit.value) return;
  const base = draft.value;
  const card: HaosCard = {
    id: base.id,
    type: type.value,
    x: base.x,
    y: base.y,
    w: base.w,
    h: base.h,
  };
  const title = (base.title ?? "").trim();
  if (title) card.title = title;
  if (base.icon) card.icon = base.icon;
  if (type.value !== "heading") {
    card.entities = [...entityIds.value];
    const rows: Record<string, HaosRowOverride> = {};
    for (const id of entityIds.value) {
      const cleaned = cleanOverride({ name: rowNames[id] ?? "", icon: rowIcons[id] ?? "" });
      if (cleaned) rows[id] = cleaned;
    }
    card.rows = rows;
  }
  emit("submit", card);
  emit("update:modelValue", false);
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) initDraft();
  },
);
</script>

<style lang="scss" scoped>
.haos-editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 66vh;
  overflow: auto;
  padding-right: 2px;
}
.haos-editor__row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.haos-editor__label {
  flex: 0 0 88px;
  font-size: 13px;
  color: var(--fnos-text-secondary);
}
.haos-editor__type {
  font-size: 13px;
  font-weight: 600;
  color: var(--fnos-text-primary);
}
.haos-editor__icon-field {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.haos-editor__icon-preview {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--fnos-radius-sm);
  background: var(--mf-fill-2);
  color: var(--fnos-text-primary);
}
.haos-editor__section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 4px;
}
.haos-editor__empty {
  padding: 12px;
  text-align: center;
  font-size: 12px;
  color: var(--fnos-text-tertiary);
  border: 1px dashed var(--mf-border-2);
  border-radius: var(--fnos-radius-sm);
}
.haos-editor__entity {
  border: 1px solid var(--mf-border-1);
  border-radius: var(--fnos-radius-sm);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--mf-fill-1);
}
.haos-editor__entity-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.haos-editor__entity-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--mf-fill-2);
  color: var(--fnos-text-secondary);
  flex: 0 0 auto;
}
.haos-editor__entity-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--fnos-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-editor__entity-id {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 11px;
  color: var(--fnos-text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-editor__entity-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.haos-editor__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.haos-editor__field-label {
  font-size: 11px;
  color: var(--fnos-text-tertiary);
}
.haos-editor__inline {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.haos-editor__override {
  border-top: 1px dashed var(--mf-border-2);
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.haos-editor__override-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--fnos-text-secondary);
}
@media (max-width: 768px) {
  .haos-editor__row {
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }
  .haos-editor__label {
    flex: none;
  }
  .haos-editor__row :deep(.el-input) {
    width: 100%;
  }
  .haos-editor__entity-grid {
    grid-template-columns: 1fr;
  }
}
</style>
