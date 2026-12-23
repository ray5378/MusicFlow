import { describe, it, expect, vi } from "vitest";
import { probeWebDAV, probeWebDAVDetailed, WEBDAV_PROBE_TIMEOUT_MS } from "../../src/utils/localSourceProbe.js";

/** 构造最小 Response(只保留 status)。 */
function res(status: number): Response {
  return { status, ok: status >= 200 && status < 300 } as Response;
}

describe("probeWebDAV", () => {
  it("HEAD 200 即可用(快路径,不发 GET)", async () => {
    const fetchImpl = vi.fn(async (_u: any, init: any) => {
      expect(init.method).toBe("HEAD");
      return res(200);
    });
    expect(await probeWebDAV(fetchImpl as any, "http://x/file.flac", {})).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("HEAD 206 即可用", async () => {
    const fetchImpl = vi.fn(async (_u: any, init: any) => res(init.method === "HEAD" ? 206 : 200));
    expect(await probeWebDAV(fetchImpl as any, "http://x/file.flac", {})).toBe(true);
  });

  it("HEAD 403(网关不认 HEAD 直链签名) + GET Range 206 → 可用(核心回归场景)", async () => {
    const fetchImpl = vi.fn(async (_u: any, init: any) => {
      if (init.method === "HEAD") return res(403);
      expect(init.headers.Range).toBe("bytes=0-0");
      return res(206);
    });
    expect(await probeWebDAV(fetchImpl as any, "http://x/file.flac", { Authorization: "Basic x" })).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("HEAD 网络异常 + GET 206 → 可用", async () => {
    const fetchImpl = vi.fn(async (_u: any, init: any) => {
      if (init.method === "HEAD") throw new Error("network down");
      return res(206);
    });
    expect(await probeWebDAV(fetchImpl as any, "http://x/file.flac", {})).toBe(true);
  });

  it("HEAD 403 + GET 404 → 不可用(真缺失)", async () => {
    const fetchImpl = vi.fn(async (_u: any, init: any) => res(init.method === "HEAD" ? 403 : 404));
    expect(await probeWebDAV(fetchImpl as any, "http://x/missing.flac", {})).toBe(false);
  });

  it("HEAD 与 GET 双双网络异常 → 不可用", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("unreachable"); });
    expect(await probeWebDAV(fetchImpl as any, "http://x/file.flac", {})).toBe(false);
  });
});

describe("probeWebDAVDetailed — 区分真缺失与超时", () => {
  it("WebDAV 探测预算放宽到 30 秒", () => {
    expect(WEBDAV_PROBE_TIMEOUT_MS).toBe(30_000);
  });

  it("GET 明确返回 404 → unavailable(真缺失,可写失败缓存)", async () => {
    const fetchImpl = vi.fn(async (_u: any, init: any) => res(init.method === "HEAD" ? 403 : 404));
    expect(await probeWebDAVDetailed(fetchImpl as any, "http://x/missing.flac", {})).toBe("unavailable");
  });

  it("网络异常/超时 → timeout(不判死,不写失败缓存)", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("network down"); });
    expect(await probeWebDAVDetailed(fetchImpl as any, "http://x/file.flac", {})).toBe("timeout");
  });

  it("HEAD 占满预算后不再发 GET,直接返回 timeout", async () => {
    const fetchImpl = vi.fn((_u: any, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const outcome = await probeWebDAVDetailed(fetchImpl as any, "http://x/slow.flac", {}, 25);
    expect(outcome).toBe("timeout");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
