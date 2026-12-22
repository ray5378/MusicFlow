// ==================== 自动确保 MA 侧存在「指向 MusicFlow 自己」的 OpenSubsonic provider ====================
//
// A 方案（2026-12-12）要求 MA 里有一个 `opensubsonic` 实例指向 MF、且
// `request_raw_file=true`，playMedia 才能推标准协议 URI（`opensubsonic--musicflow://track/<id>`）。
// 此前这是手动 precondition；本模块把它自动化：插件页保存 MA 地址/Token 连接成功后，
// 用 MF 本机 admin 账号（pass_enc 解密）通过 MA 官方 setup flow 建源并改名、开 raw。
//
// 契约（改动前必读，均为 240 真机 2026-12-12 实测）：
//   1. MA 2.10.16 建新实例**只能走 setup flow**；`config/providers/save` 的 instance_id 必填、
//      只改已存在实例（源码注释：Adding a new instance goes exclusively through the setup flow）。
//   2. setup flow 两步：`config/providers/setup {provider_domain:"opensubsonic"}` 拿 flow_id
//      → `config/flows/submit {flow_id, values:{baseURL,port,path,username,password,enable_legacy_auth}}`。
//      opensubsonic 是单步表单，submit 成功返回 `result.instance_id`（随机 `opensubsonic--XXXXXXXX`）。
//   3. `baseURL` **不带端口**，端口走 `port`（MF=46400）；带端口会被 MA 拼成 `:46400:46400` 而失败。
//   4. 认证：MF 的 Subsonic 兼容端点不认 MA 的 `apiKey=` query（401），必须用
//      username + password + `enable_legacy_auth=true`（现有手动源即此组合，实测可用，
//      且 submit 当场能查到曲库 ⇒ 建源即连通）。
//   5. 建出的实例 id 是随机的，**必须 save `name:"MusicFlow"`** 才能被
//      `subsonicProvider.isMusicFlowInstance` 认出（它只认 id 前缀 / name==musicflow）。
//   6. `request_raw_file` 是 provider option，建完用 `config/providers/save` 写成 true。
//
// 地址来源（2026-12-12 追加）：MF 插件页「MF 音乐源地址（给 MA 用）」输入框 →
//   `MaConfig.mfSourceUrl` → 本模块 resolveSourceEndpoint()。
//   空 = http://127.0.0.1 + port 46400。用户填域名/IP（可带端口/路径）时按填写值拆成
//   baseURL（不带端口）+ port（显式或 46400）+ path，避免 MA 二次拼端口。
//
// 幂等：已有可用实例（含用户手动建的 `opensubsonic--musicflow`）⇒ 完全不动。
// 降级：凭据缺失 / MA 拒绝 / 任何异常 ⇒ 只记日志，不抛；播放退回 builtin + membuf 直发。
import { createLogger } from "../../utils/logger.js";
import { db, decryptPassword } from "../../db/index.js";
import { users } from "../../db/schema.js";
import type { MaApiClient } from "./client.js";
import { loadMaConfig } from "./config.js";
import { listConfiguredMusicFlowProviderIds, invalidateMaProviderCache } from "./subsonicProvider.js";

const log = createLogger("MA-ProviderSetup");

const DOMAIN = "opensubsonic";
const TARGET_NAME = "MusicFlow";
const MF_SUBSONIC_PORT = 46400;
const DEFAULT_SOURCE_BASE = "http://127.0.0.1";

/** 插件页改了「MF 音乐源地址」后由保存路由置位：下一次建源检查会删旧源并按新地址重建。 */
let rebuildRequested = false;
export function requestMaProviderRebuild(): void {
  rebuildRequested = true;
}
export function cancelMaProviderRebuild(): void {
  rebuildRequested = false;
}

export interface EnsureProviderResult {
  /** "exists" 已有可用实例（未改动）/ "created" 新建成功 / "skipped" 凭据或条件不足 / "failed" 建源失败 / "recreated" 地址变更后重建 */
  action: "exists" | "created" | "recreated" | "skipped" | "failed";
  instanceId?: string;
  reason?: string;
}

interface SetupStep {
  flow_id?: string;
  type?: string;
  errors?: Record<string, unknown> | null;
  result?: { instance_id?: string } | null;
}

interface SourceEndpoint {
  baseURL: string;
  port: number;
  path: string;
}

/** 解析插件页填写的地址：空 → 127.0.0.1:46400；非 URL 文本按 host[:port] 处理；
 *  带 scheme/端口/路径时拆开（baseURL 绝不带端口，规避 MA 二次拼接）。 */
export function resolveSourceEndpoint(): SourceEndpoint {
  const fallback: SourceEndpoint = {
    baseURL: DEFAULT_SOURCE_BASE,
    port: MF_SUBSONIC_PORT,
    path: "",
  };
  const raw = String(loadMaConfig().mfSourceUrl || "").trim();
  if (!raw) return fallback;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    const url = new URL(withScheme);
    if (!url.hostname) return fallback;
    const baseURL = `${url.protocol}//${url.hostname}`;
    const port = url.port ? Number(url.port) : MF_SUBSONIC_PORT;
    const path = url.pathname && url.pathname !== "/" ? url.pathname.replace(/\/+$/, "") : "";
    if (!Number.isFinite(port) || port <= 0) return fallback;
    return { baseURL, port, path };
  } catch {
    log.warn("插件配置的 MF 音乐源地址无法解析，回退默认地址", { raw });
    return fallback;
  }
}

/** 从 MF 本机 users 表取一个 admin 账号的明文密码（pass_enc 解密）。
 *  取不到（无 admin / 未登录过导致 pass_enc 空 / 密钥轮换解不开）⇒ 返回 null，跳过建源。 */
function readAdminCredentials(): { username: string; password: string } | null {
  try {
    const rows = db
      .select({ username: users.username, passEnc: users.passEnc })
      .from(users)
      .all() as Array<{ username: string; passEnc: string | null }>;
    // 优先 is_admin 的账号；schema 无布尔字段直读，按 username 不匹配临时账号兜底不可靠，
    // 这里全表找 pass_enc 可解的第一个（正常部署只有 admin 登录过，会写 pass_enc）。
    const admin = rows.find((r) => r.passEnc) ?? rows[0];
    if (!admin?.username || !admin.passEnc) return null;
    const password = decryptPassword(admin.passEnc);
    if (!password) return null;
    return { username: admin.username, password };
  } catch {
    return null;
  }
}

/** 插件页 7 个同步开关 → MA provider 的 library_sync_* 值（默认全 false）。 */
function desiredLibrarySyncValues(): Record<string, boolean> {
  const l = loadMaConfig().librarySync;
  return {
    library_sync_artists: l.artists,
    library_sync_albums: l.albums,
    library_sync_tracks: l.tracks,
    library_sync_playlists: l.playlists,
    library_sync_podcasts: l.podcasts,
    library_sync_radios: l.radios,
    library_sync_back: l.back,
  };
}

/** MA 返回的布尔值兼容真布尔与 { value } 包装。 */
function asBool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (v && typeof v === "object" && "value" in (v as Record<string, unknown>)) {
    return Boolean((v as Record<string, unknown>).value);
  }
  return Boolean(v);
}

/** 源已存在时按插件勾选值增量更新 Sync/import options；
 *  与现值一致则不写，避免每次启动都触发 provider 重载。 */
async function applyLibrarySyncOptions(
  client: MaApiClient,
  instanceId: string,
): Promise<boolean> {
  const values = desiredLibrarySyncValues();
  let changed = false;
  for (const [key, want] of Object.entries(values)) {
    try {
      const cur = await client.command<unknown>("config/providers/get_value", {
        instance_id: instanceId,
        key,
      });
      if (asBool(cur) !== want) {
        changed = true;
        break;
      }
    } catch {
      // 读不到现值就按「需要更新」处理，直接写一次。
      changed = true;
      break;
    }
  }
  if (!changed) return false;
  await client.command("config/providers/save", {
    provider_domain: DOMAIN,
    instance_id: instanceId,
    values,
  });
  log.info("已按插件勾选更新 MA 同步选项", { instance_id: instanceId, ...values });
  return true;
}

/** MA 启动/重启加载期重试：`config/providers` 暂时读不到或为空时等一等再判，
 *  绝不在 MA 还没加载出配置时急着新建（否则每次 MA 重启都多一个重复源）。 */
const ENSURE_RETRY_DELAY_MS = 1500;
const ENSURE_RETRY_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let inflightEnsure: Promise<EnsureProviderResult> | null = null;

/** 确保 MA 中有指向 MF 的 opensubsonic provider；幂等、全失败降级。
 *  在 MA 连接就绪（首连 / 每次重启 / 断线重连）后调用。
 *  并发去重（single-flight）：首连回调与生命周期钩子可能同时触发，同一时刻只跑一次。 */
export function ensureMaProvider(client: MaApiClient | null): Promise<EnsureProviderResult> {
  if (inflightEnsure) return inflightEnsure;
  inflightEnsure = ensureMaProviderInner(client).finally(() => {
    inflightEnsure = null;
  });
  return inflightEnsure;
}

async function ensureMaProviderInner(client: MaApiClient | null): Promise<EnsureProviderResult> {
  if (!client) return { action: "skipped", reason: "MA 客户端未就绪" };

  const endpoint = resolveSourceEndpoint();
  const shouldRebuild = rebuildRequested;
  rebuildRequested = false;

  // 1) 幂等：按「配置存在」找现有 MF 源（**不看 available/enabled 运行态**）。
  //    MA 刚启动/重启加载 provider 期间，providers 里实例会短暂 available=false；
  //    旧逻辑按「可用」判定，会把已有源当成没有 → 每次 MA 重启都新建一个重复源
  //    （2026-12-22 240 实测累计 5 个 opensubsonic MusicFlow）。
  //    config/providers 暂时读不到（MA 还在起）就短重试几次，绝不在加载期建源。
  let found = await listConfiguredMusicFlowProviderIds(client);
  for (let attempt = 0; attempt < ENSURE_RETRY_ATTEMPTS && (!found.ok || found.total === 0); attempt++) {
    await sleep(ENSURE_RETRY_DELAY_MS);
    found = await listConfiguredMusicFlowProviderIds(client);
  }
  const existingIds = found.ids;
  const existing = existingIds[0] || "";
  if (existing) {
    if (!shouldRebuild) {
      if (existingIds.length > 1) {
        log.warn("MA 中有多个指向 MusicFlow 的 opensubsonic 实例，取第一个（不自动删除）", {
          picked: existing,
          candidates: existingIds,
        });
      }
      // 源已在：不重建，但要把插件页的 7 个同步开关按勾选值对齐（增量为空则不写）。
      try {
        await applyLibrarySyncOptions(client, existing);
      } catch (err) {
        log.warn("更新 MA 同步选项失败（不影响播放）", {
          instance_id: existing,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      log.info("MA 音乐源已存在，跳过建源（每次启动都会检查）", {
        instance_id: existing,
        baseURL: endpoint.baseURL,
        port: endpoint.port,
      });
      return { action: "exists", instanceId: existing };
    }
    // 地址变更：把所有匹配的旧源都删掉（含历史重复），再按新地址建一个。
    for (const id of existingIds) {
      try {
        await client.command("config/providers/remove", { instance_id: id });
        log.info("MF 音乐源地址已变更：删除旧源后重建", {
          old_instance_id: id,
          ...endpoint,
        });
      } catch (err) {
        // 240 实测：MA 删除 provider 会阻塞到命令超时，但服务端其实已经删掉了。
        // 不能再查一次就判失败返回，否则源已被删、却又没建新源 ⇒ 播放链路缺源。
        invalidateMaProviderCache();
        let stillThere: string[] = [];
        try {
          stillThere = (await listConfiguredMusicFlowProviderIds(client)).ids;
        } catch {
          /* 查询失败按「仍在」处理，宁可保留旧源也不重复建 */
        }
        if (stillThere.includes(id)) {
          log.warn("旧音乐源删除失败，保留原源", {
            instance_id: id,
            err: err instanceof Error ? err.message : String(err),
          });
          return { action: "failed", reason: "remove_failed" };
        }
        log.warn("旧音乐源删除命令超时但已生效，继续按新地址建源", {
          old_instance_id: id,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 2) 凭据：MF 本机 admin 明文密码。
  const cred = readAdminCredentials();
  if (!cred) {
    log.warn("自动建源跳过：读不到 MF admin 明文密码（请先在 MF 登录一次以刷新 pass_enc）");
    return { action: "skipped", reason: "no_admin_credentials" };
  }

  let flowId = "";
  try {
    // 3) 启动 setup flow。
    const setup = await client.command<SetupStep>("config/providers/setup", {
      provider_domain: DOMAIN,
    });
    flowId = String(setup?.flow_id || "");
    if (!flowId) return { action: "failed", reason: "setup_no_flow_id" };

    // 4) 提交单步表单（baseURL 不带端口；port 单列，来自插件配置或默认 46400）。
    const submitted = await client.command<SetupStep>("config/flows/submit", {
      flow_id: flowId,
      values: {
        baseURL: endpoint.baseURL,
        port: endpoint.port,
        path: endpoint.path,
        username: cred.username,
        password: cred.password,
        enable_legacy_auth: true,
      },
    });
    const iid = String(submitted?.result?.instance_id || "");
    if (submitted?.type === "form" || !iid) {
      // 表单还在（校验失败）⇒ 中止 flow，别留悬挂会话。
      await client.command("config/flows/abort", { flow_id: flowId }).catch(() => {});
      log.warn("MA 拒绝了建源表单", { errors: submitted?.errors, endpoint });
      return { action: "failed", reason: "submit_rejected" };
    }

    // 5) 改名让 MF 认出 + 打开 raw 直出；并显式关掉 MA 的 Sync/import options。
    //    MA 2.10.16 的 7 个 library_sync_* 开关默认全 true，不显式写 false
    //    就会在 UI 里全部勾选，把 MF 曲库同步进 MA（用户要求全部不勾选）。
    await client.command("config/providers/save", {
      provider_domain: DOMAIN,
      instance_id: iid,
      values: {
        name: TARGET_NAME,
        request_raw_file: true,
        ...desiredLibrarySyncValues(),
      },
    });
    invalidateMaProviderCache();
    log.info("已自动创建指向 MF 的 OpenSubsonic provider", {
      instance_id: iid,
      name: TARGET_NAME,
      request_raw_file: true,
      ...endpoint,
    });
    return { action: shouldRebuild ? "recreated" : "created", instanceId: iid };
  } catch (err) {
    if (flowId) await client.command("config/flows/abort", { flow_id: flowId }).catch(() => {});
    // 降级：建源失败不该影响播放（退回 builtin + membuf）。
    log.warn("自动建源失败，播放将退回直发路径", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { action: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}
