// 自动生成 —— 由 index.ts 物理拆分而来（wish 域，3 条路由）。零逻辑改动。
import type { Hono } from "hono";
import { Readable } from "node:stream";
import {
  PERM,
  and,
  count,
  db,
  desc,
  eq,
  permMiddleware,
  sql,
  uuidv4,
  wishes,
} from "./shared.js";

export function registerWish(app: Hono): void {
app.get("/v1/wish", permMiddleware(PERM.WISH_VIEW), (c) => {
  const page = Math.max(1, parseInt(c.req.query("page") || "1") || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query("pageSize") || "20") || 20));
  const query = (c.req.query("query") || "").trim();
  const status = (c.req.query("status") || "").trim();
  // 2026-12-16: 原实现 db.select().from(wishes).all() 全表 7430 行拉回再 JS filter/sort/slice
  // （240 实测 31~36ms/次）。改为 SQL 过滤 + count + 排序分页下推；wishes 表体量小，单次
  // 列表只返回当前页。搜索语义保持「songTitle 或 artist 不区分大小写包含」。
  const conds: any[] = [];
  if (status) conds.push(eq(wishes.status, status));
  if (query) {
    const q = query.toLowerCase();
    conds.push(sql`(instr(lower(coalesce(${wishes.songTitle}, '')), ${q}) > 0 OR instr(lower(coalesce(${wishes.artist}, '')), ${q}) > 0)`);
  }
  const where = conds.length ? and(...conds) : undefined;
  const total = (where
    ? db.select({ n: count() }).from(wishes).where(where).get()
    : db.select({ n: count() }).from(wishes).get())?.n ?? 0;
  const base = where ? db.select().from(wishes).where(where) : db.select().from(wishes);
  const items = base
    .orderBy(desc(wishes.createdAt))
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .all();
  return c.json({ total, page, pageSize, items });
});

app.post("/v1/wish", permMiddleware(PERM.WISH_VIEW), async (c) => { const user = c.get("user"); const body = await c.req.json(); const id = uuidv4(); db.insert(wishes).values({ id, userId: user?.id || "", songTitle: body.songTitle, artist: body.artist || "", album: body.album || "", status: "pending" }).run(); return c.json({ id }); });

// Export ALL wishes as "artist songTitle" lines (for copying to import into download tools)

app.get("/v1/wish/export", permMiddleware(PERM.WISH_VIEW), (c) => {
  // 2026-12-22: 改为分页读取 + 逐行流式写出 JSON 字符串，不再把全量 wishes 行和
  // 整份 text 字符串同时留在内存；导出语义（createdAt 倒序、按行拼接）保持不变。
  const total = db.select({ n: count() }).from(wishes).get()?.n ?? 0;
  const pageSize = 500;
  async function* generate(): AsyncGenerator<Buffer, void, void> {
    yield Buffer.from(`{"text":"`, "utf8");
    let first = true;
    for (let offset = 0; ; offset += pageSize) {
      const rows = db.select({ artist: wishes.artist, songTitle: wishes.songTitle })
        .from(wishes)
        .orderBy(desc(wishes.createdAt))
        .limit(pageSize)
        .offset(offset)
        .all();
      if (rows.length === 0) break;
      for (const w of rows) {
        const line = [w.artist, w.songTitle].filter(Boolean).join(" ");
        if (!line) continue;
        const escaped = JSON.stringify(line).slice(1, -1);
        yield Buffer.from((first ? "" : "\\n") + escaped, "utf8");
        first = false;
      }
      if (rows.length < pageSize) break;
    }
    yield Buffer.from(`","count":${total}}`, "utf8");
  }
  const nodeStream = Readable.from(generate(), { objectMode: false });
  return new Response(Readable.toWeb(nodeStream) as any, {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
});

// ==================== Stats ====================
}
