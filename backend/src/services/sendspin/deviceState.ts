// P4-b'：定义已整文件搬到 services/deviceRegistry/deviceState.ts，此处转发兼容。
// 模块级状态随文件迁移、全进程唯一；旧 import 路径与 15 个 vi.mock 目标全部继续可用。
export * from "../deviceRegistry/deviceState.js";
