// ==================== 搜索相关度守卫 · 反例夹具自测 ====================
//
// 证明守卫真的会红:在临时目录搭最小仓库骨架,逐类拆掉接线后断言 rc=1 且命中对应
// 标签;干净骨架必须 rc=0。零依赖,不读写真实源码。
//
// 用法:node backend/scripts/check-search-ranking.negtest.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = join(HERE, "check-search-ranking.mjs");
const P = (...parts) => parts.join("/");

const FILES = {
  library: P("backend", "src", "routes", "api", "library.ts"),
  shared: P("backend", "src", "routes", "api", "shared.ts"),
  playlists: P("backend", "src", "routes", "api", "playlists.ts"),
  test: P("backend", "tests", "routes", "searchRanking.test.ts"),
};

const LIB_OK = `const explicitSort = !!sortField && !!SORT_COLUMNS[sortField];
const searchOrder: any[] | null = query && !explicitSort
  ? [
      sql\`CASE
        WHEN lower(trim(\${songs.title})) = lower(\${query}) THEN 0
        WHEN lower(trim(\${songs.artist})) = lower(\${query}) THEN 1
        WHEN \${songs.title} LIKE \${query + "%"} THEN 2
        WHEN \${songs.artist} LIKE \${query + "%"} THEN 3
        WHEN lower(trim(\${songs.album})) = lower(\${query}) THEN 4
        WHEN \${songs.title} LIKE \${"%" + query + "%"} THEN 5
        WHEN \${songs.artist} LIKE \${"%" + query + "%"} THEN 6
        ELSE 7 END\`,
      asc(songs.title),
      asc(songs.id),
    ]
  : null;
const pageOrder: any[] = searchOrder ?? [orderBy];
const rows1 = db.select().from(songs).where(where).orderBy(...pageOrder).limit(pageSize).all();
const rows2 = db.select().from(songs).orderBy(...pageOrder).limit(pageSize).all();
const albumOrder: any[] = query
  ? [
      sql\`CASE
        WHEN lower(trim(\${albums.name})) = lower(\${query}) THEN 0
        WHEN lower(trim(\${albums.artist})) = lower(\${query}) THEN 1
        WHEN \${albums.name} LIKE \${query + "%"} THEN 2
        WHEN \${albums.artist} LIKE \${query + "%"} THEN 3
        ELSE 4 END\`,
      asc(albums.name),
      asc(albums.id),
    ]
  : [desc(albums.createdAt)];
const rows3 = db.select().from(albums).where(where).orderBy(...albumOrder).limit(pageSize).all();
const rows4 = db.select().from(albums).orderBy(...albumOrder).limit(pageSize).all();
`;

const SHARED_OK = `const q = query.trim().toLowerCase();
const rank = (name: string | null): number => {
  const n = (name || "").trim().toLowerCase();
  if (!q || n === q) return 0;
  if (n.startsWith(q)) return 1;
  return 2;
};
const sorted = fetched.sort((a, b) => rank(a.name) - rank(b.name) || (a.name || "").localeCompare(b.name || ""));
`;

const PLAYLISTS_OK = `const relevance = query
  ? sql\`CASE
      WHEN lower(trim(\${playlists.name})) = lower(\${query}) THEN 0
      WHEN \${playlists.name} LIKE \${query + "%"} THEN 1
      ELSE 2 END\`
  : null;
orderByExpr = relevance ? [relevance, dailyOrder, desc(recency)] : [dailyOrder, desc(recency)];
`;

const TEST_OK = `const Q = "泪海";
const body = await call(\`/v1/songs?query=泪海&pageSize=50&sortField=name&order=desc\`);
expect(titles[0]).toBe(Q);
`;

const BASE = {
  [FILES.library]: LIB_OK,
  [FILES.shared]: SHARED_OK,
  [FILES.playlists]: PLAYLISTS_OK,
  [FILES.test]: TEST_OK,
};

function writeFixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "mf-search-ranking-guard-"));
  const files = { ...BASE, ...overrides };
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) continue;
    const abs = join(root, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
  }
  return root;
}

function runGuard(root) {
  const r = spawnSync(process.execPath, [GUARD], {
    env: { ...process.env, MF_GUARD_ROOT: root },
    encoding: "utf8",
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

let failures = 0;
function expectCase(name, overrides, wantCode, marker) {
  const root = writeFixture(overrides);
  try {
    const { code, out } = runGuard(root);
    const ok = code === wantCode && (!marker || out.includes(marker));
    console.log(`${ok ? "PASS" : "FAIL"} ${name}(rc=${code}${marker ? `,expect=${marker}` : ""})`);
    if (!ok) {
      failures += 1;
      console.error(out.trim());
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

expectCase("干净骨架", {}, 0, "search-ranking: PASS");

expectCase(
  "歌名完全命中不再置顶",
  {
    [FILES.library]: LIB_OK.replace(
      /WHEN lower\(trim\(\$\{songs\.title\}\)\) = lower\(\$\{query\}\) THEN 0/,
      "WHEN 1 THEN 0",
    ),
  },
  1,
  "[SEARCH-SONG]",
);

expectCase(
  "歌曲排序退回单一列(旧行为)",
  {
    [FILES.library]: LIB_OK.replace(/orderBy\(\.\.\.pageOrder\)/g, "orderBy(orderBy)"),
  },
  1,
  "[SEARCH-SONG]",
);

expectCase(
  "专辑完全命中不再置顶",
  {
    [FILES.library]: LIB_OK.replace(
      /WHEN lower\(trim\(\$\{albums\.name\}\)\) = lower\(\$\{query\}\) THEN 0/,
      "WHEN 1 THEN 0",
    ),
  },
  1,
  "[SEARCH-ALBUM]",
);

expectCase(
  "歌手相关度打分被删",
  { [FILES.shared]: "const sorted = fetched.sort((a, b) => a.name.localeCompare(b.name));\n" },
  1,
  "[SEARCH-ARTIST]",
);

expectCase(
  "歌单相关度缺失",
  { [FILES.playlists]: "orderByExpr = [dailyOrder, desc(recency)];\n" },
  1,
  "[SEARCH-PLAYLIST]",
);

expectCase(
  "行为回归用例被删",
  { [FILES.test]: null },
  1,
  "[SEARCH-TEST]",
);

if (failures === 0) {
  console.log("search-ranking negtest: PASS(歌曲/旧排序/专辑/歌手/歌单/用例 6 类夹具全部符合预期)");
  process.exit(0);
}
console.error(`search-ranking negtest: FAIL(${failures} 个用例不符合预期)`);
process.exit(1);
