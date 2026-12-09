// P4-a：从 services/sendspin/encoding.ts 平移的纯函数（零依赖、无 ffmpeg）。
// 原位置 re-export 兼容；dlna announce 的 PCM 解码仍需要它。

/** F32 立体声 interleaved → s16le 小端 PCM(实时路径,零延迟,无 ffmpeg)。 */
export function f32ToS16(f32: Float32Array): Uint8Array {
  const out = new Uint8Array(f32.length * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < f32.length; i++) {
    const v = Math.max(-1, Math.min(1, f32[i]));
    dv.setInt16(i * 2, Math.round(v * 32767), true);
  }
  return out;
}
