// 媒体源:复用 probeMediaSource(WebDAV / SMB / 本地)。
import { probeMediaSource, type MediaSourceRecord } from "../../source/mediaProbe.js";
import type { CheckResult } from "../types.js";
import { withCheckTimeout } from "./util.js";

export async function checkMediaSource(
  source: MediaSourceRecord,
  timeoutMs: number,
): Promise<CheckResult> {
  const id = `media:${source.id || ""}`;
  const name = source.name || source.id || "媒体源";
  const { result } = await withCheckTimeout("media_source", id, name, timeoutMs, async () => {
    const r = await probeMediaSource(source, Math.max(1000, timeoutMs - 200));
    return { ok: r.success, reason: r.error || r.message };
  });
  return result;
}
