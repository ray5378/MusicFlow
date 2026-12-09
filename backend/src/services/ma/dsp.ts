// ==================== per-player 音色（DSP）转发给 MA（B 方案，2026-12-10） ====================
//
// 【为什么存在】MA-Only 架构：MF 管源（媒体库 / 队列权威 / 字节交付），MA 管播
//   （解码 → DSP → 编码 → 传输 → 设备）。三条协议（AirPlay / DLNA / Sendspin）的
//   音频处理都发生在 MA 的 output plan 里 —— MA 侧的调用点是
//   `providers/airplay/stream_session.py` 与 `providers/sendspin/playback.py` 里的
//   `get_player_output_plan()`。MF 若同时往自己的 ffmpeg 塞 `-af`，就是两处各调一遍 EQ：
//   系数虽然同源（`audio/dsp.ts` 本就是照 MA `helpers/dsp.py` 抄的），但对「MA 拉的
//   原始字节」那条链路根本不生效，白算一遍，还会在 MF 侧留下一份本不该存在的
//   音频处理职责（违反 SPEC.md §1.9 与负面清单第 13 条）。
//
// 【权威在哪】配置权威仍然在 MF：`player_dsp_configs` 表是唯一真源，前端只认
//   `PUT /api/player-prefs/dsp/:peerId` 这一个入口。保存时**顺带**推给 MA 执行：
//   单向推送、不回读 —— 不引入第二套 MA 原生界面，也不存在两边互相覆盖。
//
// 【为什么是 push 而不是让 MA 自己读】MA 的 DSP 配置存在它自己的 config 里，没有
//   「按 MF peerId 查」的概念；MF 的 peerId（`airplay:<id>` / `dlna:<id>` /
//   `sendspin:<id>` / `group:<gid>`）要先换算成 MA 的 universal player id 才能对上。
//   这个映射本来就有（`resolvePlayerId` / `getMaGroupPlayerId`），推送时换算一次即可。
//
// 【local 为什么不推】`local:<clientId>` 的音频在浏览器 / Flutter 客户端解，根本
//   不经过 MA —— 那条链路的 DSP 仍由 MF 出流时套 `-af`（`playerDspFilters`）。
//   三条协议推给 MA、local 留在 MF，这就是 SPEC §1.9 判定口径的直接体现。
//
// 【payload 对照】MA 模型见 `music_assistant_models/dsp.py`（本仓按 2.10 实测的
//   字段名落地）：
//     DSPConfig{ enabled, filters[], input_gain, output_gain, preset_id }
//     ParametricEQFilter{ preamp, per_channel_preamp{ALL|FL|FR}, bands[] }
//     ParametricEQBand{ type, frequency, q, gain, enabled, channel }
//     ToneControlFilter{ bass_level, mid_level, treble_level }
//     GainFilter{ gain } · BalanceFilter{ balance }
//     HighLowPassFilter{ mode, frequency, slope(12|24|48) }
import { createLogger } from "../../utils/logger.js";
import { loadMaConfig } from "./config.js";
import { getMaClient } from "./runtime.js";
import { resolvePlayerId } from "./player.js";
import type { MaDeviceKind } from "./devices.js";
import type { DspChannel, DspConfig, EqBand } from "../audio/dsp.js";

const log = createLogger("MA-DSP");

/** MA `AudioChannel` 的字面值（注意 ALL 是**大写**，与 MF 侧的小写 "all" 不同）。 */
const MA_CHANNEL: Record<DspChannel, string> = {
  all: "ALL",
  FL: "FL",
  FR: "FR",
};

interface MaDspFilter {
  type: string;
  enabled: boolean;
  [key: string]: unknown;
}

export interface MaDspConfig {
  enabled: boolean;
  filters: MaDspFilter[];
  input_gain: number;
  output_gain: number;
  preset_id: string | null;
}

/** 合法的陡度：MA `HighLowPassSlope` 只认 12 / 24 / 48（其他值 MA 会 `_missing_` 回落 12）。 */
function isSlope(v: unknown): v is 12 | 24 | 48 {
  return v === 12 || v === 24 || v === 48;
}

/** MA `DSPConfig.validate()` 的硬上限：input_gain / output_gain 必须在 ±60 dB 内。 */
function clampGain(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.max(-60, Math.min(60, db));
}

/**
 * MF `DspConfig` → MA `DSPConfig`。
 *
 * 顺序照 MF `buildFilterChain` 的链路：preamp → tone → EQ → balance → output_gain，
 * 只是 preamp 在 MA 里归属 `ParametricEQFilter.preamp`（链首），output_gain 归属
 * `DSPConfig.output_gain`（链尾，不在 filters 里）。
 *
 * `slope`（12/24/48 dB/oct）在 MA 的**参量 EQ band** 模型里没有对应字段 —— 它属于
 * 独立的 `HighLowPassFilter`。所以带合法 slope 的 high_pass / low_pass band 会被
 * **拆成一条独立的 high_low_pass filter**，而不是被悄悄降级成单节 biquad（那会改变
 * 陡度，听感对不上）。这与 `audio/dsp.ts` 里 `EqBand.slope` 的注释同源。
 */
export function toMaDspConfig(cfg: DspConfig | null): MaDspConfig {
  const filters: MaDspFilter[] = [];
  if (!cfg) return { enabled: false, filters, input_gain: 0, output_gain: 0, preset_id: null };

  const bands: EqBand[] = [];
  const splitPass: MaDspFilter[] = [];
  for (const b of cfg.parametricEq?.bands ?? []) {
    if (!b || b.enabled === false) continue;
    if ((b.type === "high_pass" || b.type === "low_pass") && isSlope(b.slope)) {
      splitPass.push({
        type: "high_low_pass",
        enabled: true,
        mode: b.type,
        frequency: b.frequency,
        slope: b.slope,
      });
      continue;
    }
    bands.push(b);
  }

  const preamp = Number(cfg.preampDb) || 0;
  const perChannel: Record<string, number> = {};
  if (cfg.perChannelPreampDb && (cfg.perChannelPreampDb.FL || cfg.perChannelPreampDb.FR)) {
    if (cfg.perChannelPreampDb.FL) perChannel.FL = Number(cfg.perChannelPreampDb.FL) || 0;
    if (cfg.perChannelPreampDb.FR) perChannel.FR = Number(cfg.perChannelPreampDb.FR) || 0;
  }
  // MA 的 preamp 挂在 ParametricEQFilter 上：即使没有 bands，只要 preamp 非 0 也得
  // 造一条 filter，否则前置增益无处安放。
  if (preamp !== 0 || Object.keys(perChannel).length > 0 || bands.length > 0) {
    filters.push({
      type: "parametric_eq",
      enabled: true,
      preamp,
      per_channel_preamp: perChannel,
      bands: bands.map((b) => ({
        type: b.type,
        frequency: Number(b.frequency) || 0,
        q: Number(b.q) || 1.0,
        gain: Number(b.gainDb) || 0,
        enabled: true,
        channel: MA_CHANNEL[b.channel ?? "all"] ?? "ALL",
      })),
    });
  }

  const tone = cfg.tone;
  const bass = Number(tone?.bassDb) || 0;
  const mid = Number(tone?.midDb) || 0;
  const treble = Number(tone?.trebleDb) || 0;
  // MA 侧「任一段为 0 ⇒ 该段不加滤镜」，所以整条 tone 全 0 时直接不推这条 filter。
  if (bass !== 0 || mid !== 0 || treble !== 0) {
    filters.push({
      type: "tone_control",
      enabled: true,
      bass_level: bass,
      mid_level: mid,
      treble_level: treble,
    });
  }

  filters.push(...splitPass);

  const balance = Number(cfg.balance) || 0;
  if (balance !== 0) {
    filters.push({ type: "balance", enabled: true, balance });
  }

  // ⚠️ `enabled` 必须把 output_gain 也算进去：MA `controllers/streams/audio.py:1714`
  // 是 `output_gain=dsp.output_gain if dsp.enabled else 0.0` —— enabled=false 时
  // 链尾增益会被**直接丢弃**。MF 侧的 `gainDb` 不受这类开关控制（buildFilterChain
  // 里它只判非 0），两边的「空配置」口径不同，这里必须按 MA 的实际行为对齐。
  // MA `DSPConfig.validate()` 限定 input_gain / output_gain ∈ [-60, 60]，超出会
  // ValueError 让整次推送失败；MF 侧 normalizeDspConfig 对 gainDb 没有上限，故在此收敛。
  const outputGain = clampGain(Number(cfg.gainDb) || 0);
  return {
    enabled: filters.length > 0 || outputGain !== 0,
    filters,
    input_gain: 0,
    output_gain: outputGain,
    preset_id: null,
  };
}

/** MF peerId → MA player id。不归 MA 的（local / 未知格式）返回 null。 */
export async function resolveMaPlayerIdForPeer(peerId: string): Promise<string | null> {
  if (!peerId) return null;
  const idx = peerId.indexOf(":");
  if (idx <= 0) return null;
  const kind = peerId.slice(0, idx);
  const id = peerId.slice(idx + 1);
  if (!id) return null;
  if (kind === "local") return null;
  if (kind === "group") {
    const { getMaGroupPlayerId } = await import("./groups.js");
    return getMaGroupPlayerId(id) ?? null;
  }
  if (kind === "airplay" || kind === "dlna" || kind === "sendspin") {
    return resolvePlayerId(kind as MaDeviceKind, id);
  }
  return null;
}

/**
 * 把一台（或一个组）的 DSP 配置推给 MA。
 *
 * 失败**只记日志不抛**：音色是偏好，不该因为它让「保存设置」整个 500 —— 用户在
 * 前端看到的是「已保存」，下一轮对账会再补一次。真正需要用户知道的是 MA 未连接，
 * 那种情况由插件页配置状态去表达，不是这里。
 */
export async function pushDspToMa(peerId: string, cfg: DspConfig | null): Promise<boolean> {
  // observe 模式下 MA 只是只读对账，写它的配置会被 MA 拒（Scope.CONFIG_PLAYERS_WRITE）。
  if (loadMaConfig().control !== "on") return false;
  const client = getMaClient();
  if (!client) return false;
  let playerId: string | null = null;
  try {
    playerId = await resolveMaPlayerIdForPeer(peerId);
  } catch (err) {
    // MA 台账里还没有这台设备（刚配对 / 刚建组 / 设备离线被剪掉）—— 等下一轮对账。
    // 这里必须留一行日志：配置存在却静默不生效是最难查的一类问题。
    log.debug(`音色跳过：MA 台账暂无该设备 peer=${peerId}`, {
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  if (!playerId) {
    log.debug(`音色跳过：不归 MA 管的 peer=${peerId}`);
    return false;
  }
  try {
    await client.command("config/players/dsp/save", {
      player_id: playerId,
      config: toMaDspConfig(cfg),
    });
    log.info(`音色已推送 MA peer=${peerId} player=${playerId} enabled=${!!cfg}`);
    return true;
  } catch (err) {
    log.warn(`音色推送 MA 失败 peer=${peerId} player=${playerId}`, {
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * 全量对账：把 MF 里的每一份配置推给 MA。
 *
 * 三个调用时机 —— ①MF 启动 / MA 运行时重连成功；②MA 设备台账重建（player id 可能
 * 因重新配对而变）；③手动触发。**串行**推送：MA 的 `save` 会触发 provider 重建
 * output plan，并发打过去只会互相顶掉。
 */
let dspSyncing = false;

export async function syncAllDspToMa(): Promise<number> {
  if (loadMaConfig().control !== "on") return 0;
  // 台账事件是突发式的（上线/下线一波会连着来几条），串行单飞即可，
  // 并发打同一条 `config/players/dsp/save` 只会互相顶掉。
  if (dspSyncing) return 0;
  dspSyncing = true;
  try {
    const { listPlayerDspConfigs } = await import("../playerDsp.js");
    const all = listPlayerDspConfigs();
    let ok = 0;
    for (const [peerId, cfg] of Object.entries(all)) {
      if (await pushDspToMa(peerId, cfg)) ok += 1;
    }
    if (Object.keys(all).length > 0) {
      log.info(`音色对账：${ok}/${Object.keys(all).length} 台已同步到 MA`);
    }
    return ok;
  } finally {
    dspSyncing = false;
  }
}
