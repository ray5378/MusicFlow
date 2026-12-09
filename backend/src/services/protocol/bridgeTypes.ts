// P4-a：从 services/sendspin/bridgeAttach.ts 平移的纯类型（零业务依赖）。
// 原位置 re-export 兼容；airplay/group 协议层引用。

import type { BridgePcmFormat, BridgeProtocol } from "../airplay/rates.js";

/** 一座桥的接入规格(主进程 bridgePrepare 的产物,原样下发)。 */
export interface BridgeSocketSpec {
  deviceId: string;
  socketPath: string;
  token: string;
  protocol: BridgeProtocol;
  /** C04 后续:该桥消费的 PCM 载体(缺省 s16le)。变化必须重建句柄,否则字节宽错配。 */
  pcmFormat?: BridgePcmFormat;
}
