// [P0-B 2026-11-29] 刚激活的连接迁组时不得立刻收「旧 solo 组 stream/end + stopped」:
//   240 真机取证 08:04/08:15 —— 设备拨入→activated→迁组收到 stopped 后 20–300ms 自断 WS,
//   重拨状态机随后 2s 一发连拨 15 次(自我竞争)。长期有效组的成员迁移保持原行为。
import { describe, it, expect } from "vitest";
import { joinGroupCore } from "../../src/services/sendspin/playerCore.js";
import { makeLegacyConn, makeServer } from "./_connStubs.js";

function framesAfter(ws: any, from: number): any[] {
  return ws.sent
    .slice(from)
    .map((f: any) => {
      try { return JSON.parse(String(f.data)); } catch { return null; }
    })
    .filter(Boolean);
}

describe("P0-B 刚激活连接迁组", () => {
  it("刚激活(2s 内)+ 旧组是自己的 solo 空组 → 不向它发 stream/end 或 stopped", () => {
    const { srv } = makeServer();
    const { conn, ws } = makeLegacyConn(srv);
    expect(conn.activatedAt).toBeGreaterThan(0);

    const solo = srv.group(conn.clientId);
    conn.group = solo;
    solo.add(conn);
    expect(srv.clients.get(conn.clientId!)).toBe(conn);

    const ug = srv.group("ug:fresh-1");
    (ug as any).current = { songId: "s1", title: "t", durationMs: 60_000 };

    const from = ws.sent.length;
    const r = joinGroupCore(srv, "ug:fresh-1", conn.clientId!);
    expect(r.joined).toBe(true);

    const frames = framesAfter(ws, from);
    expect(frames.filter((m) => m.type === "stream/end")).toHaveLength(0);
    expect(
      frames.filter((m) => m.type === "group/update" && m.payload?.playback_state === "stopped"),
    ).toHaveLength(0);
    // 迁入后仍应有新组的 group/update(playing),证明只是静默摘旧组。
    expect(
      frames.some((m) => m.type === "group/update" && m.payload?.playback_state === "playing"),
    ).toBe(true);
  });

  it("长期有效的组成员迁移 → 保持原行为(stream/end + 旧组 stopped)", () => {
    const { srv } = makeServer();
    const { conn, ws } = makeLegacyConn(srv, { client_id: "LEGACY-OLD" });
    conn.activatedAt = Date.now() - 10_000;

    const solo = srv.group(conn.clientId);
    (solo as any).current = { songId: "old", title: "old", durationMs: 60_000 };
    conn.group = solo;
    solo.add(conn);

    const ug = srv.group("ug:old-1");
    (ug as any).current = { songId: "new", title: "new", durationMs: 60_000 };

    const from = ws.sent.length;
    joinGroupCore(srv, "ug:old-1", conn.clientId!);

    const frames = framesAfter(ws, from);
    expect(frames.filter((m) => m.type === "stream/end")).toHaveLength(1);
    expect(
      frames.filter(
        (m) => m.type === "group/update" && m.payload?.group_id === solo.name,
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });
});
