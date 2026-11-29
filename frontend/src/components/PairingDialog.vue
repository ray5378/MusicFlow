<template>
  <ProtocolPairDialog
    v-if="isDeviceTarget"
    :model-value="modelValue"
    :device-id="deviceId"
    :name="name"
    @update:model-value="(v: boolean) => emit('update:modelValue', v)"
    @paired="emit('paired')"
    @closed="emit('closed')"
  />
  <el-dialog
    v-else
    :model-value="modelValue"
    :title="t('groups.sendspinPairTitle')"
    width="760px"
    :append-to-body="true"
    @update:model-value="(v: any) => emit('update:modelValue', !!v)"
    @closed="emit('closed')"
  >
    <SendspinPairing :client-id="clientId" />
  </el-dialog>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import SendspinPairing from "@/views/Settings/SendspinPairing.vue";
import ProtocolPairDialog from "@/components/ProtocolPairDialog.vue";

const props = defineProps<{
  modelValue: boolean;
  componentProps: Record<string, unknown>;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "paired"): void;
  (e: "closed"): void;
}>();

const { t } = useI18n();

const isDeviceTarget = computed(() => typeof props.componentProps?.deviceId === "string" && !!props.componentProps.deviceId);
const deviceId = computed(() => (typeof props.componentProps?.deviceId === "string" ? props.componentProps.deviceId : ""));
const name = computed(() => (typeof props.componentProps?.name === "string" ? props.componentProps.name : ""));
const clientId = computed(() => (typeof props.componentProps?.clientId === "string" ? props.componentProps.clientId : ""));
</script>
