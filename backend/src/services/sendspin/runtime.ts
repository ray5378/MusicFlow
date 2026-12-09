// P4-b'：定义已整文件搬到 services/protocol/runtime.ts，此处转发兼容。
// server 单例状态随文件迁移、全进程唯一；getServer/setServer 旧路径继续可用。
export * from "../protocol/runtime.js";
