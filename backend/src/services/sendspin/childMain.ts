// ==================== Sendspin 子进程控制器(RPC 分发 + 快照推送) ====================
//
// child.ts(fork 入口)把消息交给本类处理;独立成文件是为了可单测(不 fork 也能
// 用真实 in-proc server 驱动同一套 handler,保证测试路径 = 生产路径)。
//
// 与业务无关的那部分(心跳、快照节流/兜底扫、req→res 回包、stop 生命周期)已抽到
// `../rendererHost/childHost.js` 的 ChildRpcHost;本文件只声明 sendspin 的业务:
//  - buildState:srv → 快照消息(clients/groups(镜像字段)/配对记录(**剥离 pskHex/pskId**)/
//    配对 attempts);
//  - dispatch:RPC op 表(playMedia/transport/poll/pumpActive/announce/dial/配对/静音/6053);
//  - onStop:清干净 in-proc 运行时(不碰主进程 QC/PM)。
import { ChildRpcHost } from "../rendererHost/childHost.js";
import type {
  ParentToSendspinChild,
  SendspinChildToParent,
  SendspinSnapshot,
  SendspinStateEnvelope,
  SendspinIpcConfig,
  ClientMirrorMsg,
  GroupMirrorMsg,
  PairRecordMirrorMsg,
} from "./ipcProtocol.js";
import { paceBumpBus } from "./paceBumpBus.js";
import { selfhealBus } from "./selfhealBus.js";
import type { SendspinServer } from "./server.js";
import {
  playCore,
  playGroupCore,
  stopCore,
  stopGroupCore,
  pauseCore,
  resumePumpCore,
  seekCore,
  setVolumeCore,
  setMutedCore,
  pollCore,
  pumpActiveCore,
  announceCore,
  announceProbeCore,
  joinGroupCore,
  leaveGroupCore,
  bridgeSyncCore,
  setPlaybackRateCore,
} from "./playerCore.js";
import { setAudibleStartSink } from "./streamEngine.js";
import { syncGroupBridges, detachGroupBridge, type BridgeSocketSpec } from "./bridgeAttach.js";
import { cleanupStaleBridgeSockets } from "../airplay/bridgeChannel.js";
import { ensureChildPluginLayer } from "../rendererHost/childBootstrap.js";
import type { QueueItem } from "../player/types.js";
import { isLogLevel, setLogLevel } from "../../utils/logger.js";

/** 子进程对主进程的发送通道(child.ts 注入 process.send 的安全包装;测试注入数组)。 */
export type ChildSend = (msg: SendspinChildToParent) => void;

export interface ChildControllerDeps {
  /** 取当前 in-proc server(child 起来后非空)。 */
  getServer: () => SendspinServer | null;
  /** 停止 in-proc 运行时(关服务/停 mDNS/停桥接,不碰主进程 QC/PM)。 */
  stopRuntime: () => Promise<void>;
}

export class SendspinChildController extends ChildRpcHost<SendspinChildToParent, SendspinSnapshot> {
  private readonly deps: ChildControllerDeps;
  private readonly sendRaw: ChildSend;
  private seq = 0;

  constructor(deps: ChildControllerDeps, send: ChildSend) {
    super({
      send,
      buildState: () => this.buildState(),
      dispatch: (op, payload) => this.dispatch(op, payload),
      onStop: () => deps.stopRuntime(),
    });
    this.deps = deps;
    this.sendRaw = send;
    // [组A] 自愈分级动作上行:守卫(selfhealBus.request) → 1s 周期 drain → emit 主进程。
    // 延迟容忍秒级(armed 10s + 30s 冷却的节奏),1s 周期足够;onStop 里清 interval。
    const selfhealTimer = setInterval(() => {
      for (const a of selfhealBus.drain()) {
        try {
          this.sendRaw({ t: "bridgeSelfhealAction", deviceId: a.deviceId, level: a.level, shiftUs: a.shiftUs });
        } catch { /* 通道断了不影响推流,丢失可容忍 —— 下轮 armed 重新累计会再次触发同一分级 */ }
      }
    }, 1000);
    selfhealTimer.unref?.();
    // 泵「新曲开始出声」→ 主进程(立刻放开封面延迟 + 广播状态)。
    setAudibleStartSink((clientId, songId, positionMs, durationMs) => {
      try {
        this.sendRaw({ t: "audibleStarted", clientId, songId, positionMs, durationMs });
      } catch { /* 通道断了不影响推流 */ }
    });
    // Phase 5(§5.2):子进程启动即清扫陈旧 mfab socket(探针连接被拒才删,
    // 活 listener 不动);fire-and-forget,绝不阻塞启动。
    void cleanupStaleBridgeSockets().catch(() => { /* 清理失败不拖垮启动 */ });
  }

  /** 组装快照消息。⚠️ 配对记录剥离 pskHex/pskId —— 配对密钥永不出子进程。 */
  buildState(): SendspinStateEnvelope | null {
    const srv = this.deps.getServer();
    if (!srv) return null;
    const clients: ClientMirrorMsg[] = [...srv.clients.values()]
      .filter((c) => !!c.clientId)
      .map((c) => ({
        clientId: c.clientId!,
        name: c.name || c.clientId!,
        roles: [...c.roles],
        legacy: c.legacy,
        ready: c.ready,
        remoteHost: c.remoteHost,
        dialed: c.dialed,
        dialHost: c.dialHost,
        dialPort: c.dialPort,
        volume: c.volume,
        muted: c.muted,
      }));
    const groups: GroupMirrorMsg[] = [...srv.groups.values()].map((g) => ({
      name: g.name,
      volume: g.volume,
      muted: g.muted,
      current: g.current ? { ...g.current } : null,
    }));
    const records: PairRecordMirrorMsg[] = (srv.pairingStore?.listRecords() ?? []).map((r) => ({
      clientId: r.clientId,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
      approved: srv.pairingStore?.isApproved(r.clientId) ?? false,
    }));
    const attempts = srv.pairing?.listAttempts() ?? [];
    return { t: "state", clients, groups, records, attempts };
  }

  private async dispatch(op: string, p: any): Promise<unknown> {
    const srv = this.deps.getServer();
    switch (op) {
      case "paceBump": {
        // 走进程内全局总线（见 paceBumpBus 注释：实例方法在 server 重建后失效）
        const ms = Number((p as { ms?: number } | undefined)?.ms);
        // deficitMs：桥侧算的「离目标水位还差多少」，供投递侧限制 bulk 量。
        const deficitMs = Number((p as { deficitMs?: number } | undefined)?.deficitMs);
        if (Number.isFinite(ms) && ms > 0) {
          paceBumpBus.add(ms, Number.isFinite(deficitMs) ? deficitMs : 0);
        }
        return true;
      }
      case "bridgeResetDelivery": {
        if (!srv) throw new Error("sendspin server 未运行");
        const deviceId = String((p as { deviceId?: string } | undefined)?.deviceId || "");
        if (!deviceId) throw new Error("bridgeResetDelivery 缺少 deviceId");
        srv.resetDeviceDelivery(deviceId);
        return true;
      }
      case "setLogLevel": {
        // 运行期日志等级下发(2026-09-21)。子进程 stdio inherit,日志与主进程同汇
        // docker logs,但它有**独立的 logger 实例**:LOG_LEVEL 只在 fork 时读一次 env,
        // 所以设置页切换 debug 后必须显式推给它,否则推流/解码侧的 debug 明细不出现。
        const lv = String(p?.level || "").toLowerCase();
        if (isLogLevel(lv)) setLogLevel(lv);
        return null;
      }
      case "playMedia": {
        if (!srv) throw new Error("sendspin server 未运行");
        // 插件层按需加载:音源解析(插件注册表)在这里才需要,空载不常驻。
        await ensureChildPluginLayer({ logName: "sendspin-child", label: "sendspin 子进程" });
        const clientId = String(p.clientId);
        const item = p.item as QueueItem;
        playCore(srv, clientId, item, (cid, songId, message) => {
          this.emit({ t: "playFailed", clientId: cid, songId, message });
        }, p.seekPositionMs as number | undefined, undefined, (songId, reason) => {
          // ★ 判死跨进程回传:子进程这份负缓存主进程读不到,必须让主进程自己再记一次
          //   (主进程收到 songUnplayable 后写 markUnplayable)。与 playFailed 共用 emit 出口。
          this.emit({ t: "songUnplayable", clientId, songId, reason });
        }, typeof p.nextSongId === "string" && p.nextSongId ? p.nextSongId : undefined,
        // 2026-11-04 P2:主进程已裁决的源行,泵侧直接复用(零探测)。
        typeof p.preferRowId === "string" && p.preferRowId ? p.preferRowId : undefined,
        // 倍速(2026-11-14):解码 af 末尾 atempo + 泵时间轴按输出流毫秒(见 GroupPump.rate)。
        typeof p.speed === "number" && p.speed > 0 ? p.speed : undefined,
        // P0(2026-12-01):主进程预取命中 ⇒ 整曲在内存,泵跳过源解析直接起播。
        typeof p.prefetchUrl === "string" && p.prefetchUrl ? p.prefetchUrl : undefined);
        this.requestSnapshot(true); // current 元数据变化立即可见(前端歌词/封面跟随)
        return null; // pump 异步起播,不等待解码
      }
      case "armBorrow": {
        // 借流武装(见 playerCore.armBorrowCore):登记在**子进程**——泵在这里。
        if (!srv) throw new Error("sendspin server 未运行");
        const { armBorrowCore } = await import("./playerCore.js");
        return armBorrowCore(
          srv,
          String(p.targetGroup),
          String(p.sourceGroup),
          typeof p.overrideMs === "number" ? p.overrideMs : null,
        );
      }
      case "transport": {
        const clientId = String(p.clientId);
        switch (p.op) {
          case "stop":
            stopCore(srv, clientId);
            break;
          case "pause":
            pauseCore(srv, clientId);
            break;
          case "resume":
            resumePumpCore(srv, clientId);
            break;
          case "seek":
            seekCore(srv, clientId, Number(p.arg) || 0);
            break;
          case "volume":
            setVolumeCore(srv, clientId, Number(p.arg) || 0);
            break;
          default:
            throw new Error(`未知 transport op: ${p.op}`);
        }
        this.requestSnapshot(true);
        return null;
      }
      case "setMuted": {
        setMutedCore(srv, String(p.clientId), !!p.muted);
        this.requestSnapshot(true);
        return null;
      }
      case "setRate": {
        // 倍速热切换(§5 B1):**独立 op 而非复用 transport** —— transport 分支统一
        // `return null`(指令型),而这里必须把「能不能热换」的布尔回给主进程,由
        // QueueController 决定是否回落整泵重投。reason 与 transport 同为指令,
        // 故不回快照:泵提交换源后自己会 broadcastGroupState。
        if (!srv) throw new Error("sendspin server 未运行");
        return setPlaybackRateCore(srv, String(p.group), Number(p.rate));
      }
      case "groupPlay": {
        // 用户组起播:共享组＋单 pump 同一时间线(多房间同步),成员离线自动跳过。
        // Phase 3:p.bridge.sockets(主进程 bridgePrepare 产物)透传给 playGroupCore
        // 同步到组桥集合;只接受主进程下发的 socket,不自行发现 AirPlay。
        if (!srv) throw new Error("sendspin server 未运行");
        // 插件层按需加载:同 playMedia(组起播也要解析音源)。
        await ensureChildPluginLayer({ logName: "sendspin-child", label: "sendspin 子进程" });
        const members = Array.isArray(p.members) ? p.members.map(String) : [];
        const bridgeSockets: BridgeSocketSpec[] | undefined =
          Array.isArray(p.bridge?.sockets) && p.bridge.sockets.length > 0
            ? p.bridge.sockets
            : undefined;
        playGroupCore(srv, String(p.group), members, p.item as QueueItem, (cid, songId, message) => {
          this.emit({ t: "playFailed", clientId: cid, songId, message });
        }, p.seekPositionMs as number | undefined, bridgeSockets, (songId, reason) => {
          // ★ 同上:用户组起播的判死同样要回传主进程。
          this.emit({ t: "songUnplayable", clientId: String(p.group), songId, reason });
        }, typeof p.nextSongId === "string" && p.nextSongId ? p.nextSongId : undefined,
        // 2026-11-04 P2:同上,组起播也复用主进程裁决行。
        typeof p.preferRowId === "string" && p.preferRowId ? p.preferRowId : undefined,
        // 倍速(2026-11-14):同 playMedia,组泵同样按倍速解码并推进时间轴。
        typeof p.speed === "number" && p.speed > 0 ? p.speed : undefined,
        // P0(2026-12-01):预取命中地址,组泵同样跳过源解析。
        typeof p.prefetchUrl === "string" && p.prefetchUrl ? p.prefetchUrl : undefined);
        this.requestSnapshot(true);
        return null;
      }
      case "bridgeAttach": {
        // Phase 3:向指定组挂桥(不触发起播;组已在播时下一帧即开始投递)。
        if (!srv) throw new Error("sendspin server 未运行");
        const specs: BridgeSocketSpec[] = Array.isArray(p.sockets) ? p.sockets : [];
        syncGroupBridges(srv.group(String(p.group)), specs);
        this.requestSnapshot(true);
        return { attached: srv.group(String(p.group)).bridges.size };
      }
      case "bridgeDetach": {
        if (!srv) throw new Error("sendspin server 未运行");
        const removed = detachGroupBridge(srv.group(String(p.group)), String(p.deviceId));
        this.requestSnapshot(true);
        return { removed };
      }
      case "bridgeStatus": {
        // 组桥状态(子进程侧事实):group/deviceId/generation/state/统计。
        const out: unknown[] = [];
        for (const g of srv?.groups.values() ?? []) {
          for (const [deviceId, h] of g.bridges) {
            const st = typeof h.stats === "function" ? h.stats() : undefined;
            out.push({
              group: g.name,
              deviceId,
              generation: typeof h.generation === "number" ? h.generation : null,
              state: st?.state ?? null,
              sentFrames: st?.sentFrames ?? null,
              maxQueueMs: st?.maxQueueMs ?? null,
              droppedFrames: st?.droppedFrames ?? null,
              // [P1-05] 死成员淘汰依据(主进程 watchdog 读)。
              downMs: st?.downMs ?? null,
              permanentLoss: st?.permanentLoss ?? false,
            });
          }
        }
        return out;
      }
      case "groupStop": {
        stopGroupCore(srv, String(p.group));
        this.requestSnapshot(true);
        return null;
      }
      case "groupJoin": {
        // 播中加入走直播沿(无需历史),空闲仅登记。调用方(路由层)据 live 决定提示。
        if (!srv) throw new Error("sendspin server 未运行");
        const r = joinGroupCore(srv, String(p.group), String(p.clientId));
        this.requestSnapshot(true);
        return r;
      }
      case "groupLeave": {
        if (!srv) throw new Error("sendspin server 未运行");
        const removed = leaveGroupCore(srv, String(p.group), String(p.clientId));
        this.requestSnapshot(true);
        return removed;
      }
      case "bridgeSync": {
        // Phase 5(§5.2):主进程把桥规格同步到活跃组(播中加入带 ring 回填 /
        // 摘除 / 子进程重启后 re-attach),规格数组即目标态,幂等。
        if (!srv) throw new Error("sendspin server 未运行");
        const sockets = Array.isArray(p?.sockets) ? (p.sockets as BridgeSocketSpec[]) : [];
        const backfilled = bridgeSyncCore(srv, String(p.group), sockets);
        this.requestSnapshot(true);
        return { synced: sockets.length, backfilled };
      }
      case "poll": {
        const st = pollCore(srv, String(p.clientId));
        return st;
      }
      case "pumpActive":
        return pumpActiveCore(srv, String(p.clientId));
      case "announceProbe": {
        if (!srv) throw new Error("sendspin server 未运行");
        // 必须在主进程 qc.deactivate **之前**调用:捕获恢复现场(在播?进度?)。
        return announceProbeCore(srv, String(p.peerId));
      }
      case "announce": {
        if (!srv) throw new Error("sendspin server 未运行");
        const r = await announceCore(srv, String(p.peerId), String(p.url), {
          volume: typeof p.volume === "number" ? p.volume : undefined,
          timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : undefined,
          savedPos: Number(p.savedPos) || 0,
        });
        this.requestSnapshot(true);
        return r;
      }
      case "dial": {
        if (!srv) throw new Error("sendspin server 未运行");
        const conn = await srv.dialPlayer(String(p.url), Number(p.timeoutMs) || 15000);
        this.requestSnapshot(true);
        return { clientId: conn.clientId, name: conn.name };
      }
      case "clearNoRedial": {
        srv?.clearNoRedial(String(p.host), Number(p.port));
        return null;
      }
      case "wakeDiscovery": {
        // 音流等待阶段主动催一次自动发现(重建 browser + 名单补枪)。实现与 in-proc
        // 路径共用 index.ts 的同一个核心 —— 主进程直调那两个函数在 fork 下是空转的
        // (见 index.ts wakeSendspinDiscovery 的注释),必须走这条 RPC。
        const { wakeDiscoveryCore } = await import("./index.js");
        return wakeDiscoveryCore();
      }
      case "dialList":
        return this.dialTargets();
      case "dialRemember":
        return this.remember(p.host, p.port);
      case "dialForget":
        return this.forget(p.host, p.port);
      case "setApproved": {
        if (!srv?.pairingStore) throw new Error("sendspin server 未运行");
        await srv.pairingStore.setApproved(String(p.clientId), !!p.approved);
        this.requestSnapshot(true);
        return null;
      }
      case "disconnect": {
        // 断开某客户端现存连接(不删配对记录):禁用设备时用 —— 配对照旧保留,
        // 设备下次连按禁用态决定是否注册 peer(见 registerServerPlayer)。
        if (!srv) throw new Error("sendspin server 未运行");
        let n = 0;
        for (const conn of [...srv.clients.values()]) {
          if (conn.clientId === String(p.clientId)) {
            try { conn.close(); n++; } catch { /* ignore */ }
          }
        }
        this.requestSnapshot(true);
        return n;
      }
      case "unpair": {
        if (!srv?.pairingStore) throw new Error("sendspin server 未运行");
        const ok = await srv.pairingStore.removeRecord(String(p.clientId));
        // 解绑即断开该客户端现存连接:下次连回落 sentinel,走重新配对/批准。
        const { esphomeBridge } = await import("./esphomeBridge.js");
        for (const conn of [...srv.clients.values()]) {
          if (conn.clientId === String(p.clientId)) {
            // 6053 桥按 host 登记:连接还在时先解挂,免得库里密钥已删、桥仍用旧密钥连着。
            try { esphomeBridge.syncDevice(conn.remoteHost, "", 0); } catch { /* ignore */ }
            try { conn.close(); } catch { /* ignore */ }
          }
        }
        // 解绑 = 这台设备从没被配置过(状态行/6053 密钥/改名/隐藏全清;
        // 连接保持在线,故不动播放队列与群组成员)。与 in-proc sendspinUnpair 同语义。
        try {
          const { purgeDeviceArtifacts } = await import("./deviceState.js");
          purgeDeviceArtifacts(String(p.clientId));
        } catch { /* ignore */ }
        this.requestSnapshot(true);
        return ok;
      }
      case "pairStart": {
        if (!srv?.pairing) throw new Error("sendspin server 未运行");
        await srv.pairing.start(String(p.clientId), String(p.method), p.format ?? "digits");
        this.requestSnapshot(true);
        return null;
      }
      case "pairCode": {
        if (!srv?.pairing) throw new Error("sendspin server 未运行");
        await srv.pairing.enterCode(String(p.clientId), String(p.code));
        this.requestSnapshot(true);
        return null;
      }
      case "pairToken": {
        if (!srv?.pairing) throw new Error("sendspin server 未运行");
        await srv.pairing.pairWithToken(String(p.clientId), String(p.token));
        this.requestSnapshot(true);
        return null;
      }
      case "pairCancel": {
        srv?.pairing?.cancel(String(p.clientId));
        this.requestSnapshot(true);
        return null;
      }
      case "esphomeStatus": {
        // 6053 已无全局配置:只回每台设备各自的快照(pskConfigured/port 在单设备里)。
        const { esphomeBridge } = await import("./esphomeBridge.js");
        return { devices: srv ? esphomeBridge.snapshot() : [] };
      }
      // 单台设备的 6053 凭据变更:填了密钥就连,清空就断。
      case "esphomeSync": {
        const { esphomeBridge } = await import("./esphomeBridge.js");
        esphomeBridge.syncDevice(String(p.host ?? ""), String(p.psk ?? ""), Number(p.port) || 0);
        this.requestSnapshot(true);
        return null;
      }
      case "esphomeVolume": {
        const { esphomeBridge } = await import("./esphomeBridge.js");
        // 入参 0..100(与前端滑杆一致),桥内部按 0..1 发给设备。
        return esphomeBridge.setVolume(String(p.host ?? ""), Number(p.volume) / 100);
      }
      case "esphomeMute": {
        const { esphomeBridge } = await import("./esphomeBridge.js");
        return esphomeBridge.setMuted(String(p.host ?? ""), p.muted === true);
      }
      case "esphomeReadVolume": {
        const { esphomeBridge } = await import("./esphomeBridge.js");
        const v = esphomeBridge.mirroredVolume(String(p.host ?? ""));
        return v ? { volume: Math.round(v.volume * 100), muted: v.muted } : null;
      }
      case "sinkHealth": {
        // 开环检测只读:设备是否还在消费音频(ok/degraded/stalled)。
        // 只读、不改任何状态 —— 判定与自愈都发生在子进程内部的采样轮上。
        return srv?.sinkHealthOf(String(p?.clientId ?? "")) ?? "ok";
      }
      case "bridgeHealth": {
        // [S8 任务 2]主进程转发的逐设备入向积压(airplay bridgeStats → supervisor
        // → 本 rpc;[S8 复核④]如实命名 backlogMs)。整体替换进 server,广播 tick 的
        // 逐设备投递窗口上沿用它(ceil = max(now+2s+ahead, now+backlog+500ms))。
        // 7ba87e0d 之前 minInQueueMs 版本没有本接收端 ⇒ 转发被 catch 丢弃。
        const m = (p as { backlogMs?: Record<string, number> }).backlogMs;
        if (m && typeof m === "object") srv?.setBridgeBacklog(m);
        // [组A] lateTotal 与 backlogMs 同链上行(设备累计 late 帧)——自愈分级 retime
        // 的 shift 估计输入。缺省空对象 = 无数据,守卫按「无增量」处理(不乱估)。
        const lt = (p as { lateTotal?: Record<string, number> }).lateTotal;
        if (lt && typeof lt === "object") srv?.setBridgeLateTotal(lt);
        // [方案A 2026-11-26] 设备侧「已收未播」,与 backlogMs 同链上行。泵侧曲末
        // 续静音量 = extraDrain −(backlog + deviceLead) ⇒ 只有真会播空才补,
        // 否则一帧不补(旧行为无条件补满 ⇒ 每首 8~30s 可闻静音)。
        const dl = (p as { deviceLeadMs?: Record<string, number> }).deviceLeadMs;
        if (dl && typeof dl === "object") srv?.setBridgeDeviceLead(dl);
        return null;
      }
      case "applyCfg": {
        // 配置热更新(主进程 DB 为单一可信源):只管 server 字段。
        const cfg = p as SendspinIpcConfig;
        if (srv) {
          srv.allowLegacyClients = cfg.allowLegacyClients;
          srv.preferredCodec = cfg.preferredCodec;
        }
        this.requestSnapshot(true);
        return null;
      }
      case "stop":
        // 主进程的 stop:清干净 → 回应 → 入口收到 res 后自行退出。
        await this.deps.stopRuntime();
        this.dispose();
        this.emit({ t: "stopped" });
        return null;
      default:
        throw new Error(`未知 sendspin rpc op: ${op}`);
    }
  }

  // dial targets 文件操作走 index.ts 的共享逻辑(同 identityDir)。
  private async dialTargets(): Promise<unknown[]> {
    const idx = await import("./index.js");
    return idx.listDialTargets();
  }
  private async remember(host: string, port: number): Promise<boolean> {
    const idx = await import("./index.js");
    await idx.rememberDialTarget(String(host), Number(port));
    return true;
  }
  private async forget(host: string, port: number): Promise<boolean> {
    const idx = await import("./index.js");
    return idx.forgetDialTarget(String(host), Number(port));
  }

  get nextSeq(): number {
    return ++this.seq;
  }
}

/** 供 child.ts 复用的消息类型别名(保持既有引用不变)。 */
export type SendspinChildMessage = ParentToSendspinChild;
