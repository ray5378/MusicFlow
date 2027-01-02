// HAOS 摄像头透传流的回收单测:客户端断开 / 上游 close 均销毁上游流,避免 socket 悬挂。
import "../plugins/_env.js";
import { describe, it, expect } from "vitest";
import { PassThrough } from "node:stream";
import { haosStreamResponse } from "../../src/routes/api/haos.js";

describe("haosStreamResponse 透传流回收", () => {
  it("客户端连接提前断开(abort)时销毁上游流", async () => {
    const ctrl = new AbortController();
    const upstream = new PassThrough();
    const res = haosStreamResponse(
      { req: { raw: { signal: ctrl.signal } } },
      upstream,
      200,
      { "content-type": "video/mp2t" },
    );
    expect(res.status).toBe(200);
    expect(upstream.destroyed).toBe(false);
    ctrl.abort();
    expect(upstream.destroyed).toBe(true);
    await expect(res.body?.cancel()).resolves.toBeUndefined();
  });

  it("上游自身 close 后不因后续 abort 抛错或重复销毁", async () => {
    const ctrl = new AbortController();
    const upstream = new PassThrough();
    const res = haosStreamResponse({ req: { raw: { signal: ctrl.signal } } }, upstream, 200, {});
    const closed = new Promise<void>((resolve) => upstream.once("close", () => resolve()));
    upstream.destroy();
    await closed;
    expect(upstream.destroyed).toBe(true);
    expect(() => ctrl.abort()).not.toThrow();
    // 上游已异常关闭:Web 侧观察到 Premature close 终止,而不是永久悬挂
    await expect(res.body?.cancel()).rejects.toThrow();
  });

  it("无 signal 的上下文仍正常返回 Response 并在上游 close 时回收", () => {
    const upstream = new PassThrough();
    const res = haosStreamResponse({}, upstream, 206, { "cache-control": "no-store" });
    expect(res.status).toBe(206);
    expect(res.headers.get("cache-control")).toBe("no-store");
    upstream.destroy();
    expect(upstream.destroyed).toBe(true);
  });

  it("Web 侧 cancel 后上游残留 data 事件不再抛 ERR_INVALID_STATE 崩溃", async () => {
    const upstream = new PassThrough();
    const res = haosStreamResponse({}, upstream, 200, {});
    const reader = res.body!.getReader();
    upstream.write(Buffer.from("chunk-1"));
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("chunk-1");
    await reader.cancel();
    expect(upstream.destroyed).toBe(true);
    // 复现 Node 22 Readable.toWeb 竞态:cancel 后仍有已排队的 data 事件派发
    expect(() => upstream.emit("data", Buffer.from("late-chunk"))).not.toThrow();
    expect(() => upstream.emit("end")).not.toThrow();
    expect(() => upstream.destroy(new Error("late-error"))).not.toThrow();
  });

  it("正常流式输出多块数据并在 end 后结束 Web 流", async () => {
    const upstream = new PassThrough();
    const res = haosStreamResponse({}, upstream, 200, {});
    const reader = res.body!.getReader();
    upstream.write(Buffer.from("a"));
    upstream.write(Buffer.from("b"));
    upstream.end();
    const parts: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(new TextDecoder().decode(value));
    }
    expect(parts.join("")).toBe("ab");
    expect(upstream.destroyed).toBe(true);
  });
});
