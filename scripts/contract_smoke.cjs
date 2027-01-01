// 播放端契约冒烟(CI 门禁用,与 MusicFlow-client 的 Dart 契约测试配对)。
// 锁定「临时端 ID 只在服务端 + 同账号多实例互相可见且各自恰一条 self
// + 队列按实例隔离 + 心跳复活 + 老端兼容」。
//
// 2026-09-15 按 v3.0.x 播放端统一化更新:[1]/[3]/[6] 原断言是 v2.3.x 的旧模型
// (两端 peerId 完全一致、各端只回自己那一条、老客户端看不到新格式的端),
// 与新架构冲突 —— 本机实例现已按**账号**可见、每实例一行,同账号多端互相可见是
// 「流转播放里推流给另一台客户端」的前提。旧断言一直没暴露,是因为 contract-gate
// 的触发条件钉死在 v2.3.*、进入 v3.0.x 线后从未触发(本次已一并解除)。
// 用法:先起一个隔离实例(DATA_DIR 指向临时目录),再跑本脚本:
//   DATA_DIR=$(mktemp -d) PORT=46999 node dist/index.js &
//   MF_BASE=http://127.0.0.1:46999 node scripts/contract_smoke.cjs
const BASE = process.env.MF_BASE || "http://127.0.0.1:46999";

let failures = 0;
const assert = (cond, msg) => {
  if (cond) console.log("  PASS  " + msg);
  else { failures++; console.error("  FAIL  " + msg); }
};

async function call(path, { token, clientId, method = "GET", body } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = "Bearer " + token;
  if (clientId) headers["x-mf-client-id"] = clientId;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const item = (id, title) => ({ songId: id, title, artist: "test", duration: 180, mime: "audio/mpeg" });

(async () => {
  console.log(`\n== MusicFlow 播放端隔离冒烟 @ ${BASE} ==\n`);

  // --- 登录 ---
  const login = await call("/rest/api/v1/auth/login", {
    method: "POST",
    body: { username: process.env.MF_USER || "admin", password: process.env.MF_PASS || "admin" },
  });
  let token = login.body?.token || login.body?.accessToken || login.body?.data?.token;
  if (!token) {
    console.error("登录失败,响应:", login.status, JSON.stringify(login.body).slice(0, 400));
    process.exit(2);
  }
  console.log("登录成功,token 已获取\n");

  // 2027-01-01 登录安全加固(v5.8.2)后,全新实例首建的 admin 置 mustChangePassword=true:
  // 除 /users/me、改密、login/logout 外全部 403 MUST_CHANGE_PASSWORD —— 冒烟必须先完成首登自助改密。
  if (login.body?.mustChangePassword === true || login.body?.data?.mustChangePassword === true) {
    const me = await call("/rest/api/v1/users/me", { token });
    const uid = me.body?.id;
    if (me.status !== 200 || typeof uid !== "string") {
      console.error("获取 /users/me 失败,响应:", me.status, JSON.stringify(me.body).slice(0, 400));
      process.exit(2);
    }
    const NEW_PASS = process.env.MF_SMOKE_PASS || "SmokePass#2027";
    const chg = await call(`/rest/api/v1/users/${encodeURIComponent(uid)}/password`, {
      token,
      method: "PUT",
      body: { oldPassword: process.env.MF_PASS || "admin", newPassword: NEW_PASS },
    });
    const newToken = chg.body?.token;
    if (chg.status !== 200 || !newToken) {
      console.error("首登改密失败,响应:", chg.status, JSON.stringify(chg.body).slice(0, 400));
      process.exit(2);
    }
    token = newToken; // 改密即吊销旧会话(token_version 递增),后续一律用换发的新 token
    console.log("首登改密完成(mustChangePassword 门禁),已换发新 token\n");
  }

  const A = "web-aaaaaa";
  const B = "web-bbbbbb";

  // --- 1. 两个客户端实例各自注册 ---
  console.log("[1] 注册两个客户端实例");
  const regA = await call("/rest/api/v1/peers/register", { token, clientId: A, method: "POST", body: { name: "webA" } });
  const regB = await call("/rest/api/v1/peers/register", { token, clientId: B, method: "POST", body: { name: "webB" } });
  assert(regA.status === 200 && regB.status === 200, "两端注册均 200");
  const pidA = regA.body?.peer?.peerId;
  const pidB = regB.body?.peer?.peerId;
  assert(typeof pidA === "string" && pidA.startsWith("local:"), `A 返回 peerId = ${pidA}`);
  assert(typeof pidB === "string" && pidB.startsWith("local:"), `B 返回 peerId = ${pidB}`);
  // 关键:响应里绝不能出现临时端 ID。
  const noTempId = !String(pidA).includes(A) && !String(pidB).includes(B)
    && !String(pidA).includes(B) && !String(pidB).includes(A);
  assert(noTempId, `响应 peerId 已打码,不含临时端 ID(${pidA} / ${pidB})`);
  // 播放端统一化(v3.0.x)后:**每个实例一行**,两端各有自己的实例键。
  // 旧断言是 `pidA === pidB`(同一账号所有客户端对外共用一个 `local:<userId>`,
  // 「对客户端透明」)—— 那是 v2.3.x 的模型,已被取代:现在同账号多端互相可见、
  // 可互相遥控(流转播放推流 / 接回本机都依赖这一点)。
  assert(pidA !== pidB, "两端 peerId 各自独立(播放端统一化:每实例一行)");

  // --- 2. 两端各自灌入不同队列 ---
  console.log("\n[2] 两端各自灌入不同队列(互不覆盖)");
  await call(`/rest/api/v1/peers/${encodeURIComponent(pidA)}/queue/play`, {
    token, clientId: A, method: "POST",
    body: { items: [item("songA1", "A-one"), item("songA2", "A-two")], startIndex: 1 },
  });
  await call(`/rest/api/v1/peers/${encodeURIComponent(pidB)}/queue/play`, {
    token, clientId: B, method: "POST",
    body: { items: [item("songB1", "B-one")], startIndex: 0 },
  });
  await call(`/rest/api/v1/peers/${encodeURIComponent(pidA)}/play-mode`, { token, clientId: A, method: "POST", body: { mode: "shuffle" } });

  // --- 3. 各端看到**同账号的全部**本机实例,且各自只有一条是「自己」 ---
  // v2.3.x 旧断言是「各端只回自己那一条」(length === 1)。播放端统一化后本机实例
  // 按**账号**可见:同账号的其它实例也要出现在列表里,才能被选择、被遥控
  // (「推流给另一台客户端」的前提)。自己那条由服务端按请求方实例键打 self。
  console.log("\n[3] /v1/peers 回同账号全部本机实例,各自恰有一条 self");
  const peersA = await call("/rest/api/v1/peers", { token, clientId: A });
  const peersB = await call("/rest/api/v1/peers", { token, clientId: B });
  const localsA = (peersA.body?.peers || []).filter((p) => p.kind === "local");
  const localsB = (peersB.body?.peers || []).filter((p) => p.kind === "local");
  assert(localsA.length === 2, `A 看到 ${localsA.length} 个本机播放器(应为 2:自己 + B)`);
  assert(localsB.length === 2, `B 看到 ${localsB.length} 个本机播放器(应为 2:自己 + A)`);
  const selfA = localsA.filter((p) => p.self);
  const selfB = localsB.filter((p) => p.self);
  assert(selfA.length === 1, `A 视角恰有 1 条 self(实际 ${selfA.length})`);
  assert(selfB.length === 1, `B 视角恰有 1 条 self(实际 ${selfB.length})`);

  // --- 4. 队列互不覆盖(核心诉求) ---
  console.log("\n[4] 队列按端隔离(互不覆盖)");
  const qA = await call(`/rest/api/v1/peers/${encodeURIComponent(pidA)}/queue`, { token, clientId: A });
  const qB = await call(`/rest/api/v1/peers/${encodeURIComponent(pidB)}/queue`, { token, clientId: B });
  const aTitles = (qA.body?.items || []).map((i) => i.title);
  const bTitles = (qB.body?.items || []).map((i) => i.title);
  assert(JSON.stringify(aTitles) === JSON.stringify(["A-one", "A-two"]), `A 队列 = ${JSON.stringify(aTitles)}`);
  assert(JSON.stringify(bTitles) === JSON.stringify(["B-one"]), `B 队列 = ${JSON.stringify(bTitles)}`);
  assert(qA.body?.currentIndex === 1 && qB.body?.currentIndex === 0, "两端游标各自独立");
  assert(qA.body?.playMode === "shuffle", `A 的播放模式保留 = ${qA.body?.playMode}`);

  // --- 5. 心跳就地复活(服务端重启后客户端无需手动重注册) ---
  console.log("\n[5] 心跳可达(服务端重启后的自动复活路径)");
  const hb = await call(`/rest/api/v1/peers/${encodeURIComponent(pidA)}/heartbeat`, { token, clientId: A, method: "POST" });
  assert(hb.status === 200 && hb.body?.success === true, `心跳返回 success=${hb.body?.success}`);

  // --- 6. 不带临时端 ID 的老客户端 ---
  // v2.3.x 旧断言是「老客户端看不到新格式的端(length === 0)」—— 那时新格式端只对
  // 带 clientId 的请求方可见。现在本机实例按**账号**可见,老客户端(同一账号、
  // 不带 clientId)同样能列出这些实例,只是服务端无从知道「它是哪一个」,
  // 因此**不应**给任何一条打 self。要守的是:不崩、可见、不误判 self。
  console.log("\n[6] 老客户端(不带临时端 ID)行为");
  const peersLegacy = await call("/rest/api/v1/peers", { token });
  const localsLegacy = (peersLegacy.body?.peers || []).filter((p) => p.kind === "local");
  assert(localsLegacy.length >= 2, `老客户端按账号可见本机实例(${localsLegacy.length} 个,应 >= 2)`);
  assert(
    localsLegacy.every((p) => p.self !== true),
    "老客户端不带实例身份,不得被误判为 self",
  );

  // --- 7. 播放目标元数据 meta(§20.6.1 / §20.9.6) ---
  // `/rest/api/v1/peers` 与 WS `peer_snapshot` 共用同一出口,故这里锁列表即可。
  // 五类内置目标必须与协议一一对应;未知协议必须落 `playerTarget.generic`,
  // 绝不默认成 DLNA(旧实现的隐式兜底)。
  console.log("\n[7] /v1/peers 每行带 meta(未知协议落通用)");
  const BUILTIN_META_KINDS = ["local", "group", "dlna", "airplay", "sendspin"];
  const rowsAll = peersA.body?.peers || [];
  const metaMissing = rowsAll.filter((p) => !p.meta || typeof p.meta !== "object");
  assert(metaMissing.length === 0, `每行都带 meta(缺失 ${metaMissing.length} 行)`);
  const metaIncomplete = rowsAll.filter((p) => {
    const m = p.meta || {};
    return typeof m.protocol !== "string" || typeof m.labelKey !== "string"
      || typeof m.icon !== "string" || typeof m.order !== "number"
      || typeof m.remote !== "boolean" || typeof m.canGroup !== "boolean"
      || !m.actions || typeof m.actions.scan !== "boolean"
      || typeof m.actions.pair !== "boolean" || typeof m.actions.settings !== "boolean"
      || !Array.isArray(m.capabilities);
  });
  assert(metaIncomplete.length === 0, `meta 字段完整(不完整 ${metaIncomplete.length} 行)`);
  const builtinRows = rowsAll.filter((p) => BUILTIN_META_KINDS.includes(p.kind));
  const builtinLabelBad = builtinRows.filter((p) => p.meta.labelKey !== `playerTarget.${p.kind}`);
  assert(
    builtinLabelBad.length === 0,
    `内置协议 labelKey 与协议对应(异常 ${builtinLabelBad.map((p) => p.kind).join(",") || "无"})`,
  );
  const unknownRows = rowsAll.filter((p) => !BUILTIN_META_KINDS.includes(p.kind));
  const unknownLabelBad = unknownRows.filter((p) => p.meta.labelKey !== "playerTarget.generic");
  assert(
    unknownLabelBad.length === 0,
    `未知协议 → playerTarget.generic(未知行 ${unknownRows.length} 条,异常 ${unknownLabelBad.length} 条)`,
  );
  const protocolMismatch = rowsAll.filter((p) => p.meta.protocol !== p.kind);
  assert(protocolMismatch.length === 0, `meta.protocol === kind(不一致 ${protocolMismatch.length} 行)`);

  // --- 8. 播放器页统一聚合接口(§20.6.4 / §20.2 B7) ---
  // 页面只认这四个接口:模块清单 / 行 / 动态选项 / 扫描。这里锁形状 + 404 语义。
  console.log("\n[8] /v1/player-page/* 统一聚合接口");
  const ppModules = await call("/rest/api/v1/player-page/modules", { token, clientId: A });
  assert(ppModules.status === 200 && Array.isArray(ppModules.body?.modules), "modules 200 + 数组");
  const ppMods = ppModules.body?.modules || [];
  assert(ppMods.some((m) => m.id === "local"), "客户端模块(local)在下发清单");
  assert(ppMods.some((m) => m.id === "group"), "群组模块(group)在下发清单");
  const rowsUrlBad = ppMods.filter((m) => typeof m.rowsUrl !== "string" || !m.rowsUrl.startsWith("/v1/player-page/modules/"));
  assert(rowsUrlBad.length === 0, `每个模块带 rowsUrl(异常 ${rowsUrlBad.length} 个)`);
  const ppRows = await call("/rest/api/v1/player-page/modules/local/rows", { token, clientId: A });
  assert(ppRows.status === 200 && Array.isArray(ppRows.body?.rows), "local rows 200 + 数组");
  const ppRows404 = await call("/rest/api/v1/player-page/modules/does-not-exist/rows", { token, clientId: A });
  assert(ppRows404.status === 404, "未知模块 rows → 404");
  const ppOpt404 = await call("/rest/api/v1/player-page/options/does-not-exist", { token, clientId: A });
  assert(ppOpt404.status === 404, "未知 options → 404");
  const ppGroupOpt = await call("/rest/api/v1/player-page/options/group-members", { token, clientId: A });
  assert(ppGroupOpt.status === 200 && Array.isArray(ppGroupOpt.body?.options), "group-members options 数组");

  // 手动排序偏好：PUT 一份顺序 → GET 必须原样读回（跨请求持久化）。
  const wantLayout = { modules: ["group", "local"], rows: { local: ["local:order-probe"] } };
  const ppOrderPut = await call("/rest/api/v1/player-prefs/player-page-order", {
    method: "PUT", token, clientId: A, body: { layout: wantLayout },
  });
  assert(ppOrderPut.status === 200, "页面排序 PUT 200");
  const ppOrderGet = await call("/rest/api/v1/player-prefs/player-page-order", { token, clientId: A });
  assert(ppOrderGet.status === 200, "页面排序 GET 200");
  assert(
    JSON.stringify(ppOrderGet.body?.layout) === JSON.stringify(wantLayout),
    `页面排序读回一致(${JSON.stringify(ppOrderGet.body?.layout)})`,
  );

  console.log(`\n== 结果:${failures === 0 ? "全部通过" : failures + " 项失败"} ==\n`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error("脚本异常:", e); process.exit(3); });
