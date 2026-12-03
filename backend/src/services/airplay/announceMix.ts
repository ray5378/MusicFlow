// ==================== 桥会话公告混音(duck + 叠加)(P2 F04)====================
//
// 语义(对齐 MA `ANNOUNCE_FILE` + `ANNOUNCE_AT_UNIX_MS` + `ANNOUNCE_DUCK_DB`):
//   - 不 flush、不重锚、不重建会话 —— 组时间线与 RTP 映射原样保留;
//   - 公告窗口内把媒体增益压到 duck(默认 -20dB),窗口两端各做 fade,避免爆音;
//   - 公告 PCM 按「可听时刻」叠加到媒体上,窗外的帧逐字节不变。
//
// 落点:子进程 RAOP 发送节拍里 producer 产出块后、写 socket 前(见 bridgeSession
// pullChunk + raop.streamBridge 的 audibleAtUs)。因此已提前写出的包不会被改写,
// 生效延迟 ≈ 接收端保持深度 L + SAFETY(约 1.2~1.5s),这是该架构下的下限。
//
// 本文件纯函数(时钟/采样率由调用方给),便于单测。
export interface BridgeAnnouncement {
  /** outRate 下的 s16le 交错立体声(长度 = frames*2)。 */
  pcm: Int16Array;
  /** 可听时刻区间(host µs)。 */
  startUs: bigint;
  endUs: bigint;
  /** 媒体衰减线性增益(10^(db/20))。 */
  duckGain: number;
  /** 窗口两端线性 fade 时长(µs)。 */
  fadeUs: bigint;
}

/** 窗口内某时刻的媒体增益:两端线性 fade(边缘 = 1,中部 = duck)。 */
function duckGainAt(a: BridgeAnnouncement, tUs: bigint): number {
  const fromStart = tUs - a.startUs;
  const toEnd = a.endUs - tUs;
  if (a.fadeUs > 0n && fromStart < a.fadeUs) {
    return 1 - (1 - a.duckGain) * (Number(fromStart) / Number(a.fadeUs));
  }
  if (a.fadeUs > 0n && toEnd < a.fadeUs) {
    return 1 - (1 - a.duckGain) * (Number(toEnd) / Number(a.fadeUs));
  }
  return a.duckGain;
}

/** 把若干公告窗口混进一块媒体 PCM。
 *  @param chunk       交错立体声(outRate),载体由 `bytesPerSample` 决定,**不修改入参**;
 *  @param audibleAtUs 该块首帧的可听时刻(host µs);
 *  @param bytesPerSample 2 = s16le(默认)、4 = s32le 左对齐 24bit(hires);
 *  @returns 原 buffer(无重叠)或新 buffer(有重叠)。 */
export function mixBridgeAnnouncement(
  chunk: Buffer,
  audibleAtUs: bigint,
  sampleRate: number,
  list: readonly BridgeAnnouncement[],
  bytesPerSample = 2,
): Buffer {
  const bps = bytesPerSample === 4 ? 4 : 2;
  const frames = Math.floor(chunk.length / (bps * 2));
  if (frames <= 0 || list.length === 0 || sampleRate <= 0) return chunk;
  const frameUs = 1_000_000 / sampleRate;
  const chunkEndUs = audibleAtUs + BigInt(Math.round(frames * frameUs));
  let out: Buffer | null = null;
  for (const a of list) {
    // 半开区间 [startUs, endUs) 与块区间求交;无交集整块跳过。
    if (a.endUs <= audibleAtUs || a.startUs >= chunkEndUs) continue;
    if (out === null) out = Buffer.from(chunk); // 只在首次命中时复制
    const data16 = bps === 2 ? new Int16Array(out.buffer, out.byteOffset, out.length >> 1) : null;
    const data32 = bps === 4 ? new Int32Array(out.buffer, out.byteOffset, out.length >> 2) : null;
    for (let i = 0; i < frames; i++) {
      const tUs = audibleAtUs + BigInt(Math.round(i * frameUs));
      if (tUs < a.startUs || tUs >= a.endUs) continue;
      const gain = duckGainAt(a, tUs);
      const ovFrame = Math.floor((Number(tUs - a.startUs) / 1_000_000) * sampleRate);
      const oi = ovFrame * 2;
      for (let ch = 0; ch < 2; ch++) {
        const idx = i * 2 + ch;
        const ov = oi + ch < a.pcm.length ? a.pcm[oi + ch] : 0;
        if (data32) {
          // 公告 s16 → 左对齐 32bit(×65536),与 24bit 媒体同刻度叠加。
          const v = Math.round(data32[idx] * gain + ov * 65536);
          data32[idx] = v > 2147483647 ? 2147483647 : v < -2147483648 ? -2147483648 : v;
        } else {
          const v = Math.round(data16![idx] * gain + ov);
          data16![idx] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
        }
      }
    }
  }
  return out ?? chunk;
}

/** 丢弃已结束(含尾 fade)的窗口;返回是否仍有活动公告。 */
export function pruneAnnouncements(list: BridgeAnnouncement[], nowUs: bigint): void {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].endUs + list[i].fadeUs <= nowUs) list.splice(i, 1);
  }
}
