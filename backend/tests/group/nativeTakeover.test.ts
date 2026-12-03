// ==================== P1-09 原生 cast 抢占桥 ====================
//
// 钉死:
//   ① 命中组路由 ⇒ 摘路由、取消 P1-08 重入、标记 native-takeover;
//   ② 未命中路由(单机桥/路由已摘)⇒ 返回 false,owner 保留给调用方兜底 bridgeStop;
//   ③ 该路径必须幂等/不抛(抢占失败不能阻断原生 cast)。
import "../plugins/_env.js";

import { afterEach, describe, expect, it } from "vitest";

import {
  getBridgeUnavailableReason,
  releaseBridgeForNativeCast,
  resetBridgeRouteReconcilerForTest,
  setBridgeRoutesForTest,
} from "../../src/services/group/protocolPlayer.js";
import {
  clearBridgeOwner,
  isBridgeOwned,
  registerBridgeOwner,
} from "../../src/services/airplay/control.js";

const DEV = "native-takeover-dev";
const GRP = "native-takeover-grp";
const TOKEN = "tok-native-takeover";

afterEach(() => {
  clearBridgeOwner(DEV);
  resetBridgeRouteReconcilerForTest();
});

describe("releaseBridgeForNativeCast", () => {
  it("★ 命中组路由 → 返回 true 并标记 native-takeover", async () => {
    setBridgeRoutesForTest(new Map([[
      GRP,
      [{ deviceId: DEV, socketPath: "/tmp/mf-native-takeover.sock", token: TOKEN, protocol: "raop" }],
    ]]));
    registerBridgeOwner(DEV, TOKEN, GRP);

    await expect(releaseBridgeForNativeCast(DEV)).resolves.toBe(true);
    expect(getBridgeUnavailableReason(DEV)?.reason).toBe("native-takeover");
  });

  it("★ 未命中路由 → false,owner 保留(调用方用 token 兜底 bridgeStop)", async () => {
    registerBridgeOwner(DEV, TOKEN, GRP);
    await expect(releaseBridgeForNativeCast(DEV)).resolves.toBe(false);
    expect(isBridgeOwned(DEV)).toBe(true);
  });

  it("重复调用不抛(幂等)", async () => {
    registerBridgeOwner(DEV, TOKEN, GRP);
    await expect(releaseBridgeForNativeCast(DEV)).resolves.toBe(false);
    await expect(releaseBridgeForNativeCast(DEV)).resolves.toBe(false);
  });
});
