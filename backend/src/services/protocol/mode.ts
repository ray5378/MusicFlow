// P4-a：从 services/sendspin/mode.ts 平移的纯工具（零业务依赖）。
// 判定规则复用 rendererHost/mode.ts 的统一实现；原位置 re-export 兼容。

import { isRendererForkMode } from "../rendererHost/mode.js";

export function isForkMode(): boolean {
  return isRendererForkMode({
    childEnv: "MUSICFLOW_SENDSPIN_CHILD",
    inprocEnv: "MUSICFLOW_SENDSPIN_INPROC",
    defaultFork: true,
  });
}

