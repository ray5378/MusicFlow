// 上游截断对账单测(2026-10-27,《纵身一跃》事故防线,G15):
// 响应头 content-length 与实收字节不一致时,fetchWholeSongBuffered 不得以 ok:true
// 交回残缺 Buffer —— 上游提前 EOF(连接被代理/源中途掐断)必须显式失败(stalled),
// 走重试/换源路径,判官与负缓存才能拿到「坏源」的硬证据。
// 240 实测:汽水 VIP 源答应 972KB 实收 <64KB,旧代码当成功 → 判官只能按 too-small
// 弱信号放行 → 播 60s 断一次,每次重蹈。
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWholeSongBuffered } from "../../src/services/source/bufferedFetch.js";

const CFG = { retries: 0, stallMs: 5_000, deadlineMs: 10_000 } as const;

function stubFetch(body: Buffer, headers: Record<string, string>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array(body), { status: 200, headers })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchWholeSongBuffered 上游截断对账(G15)", () => {
  it("实收 < content-length×90% ⇒ ok:false kind=stalled(err=upstream truncated)", async () => {
    stubFetch(Buffer.alloc(1_000, 0x1f), {
      "content-type": "audio/mpeg",
      "content-length": String(100_000),
    });
    const r = await fetchWholeSongBuffered("http://upstream/song.mp3", {}, CFG);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("stalled");
      expect(r.err || "").toContain("upstream truncated");
      expect(r.err || "").toContain("content-length=100000");
      expect(r.err || "").toContain("received=1000");
    }
  });

  it("实收 ≥ content-length×90% ⇒ ok:true(容差内不误杀,打包差异不拦真音频)", async () => {
    stubFetch(Buffer.alloc(95_000, 0x1f), {
      "content-type": "audio/mpeg",
      "content-length": String(100_000),
    });
    const r = await fetchWholeSongBuffered("http://upstream/song.mp3", {}, CFG);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.bytes).toBe(95_000);
  });

  it("无 content-length(chunked)不对账 ⇒ 语义不变 ok:true,完整性交给判官硬下界", async () => {
    stubFetch(Buffer.alloc(1_000, 0x1f), { "content-type": "audio/mpeg" });
    const r = await fetchWholeSongBuffered("http://upstream/song.mp3", {}, CFG);
    expect(r.ok).toBe(true);
  });
});

describe("fetchWholeSongBuffered WebDAV 放宽缺省(webdav: true)", () => {
  /** 响应头已到、body 永不产字节;abort 时让 reader.read() 以 abort reason 失败。 */
  function stubStalledBody() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: any, init: any) => {
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal.reason));
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "audio/flac" } });
      }),
    );
  }

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.STREAM_BUFFER_STALL_MS;
    delete process.env.STREAM_BUFFER_TIMEOUT_MS;
  });

  it("未设 env → 停摆 30s 才判 stalled(普通源 10s 档不生效)", async () => {
    vi.useFakeTimers();
    stubStalledBody();
    let settled: any = null;
    const p = fetchWholeSongBuffered("http://dav/slow.flac", {}, { retries: 0, webdav: true }).then((r) => {
      settled = r;
      return r;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBeNull(); // 普通源缺省 10s 已判停摆,WebDAV 不放宽到 30s 之前不判
    await vi.advanceTimersByTimeAsync(20_000);
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("stalled");
  });

  it("显式 env STREAM_BUFFER_STALL_MS 仍可覆盖 WebDAV 缺省", async () => {
    vi.useFakeTimers();
    process.env.STREAM_BUFFER_STALL_MS = "500";
    stubStalledBody();
    let settled: any = null;
    const p = fetchWholeSongBuffered("http://dav/slow.flac", {}, { retries: 0, webdav: true }).then((r) => {
      settled = r;
      return r;
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("stalled");
  });

  it("未设 env → 响应头挂死按 WebDAV 缺省 120s 超时(普通源 18s 档不生效)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: any, init: any) => new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(init.signal.reason));
      })),
    );
    let settled: any = null;
    const p = fetchWholeSongBuffered("http://dav/hang.flac", {}, { retries: 0, webdav: true }).then((r) => {
      settled = r;
      return r;
    });
    await vi.advanceTimersByTimeAsync(18_000);
    expect(settled).toBeNull(); // 普通源缺省 18s 已超时,WebDAV 缺省 120s 仍在等
    await vi.advanceTimersByTimeAsync(102_000);
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("timeout");
  });
});
