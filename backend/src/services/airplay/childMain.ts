// ==================== AirPlay 子进程控制器(RPC 分发 + 快照推送) ====================
//
// child.ts(fork 入口)把消息交给本类;独立成文件是为了可单测(不 fork 也能用真实
// 的会话运行时驱动同一套 handler,保证测试路径 = 生产路径)。
//
// 通用部分(心跳 / 快照节流 / req→res 回包 / stop 生命周期)在
// `../rendererHost/childHost.js`;本文件只做 AirPlay 的 op 表:
//   cast / stopSession / stopAll / pause / resume / seek / setVolumeDb
//   + Phase 3 桥接:bridgePrepare / bridgeStop / bridgeStatus(§6.2;PCM 不走 JSON IPC)。
//     桥会话 = BridgeSession(BridgeServer listener + 48k→44.1k 重采样 + RAOP 旧墙钟出声);
//     与 native cast 互斥:cast 到桥占用设备直接拒绝,bridgePrepare 先停同设备 native 会话。
import { ChildRpcHost } from "../rendererHost/childHost.js";
import { AirplaySessionRuntime } from "./sessionRuntime.js";
import { BridgeSessionManager, setBridgeStatsSink, setPaceBumpSink } from "./bridgeSession.js";
import { raopOptionsProbe, raopTeardownProbe } from "./raop.js";
import { cleanupStaleBridgeSockets } from "./bridgeChannel.js";
import { isReceiverTakeoverError } from "./takeover.js";
import type {
  AirplayChildToParent,
  AirplaySnapshot,
  AirplayStateEnvelope,
  AirplayCastArgs,
  BridgePrepareArgs,
  BridgePreparedResult,
  BridgeStopArgs,
} from "./ipcProtocol.js";

/** 子进程对主进程的发送通道(child.ts 注入 process.send 的安全包装;测试注入数组)。 */
export type ChildSend = (msg: AirplayChildToParent) => void;

/** 桥 prepare 失败的前缀化(Phase 6b · T03)。
 *
 *  AP2 建链失败(`Ap2StreamError` 的 `stage`:auth/setup/udp/payload/state…)⇒ 消息
 *  变成 `ap2-<stage>: <原文>`,主进程据此**识别「协议侧不可用」**并按 MAJ-07 回落该设备
 *  本流 solo cast(而不是当成普通桥失败静默)。RAOP 失败没有 stage ⇒ **原对象原样抛出**
 *  (错误消息逐字节不变,既有日志/断言不受影响)。 */
export function decorateBridgePrepareError(e: unknown): unknown {
  const stage = typeof (e as { stage?: unknown })?.stage === "string" ? (e as { stage: string }).stage : "";
  if (!stage) return e;
  const msg = (e as Error)?.message ?? String(e);
  // [P1-07] 被接管(403/470)标记必须跨 IPC 保留(IPC 只传 message)。
  const takeover = isReceiverTakeoverError(e);
  const out = new Error(`ap2-${stage}: ${msg}${takeover ? " [receiver-closed]" : ""}`);
  out.name = (e as Error)?.name ?? "BridgePrepareError";
  return out;
}

export class AirplayChildController extends ChildRpcHost<AirplayChildToParent, AirplaySnapshot> {
  readonly runtime: AirplaySessionRuntime;

  /** Phase 3 桥会话表,按 sessionToken 索引(bridgePrepare/bridgeStop 管理)。 */
  private readonly bridgeSessions = new BridgeSessionManager();

  constructor(send: ChildSend) {
    // 桥水位上报(低缓冲自愈的数据源)：单向 process.send，不依赖 RPC 的 running 状态。
    // [S8 校准闭环]扩展:首包实际发出时刻/命令锚点/设备持有深度 一并上报
    // (主进程 drift 判定 + 转发 sendspin 做逐设备投递窗口)。
    setBridgeStatsSink((row) => {
      try {
        send({
          t: "bridgeStats",
          deviceId: row.deviceId,
          inQueueMs: row.inQueueMs,
          backlogMs: row.backlogMs,
          actualSendAtUs: row.actualSendAtUs,
          commandedAnchorUs: row.commandedAnchorUs,
          firstPacketLeadUs: row.firstPacketLeadUs,
          firstFrameTsUs: row.firstFrameTsUs,
          isAp2: row.isAp2,
          lateTotal: row.lateTotal,
          // [方案A 2026-11-26] 设备已收未播 —— 泵侧曲末续静音量的必需分量。
          deviceLeadMs: row.deviceLeadMs,
          // [P1-04] 相对起播基线的设备时钟漂移(µs;主进程跨成员比较失步)。
          memberSkewUs: row.memberSkewUs,
          // [C-13] 已施加的系统校准位移(µs;主进程算有效偏移并自动重锚)。
          skewCorrectionUs: row.skewCorrectionUs,
          // 2026-12-01:timing 能力判定(unknown=首次连接待判定;dirty=刚变化,主进程落库)。
          timingCapability: row.timingCapability,
          timingCapabilityDirty: row.timingCapabilityDirty,
        });
      } catch {
        /* 上报失败不影响推流 */
      }
    });
    setPaceBumpSink((req) => {
      try {
        send({ t: "bridgePaceBump", deviceId: req.deviceId, ms: req.ms, deficitMs: req.deficitMs });
      } catch {
        /* 指令失败不影响推流 */
      }
    });
    // hooks 里的 onChanged 要回调到本控制器(触发快照),而 super() 之前还不能用 this
    // → 用一个后置填充的持有者,真正调用发生在会话起停时(那时已构造完毕)。
    const holder: { ctl: AirplayChildController | null } = { ctl: null };
    const runtime = new AirplaySessionRuntime({
      // 会话结束 → 通知主进程上报 IDLE(等价 DLNA 的 GENA,让队列无需等 5s 轮询)。
      // 一并带上「落点 + 是否仍是当前会话」:被新起播/stop 取代的旧会话(current=false)
      // 由主进程抑制其过期 IDLE,避免把刚建立的新曲判成"已结束"。
      // 附解码器 stderr(P0-4 解析 loudnorm 用;被杀/失败时无 JSON,主进程侧即 false)。
      onSessionEnded: (deviceId, info) =>
        send({
          t: "sessionEnded",
          deviceId,
          current: info.current,
          positionSec: info.positionSec,
          durationSec: info.durationSec,
          ...(info.loudnessStderr ? { loudnessStderr: info.loudnessStderr } : {}),
        }),
      onChanged: () => holder.ctl?.requestSnapshot(),
    });
    super({
      send,
      buildState: () => this.buildState(),
      dispatch: (op, payload) => this.dispatch(op, payload),
      onStop: () => {
        void this.bridgeSessions.stopAll();
        runtime.stopAll();
      },
    });
    this.runtime = runtime;
    holder.ctl = this;
    // Phase 5(§5.2):子进程启动即清扫无 listener 的陈旧 mfab socket
    // (fire-and-forget;探针连接被拒才删,绝不影响将要 listen 的路径 ——
    // BridgeServer.listen 自身仍会先 unlink 自己的路径)。
    void cleanupStaleBridgeSockets().catch(() => { /* 清理失败不拖垮启动 */ });
  }

  buildState(): AirplayStateEnvelope {
    // 会话态就是镜像的全部内容(设备发现/DB/peer/lastCast 都留主进程)。
    return { t: "state", ...this.runtime.snapshot() };
  }

  /** 是否还有活要干(native 会话或桥会话任一存在)—— 停播空闲回收的判定依据。
   *  桥会话不在 runtime.sessions 里(见 setVolumeDb 注释),必须两张表一起看。 */
  hasActiveWork(): boolean {
    return this.runtime.snapshot().sessions.length > 0 || this.bridgeSessions.list().length > 0;
  }

  private async dispatch(op: string, p: any): Promise<unknown> {
    switch (op) {
      case "cast": {
        // Phase 3 互斥(MAJ-06):native cast 与桥会话互斥 —— 桥占用的设备拒绝 native。
        if (this.bridgeSessions.has(String(p?.deviceId ?? ""))) {
          throw new Error("该设备由桥接会话占用(owner=bridge),native cast 与 bridge 互斥");
        }
        await this.runtime.cast(p as AirplayCastArgs);
        this.requestSnapshot(true);
        return null;
      }
      case "stopSession": {
        // 不带 deviceId 视为全停(主进程关闭 AirPlay 服务时用)。
        const deviceId = String(p?.deviceId ?? "");
        if (deviceId) await this.runtime.stop(deviceId);
        else await this.runtime.stopAll();
        this.requestSnapshot(true);
        return null;
      }
      case "stopAll": {
        await this.runtime.stopAll();
        this.requestSnapshot(true);
        return null;
      }
      case "hasSession":
        return this.runtime.has(String(p.deviceId));
      case "pause": {
        const ok = this.runtime.pause(String(p.deviceId));
        this.requestSnapshot(true);
        return ok;
      }
      case "resume": {
        // false = 没有可恢复的会话,主进程据此回落到「重播上一首」。
        const ok = this.runtime.resume(String(p.deviceId));
        this.requestSnapshot(true);
        return ok;
      }
      case "seek": {
        // false = 无会话可原地 seek,主进程据此回落到「带 seekSec 重投」。
        const inPlace = await this.runtime.seek(String(p.deviceId), Number(p.seconds) || 0);
        this.requestSnapshot(true);
        return inPlace;
      }
      case "setVolumeDb": {
        // dB 由主进程算好(DLNA 转发失败时的回落通道)。
        // 注意必须用 Number.isFinite 而非 ||:db=0(最大音量)是合法值,
        // 曾被 || 短路成 -144(静音)。
        const dbNum = Number(p.db);
        const db = Number.isFinite(dbNum) ? dbNum : -144;
        // 桥占用设备的会话不在 runtime.sessions 里(桥会话表是本类的
        // bridgeSessions),native 未命中时必须回落给桥,否则桥设备音量恒落空。
        const ok = this.runtime.setVolumeDb(String(p.deviceId), db);
        if (!ok) this.bridgeSessions.setVolumeDb(String(p.deviceId), db);
        return null;
      }
      case "bridgePrepare": {
        // Phase 3:桥会话 = listener + 重采样 + RAOP 旧墙钟出声(host 缺省 = dry)。
        const result: BridgePreparedResult = await this.prepareBridge(p as BridgePrepareArgs);
        return result;
      }
      case "bridgeStop": {
        // 按 sessionToken 停对应桥会话;未知 token 幂等返回。
        // 关停场景传 skipTeardownIfStreaming:活跃推流只断连接、不发 TEARDOWN。
        await this.bridgeSessions.stop(String(p?.token ?? ""), {
          skipTeardownIfStreaming: Boolean((p as BridgeStopArgs)?.skipTeardownIfStreaming),
        });
        return null;
      }
      case "bridgeManual": {
        // D6/P1:只置 sticky「手动」标记 —— boundary 到达时才 FLUSH + ts 回拨。
        this.bridgeSessions.markManual(String(p?.token ?? ""));
        return null;
      }
      case "debug/bridgeReconnect": {
        // [验收10/debug-only:仅复采/测试用] 注入一次传输死亡 —— 走与真实 send-error
        // 完全相同的 scheduleRaopReconnect 路径(守卫/上限/退避全部生效),无额外破坏面。
        const hit1 = this.bridgeSessions.debugReconnect(
          String(p?.deviceId ?? ""),
          String(p?.reason ?? "inject"),
        );
        return { hit: hit1 };
      }
      case "debug/bridgeMarkRecovery": {
        // [验收10/debug-only:仅复采/测试用] 注入一次恢复成功(喂 liveness 基线 + 30s 守卫窗起点)。
        const hit2 = this.bridgeSessions.debugMarkRecovery(String(p?.deviceId ?? ""));
        return { hit: hit2 };
      }
      case "bridgeAnnounce": {
        // P2 F04:公告混音 —— 在既有桥上 duck + 叠加,不 flush/不重锚。
        const buf = Buffer.from(String(p?.pcmBase64 ?? ""), "base64");
        const pcm = new Int16Array(buf.buffer, buf.byteOffset, buf.length >> 1);
        return this.bridgeSessions.announce(String(p?.deviceId ?? ""), pcm, Number(p?.duckDb));
      }
      case "bridgeAnnounceStop": {
        this.bridgeSessions.stopAnnouncement(String(p?.deviceId ?? ""));
        return null;
      }
      case "bridgeSetDelay": {
        // D6(2026-11-01):运行中改成员补偿 —— 只平移该设备会话的 RTP↔NTP 映射。
        // 返回 false = 该设备当前没有桥会话(主进程按重建/加入兜底)。
        return this.bridgeSessions.setAnchorShift(String(p?.deviceId ?? ""), Number(p?.shiftUs ?? 0));
      }
      case "bridgeRebuildDelay": {
        // D9/方案1(2026-11-03):改补偿落地 —— 运行中只在原位平移映射(retimeByUs),
        // **绝不 TEARDOWN 重建会话**(重建会清空桥队列,实测制造 6.28~7.60s 静音)。
        // 设备若运行中不采纳 SYNC,新值留待下一次自然会话(RECORD)建立时生效。
        // 返回 false = 该设备当前没有桥会话/AP2(主进程按路由重建/成员 join 兜底)。
        return await this.bridgeSessions.rebuildForShift(
          String(p?.deviceId ?? ""),
          Number(p?.shiftUs ?? 0),
          String(p?.reason ?? "delay-change"),
        );
      }
      case "bridgeLightRestart": {
        // [组A/N3] 自愈分级第二级:清内容管线+flush 重锚,socket 仍 warm(MA
        // _restart_transport :640-693 形态,绝不 TEARDOWN/重连)。
        return this.bridgeSessions.lightRestart(
          String(p?.deviceId ?? ""),
          String(p?.reason ?? "late-selfheal-light-restart"),
        );
      }
      case "raopOptionsProbe": {
        // 组起播在线判定:只读 OPTIONS(绝不 TEARDOWN),应答即视为可达。
        // 用于 lastSeen 超容错窗但设备只是"idle 期不应答 mDNS"的接收端。
        return raopOptionsProbe(String(p.host), Number(p.port), Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : 1_200);
      }
      case "raopProbe": {
        // S1/S3:TEARDOWN 探测(S1 重试前置 / S3 boot clear-probe)。host/port 由
        // 主进程随载荷下发(子进程 discovery 注册表恒空,不能按 deviceId 反查)。
        return raopTeardownProbe(String(p.host), Number(p.port), Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : 6_000);
      }
      case "bridgeReanchor": {
        // A/B(2026-11-20):空壳会话重建 —— 会话已建、内容在投，却始终拿不到 anchor
        // （设备从未真正接流）。设备上线事件走这里（B）；子进程内每 2s 的自检走
        // BridgeSession.reanchorIfUnanchored（A）。返回 true = 确实重建了。
        return this.bridgeSessions.reanchorUnanchored(
          String(p?.deviceId ?? ""),
          5_000,
          "device-online",
        );
      }
      case "bridgeStatus": {
        // 桥会话状态(诊断/soak):deviceId/token/socket/streaming/统计。
        return this.bridgeSessions.list();
      }
      default:
        throw new Error(`未知 airplay rpc op: ${op}`);
    }
  }

  // ------------------------- Phase 3:桥会话管理 -------------------------

  private async prepareBridge(args: BridgePrepareArgs): Promise<BridgePreparedResult> {
    const { deviceId, socketPath, token, protocol, host, port, pk, et, anchorShiftUs, ap2, initialVolume, deviceVolume, deviceMuted, sameHostDlnaPeer, groupKey, timingCapability, activeRemote, dacpId, metadata, encryption, raopPassword, pcmFormat, suppressInitialVolume, deferHandshakeUntilFirstAudio } = args;
    if (!deviceId || !socketPath || !token) {
      throw new Error("bridgePrepare: deviceId/socketPath/token 必填");
    }
    // native → bridge 接管:先停同设备的 native 会话(反向互斥由 cast 分支保证)。
    if (this.runtime.has(deviceId)) await this.runtime.stop(deviceId);
    // MFAB_DUMP_PATH 仍生效于 dry/无 consumer 场景(BridgeSession 自带 onAudio,
    // 落盘由 dry 模式 + 无 RAOP 的 BridgeServer dumpPath 承担 —— 桥出声时落盘关闭)。
    let prepared: { listening: true; socketPath: string };
    try {
      prepared = await this.bridgeSessions.prepare({
        deviceId,
        token,
        protocol,
        socketPath,
        host,
        port,
        pk,
        et,
        anchorShiftUs,
        // v4.9.3(§音量语义):桥会话初始音量透传(0-100;undefined 回落设备落库值)。
        initialVolume,
        // [2026-12-04] 恢复期不重推初始音量(设备上线补桥/数据面重建/resume 补建)。
        suppressInitialVolume,
        // [2026-12-04] 恢复期等首帧 AUDIO 再握手(RECORD 紧贴首包)。
        deferHandshakeUntilFirstAudio,
        // 2026-11-11:无组上下文时的设备落库音量/静音(主进程解析后下发,子进程不碰 DB)。
        deviceVolume,
        deviceMuted,
        // exp4:同 host DLNA renderer(主进程判定)——桥侧初始音量豁免依据。
        sameHostDlnaPeer,
        // AP2 realtime 建链载荷(仅 ap2-* 协议时非空;RAOP 传 undefined ⇒ 行为不变)。
        ap2,
        // D7:组 id —— 同组同 gen 共享锚点的键(必须透传,否则桥上 groupKey 恒 undefined)。
        groupKey,
        // 2026-12-01:主进程持久化的 timing 能力判定(undefined = 首次连接,被动判定)。
        timingCapability,
        // [P1-01] DACP 遥控身份(主进程生成/登记;桥只写进 RAOP 头)。
        activeRemote,
        dacpId,
        // P2 F06:当前曲目 Now Playing(主进程解析后下发;子进程不碰队列/DB)。
        metadata,
        // P2 D03:RAOP 加密偏好(主进程从 settings 解析;auto = 按 et)。
        encryption,
        // [B08] AirPlay 访问密码(主进程从 settings 解析;子进程只用于 Digest 认证)。
        raopPassword,
        // C04 后续:桥 PCM 输入载体(主进程按设备解析;缺省回落 env/默认 s16le)。
        pcmFormat,
        dry: !host,
      });
    } catch (e) {
      // AP2 失败带 `ap2-<stage>: ` 前缀,主进程据此走 soloFallback;RAOP 原样抛。
      throw decorateBridgePrepareError(e);
    }
    this.requestSnapshot(true);
    return { listening: true, socketPath: prepared.socketPath };
  }
}
