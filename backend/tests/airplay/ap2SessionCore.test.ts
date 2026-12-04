// ==================== AP2 会话编排(ap2Session.ts) ====================
//
// 基线 0%(整文件未被任何用例加载)。本文件把 Ap2RtspClient / HapPairingClient
// 换成替身,钉死两条连接级编排:
//   ① pairNewDevice:PIN 配对窗 → pair-setup → 新 controller seed 回调 → 6a 形态凭据;
//      失败必须上抛且一定 destroy(不向对端谎称配对成功);
//   ② openVerifiedChannel:既有凭据 → pair-verify → upgradeToEncrypted(免 PIN)。
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => {
  const calls: any = {
    connect: [] as any[],
    request: [] as any[],
    destroy: 0,
    pairSetup: [] as any[],
    pairVerify: [] as any[],
    upgrade: [] as any[],
  };
  const state: any = {
    connectError: null as Error | null,
    setupError: null as Error | null,
    verifyError: null as Error | null,
    setupResult: null as any,
    verifyResult: null as any,
    requestBodies: [] as Buffer[],
  };
  class FakeRtsp {
    async connect(host: string, port: number) {
      calls.connect.push([host, port]);
      if (state.connectError) throw state.connectError;
    }
    async request(opts: any) {
      calls.request.push(opts);
      return { body: Buffer.from("resp-body") };
    }
    destroy() { calls.destroy++; }
    upgradeToEncrypted(key: Buffer) { calls.upgrade.push(key); }
  }
  class FakePairing {
    exchange: (b: Buffer) => Promise<Buffer>;
    controllerId: Buffer;
    constructor(io: { exchange: (b: Buffer) => Promise<Buffer> }, controllerId: Buffer) {
      this.exchange = io.exchange;
      this.controllerId = controllerId;
    }
    async pairSetup(pin: string) {
      calls.pairSetup.push(pin);
      if (state.setupError) throw state.setupError;
      // 真实实现通过 exchange 收发 pair-setup M1..M6
      await this.exchange(Buffer.from("m1"));
      return state.setupResult;
    }
    async pairVerify(creds: any) {
      calls.pairVerify.push(creds);
      if (state.verifyError) throw state.verifyError;
      await this.exchange(Buffer.from("v1"));
      return state.verifyResult;
    }
  }
  return {
    calls, state, FakeRtsp, FakePairing,
    storedCredsFromHex: vi.fn((c: any) => ({ ...c, stored: true })),
  };
});

vi.mock("../../src/services/airplay/ap2/rtspClient.js", () => ({ Ap2RtspClient: H.FakeRtsp }));
vi.mock("../../src/services/airplay/ap2/hapPairing.js", () => ({
  HapPairingClient: H.FakePairing,
  storedCredsFromHex: H.storedCredsFromHex,
}));

import {
  pairNewDevice,
  openVerifiedChannel,
} from "../../src/services/airplay/ap2/ap2Session.js";

const ACC_LTPK = Buffer.from([1, 2, 3]);
const CTRL_LTPK = Buffer.from([4, 5]);
const SEED = Buffer.from("seed-1234", "utf8");

beforeEach(() => {
  H.calls.connect.length = 0;
  H.calls.request.length = 0;
  H.calls.destroy = 0;
  H.calls.pairSetup.length = 0;
  H.calls.pairVerify.length = 0;
  H.calls.upgrade.length = 0;
  H.storedCredsFromHex.mockClear();
  H.state.connectError = null;
  H.state.setupError = null;
  H.state.verifyError = null;
  H.state.setupResult = { controllerSeed: SEED, controllerLTPK: CTRL_LTPK, accessoryLTPK: ACC_LTPK };
  H.state.verifyResult = { sharedKey: Buffer.from([9, 9, 9]) };
});

describe("pairNewDevice(PIN 配对窗)", () => {
  it("connect → /pair-pin-start → pair-setup → seed 回调 → 6a 凭据;结束 destroy", async () => {
    const seeds: string[] = [];
    const out = await pairNewDevice({
      host: "192.168.10.30", port: 5000, controllerId: "ctl-1", pin: "1234",
      timeoutMs: 1234, onNewControllerSeed: (s) => seeds.push(s),
    });

    expect(H.calls.connect).toEqual([["192.168.10.30", 5000]]);
    const pinStart = H.calls.request[0];
    expect(pinStart).toMatchObject({ method: "POST", url: "/pair-pin-start", timeoutMs: 1234 });
    // P2 A10/B05:PIN 阶段对齐 HomeKit hkp=3(与 Apple 设备一致)。
    expect(pinStart.common).toMatchObject({ dacpId: "ctl-1", activeRemote: "ap0000000000", hkp: 3 });
    expect(pinStart.body).toBeInstanceOf(Buffer);

    const setup = H.calls.request[1];
    expect(setup).toMatchObject({ method: "POST", url: "/pair-setup", contentType: "application/pairing+tlv8", timeoutMs: 1234 });
    expect(Buffer.from(setup.body)).toEqual(Buffer.from("m1"));

    expect(H.calls.pairSetup).toEqual(["1234"]);
    expect(seeds).toEqual([SEED.toString("hex")]);
    expect(out).toEqual({
      accessoryLTPK: ACC_LTPK.toString("hex"),
      controllerLTSK: Buffer.concat([SEED, CTRL_LTPK]).toString("hex"),
    });
    expect(H.calls.destroy).toBe(1);
  });

  it("pairSetup 失败:错误上抛、不发 seed 回调、仍 destroy(不宣称配对成功)", async () => {
    H.state.setupError = new Error("bad pin");
    const seeds: string[] = [];
    await expect(pairNewDevice({
      host: "h", port: 1, controllerId: "c", pin: "0000", onNewControllerSeed: (s) => seeds.push(s),
    })).rejects.toThrow("bad pin");
    expect(seeds).toEqual([]);
    expect(H.calls.destroy).toBe(1);
  });

  it("connect 失败:直接上抛且 destroy(无半开会话残留)", async () => {
    H.state.connectError = new Error("ECONNREFUSED");
    await expect(pairNewDevice({ host: "h", port: 1, controllerId: "c", pin: "1" }))
      .rejects.toThrow("ECONNREFUSED");
    expect(H.calls.destroy).toBe(1);
  });

  it("seed 回调(写库)抛错:视为配对失败向上抛,仍 destroy", async () => {
    await expect(pairNewDevice({
      host: "h", port: 1, controllerId: "c", pin: "1",
      onNewControllerSeed: () => { throw new Error("db write failed"); },
    })).rejects.toThrow("db write failed");
    expect(H.calls.destroy).toBe(1);
  });
});

describe("openVerifiedChannel(pair-verify 免 PIN)", () => {
  it("connect → /pair-verify → pairVerify(cred) → upgradeToEncrypted(sharedKey)", async () => {
    const creds = { accessoryLTPK: "aa", controllerLTSK: "bb" };
    const res = await openVerifiedChannel({
      host: "192.168.10.30", port: 7000, controllerId: "ctl-2", creds, timeoutMs: 4321,
    });

    expect(H.calls.connect).toEqual([["192.168.10.30", 7000]]);
    const verify = H.calls.request[0];
    expect(verify).toMatchObject({ method: "POST", url: "/pair-verify", contentType: "application/pairing+tlv8", timeoutMs: 4321 });
    expect(Buffer.from(verify.body)).toEqual(Buffer.from("v1"));

    expect(H.storedCredsFromHex).toHaveBeenCalledWith(creds);
    expect(H.calls.pairVerify[0]).toMatchObject({ stored: true });
    expect(H.calls.upgrade[0]).toEqual(Buffer.from([9, 9, 9]));
    expect(res.sharedKey).toEqual(Buffer.from([9, 9, 9]));
    expect(typeof (res.client as any).request).toBe("function");
  });

  it("pairVerify 失败:错误上抛(上层据此累计连败/清凭据)", async () => {
    H.state.verifyError = new Error("verify failed");
    await expect(openVerifiedChannel({
      host: "h", port: 1, controllerId: "c",
      creds: { accessoryLTPK: "a", controllerLTSK: "b" },
    })).rejects.toThrow("verify failed");
    expect(H.calls.upgrade).toHaveLength(0);
  });
});
