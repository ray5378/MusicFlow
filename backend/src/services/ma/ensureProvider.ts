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
// 幂等：已有可用实例（含用户手动建的 `opensubsonic--musicflow`）⇒ 完全不动。
// 降级：凭据缺失 / MA 拒绝 / 任何异常 ⇒ 只记日志，不抛；播放退回 builtin + membuf 直发。
import { createLogger } from "../../utils/logger.js";
import { db, decryptPassword } from "../../db/index.js";
import { users } from "../../db/schema.js";
import type { MaApiClient } from "./client.js";
import { resolveMaProviderInstance, invalidateMaProviderCache } from "./subsonicProvider.js";

const log = createLogger("MA-ProviderSetup");

const DOMAIN = "opensubsonic";
const TARGET_NAME = "MusicFlow";
const MF_SUBSONIC_PORT = 46400;

export interface EnsureProviderResult {
  /** "exists" 已有可用实例（未改动）/ "created" 新建成功 / "skipped" 凭据或条件不足 / "failed" 建源失败 */
  action: "exists" | "created" | "skipped" | "failed";
  instanceId?: string;
  reason?: string;
}

interface SetupStep {
  flow_id?: string;
  type?: string;
  errors?: Record<string, unknown> | null;
  result?: { instance_id?: string } | null;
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

/** 确保 MA 中有指向 MF 的 opensubsonic provider；幂等、全失败降级。
 *  在 MA 连接就绪（含断线重连 / 容器重建）后调用。 */
export async function ensureMaProvider(client: MaApiClient | null): Promise<EnsureProviderResult> {
  if (!client) return { action: "skipped", reason: "MA 客户端未就绪" };

  // 1) 幂等：已有可用实例（自动识别 或 配置显式指定）⇒ 不动。
  try {
    const existing = await resolveMaProviderInstance(client);
    if (existing) return { action: "exists", instanceId: existing };
  } catch (err) {
    log.debug("查询现有 provider 失败，继续尝试建源", { err: (err as Error)?.message });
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

    // 4) 提交单步表单（baseURL 不带端口；port 单列）。
    const submitted = await client.command<SetupStep>("config/flows/submit", {
      flow_id: flowId,
      values: {
        baseURL: "http://127.0.0.1",
        port: MF_SUBSONIC_PORT,
        path: "",
        username: cred.username,
        password: cred.password,
        enable_legacy_auth: true,
      },
    });
    const iid = String(submitted?.result?.instance_id || "");
    if (submitted?.type === "form" || !iid) {
      // 表单还在（校验失败）⇒ 中止 flow，别留悬挂会话。
      await client.command("config/flows/abort", { flow_id: flowId }).catch(() => {});
      log.warn("MA 拒绝了建源表单", { errors: submitted?.errors });
      return { action: "failed", reason: "submit_rejected" };
    }

    // 5) 改名让 MF 认出 + 打开 raw 直出。
    await client.command("config/providers/save", {
      provider_domain: DOMAIN,
      instance_id: iid,
      values: { name: TARGET_NAME, request_raw_file: true },
    });
    invalidateMaProviderCache();
    log.info("已自动创建指向 MF 的 OpenSubsonic provider", {
      instance_id: iid,
      name: TARGET_NAME,
      request_raw_file: true,
    });
    return { action: "created", instanceId: iid };
  } catch (err) {
    if (flowId) await client.command("config/flows/abort", { flow_id: flowId }).catch(() => {});
    // 降级：建源失败不该影响播放（退回 builtin + membuf）。
    log.warn("自动建源失败，播放将退回直发路径", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { action: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}
