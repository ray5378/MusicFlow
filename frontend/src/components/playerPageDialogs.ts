// 播放器页通用组件弹窗注册表。
// 壳只按 `component` id 取组件，不出现任何协议字面量；协议相关路径集中在这里。
export { default as AudioOutputDialog } from "./OutputConfigDialog.vue";
export { default as AirPlayLatencyDialog } from "./AirPlayLatencyDialog.vue";
export { default as PairingDialog } from "./PairingDialog.vue";
export { default as DeviceVolumeDialog } from "./sendspin/DeviceVolumeDialog.vue";
export { default as EsphomeKeyDialog } from "./sendspin/EsphomeKeyDialog.vue";
