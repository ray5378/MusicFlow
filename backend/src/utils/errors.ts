import { translate } from "../i18n.js";
import { createLogger } from "./logger.js";

// 统一错误响应的日志标签:脱敏模式下,异常原文只在这条日志里出现。
const log = createLogger("API");

// ==================== 统一业务错误码 ====================
//
// 背景:业务 API 之前只有 `success:false + 中文 message`,前端只能匹配中文字符串,
// 脆弱且无分类。这里定义全库共享的 BusinessErrorCode 枚举,错误响应统一携带
// `code` 字段(保留 `message` 与 `success` 语义,向后兼容,前端可渐进消费 code)。
//
// 契约:
//   - 所有新代码/新端点必须用 apiError(code, message) 返回错误,禁止裸造
//     { success:false, error } 而不带 code。
//   - code 用**稳定字符串**而非数字(可读、可扩展、无版本冲突)。
//   - 鉴权失败(401/403)仍走 OpenSubsonic subsonic-response 格式(code 40/50),
//     不归本枚举管。
//
// i18n:apiError 的第二个参数既可是已入 i18n catalog 的 key(如 "errors.forbidden.operation",
// 按请求语言渲染),也可继续传中文原文(未迁移时原样透传,zh 正确)。见 src/i18n.ts。
export enum BusinessErrorCode {
  /** 入参缺失 / 类型错误 / 越界(空值、非法枚举、数值范围) */
  INVALID_PARAM = "INVALID_PARAM",
  /** 资源不存在(id 查不到行) */
  NOT_FOUND = "NOT_FOUND",
  /** 状态冲突:正在运行 / 已存在 / 非法状态迁移(如重复扫描、重复导入) */
  CONFLICT = "CONFLICT",
  /** 资源被占用 / 超出并发上限(如批量锁被占、任务已在跑) */
  BUSY = "BUSY",
  /** 权限不足(非 admin 访问 admin 端点、跨用户访问) */
  FORBIDDEN = "FORBIDDEN",
  /** 未认证:未登录 / 凭据缺失或失效(区别于 FORBIDDEN = 已认证但无权限) */
  UNAUTHORIZED = "UNAUTHORIZED",
  /** 服务不可用:功能被关闭 / 依赖未启用 / 暂不可用(区别于 CONFLICT = 状态冲突) */
  UNAVAILABLE = "UNAVAILABLE",
  /** 外部依赖失败(插件调用 / 上游服务 / 网络) */
  UPSTREAM_ERROR = "UPSTREAM_ERROR",
  /** 未预期异常(兜底,通常伴随 Error 日志) */
  INTERNAL = "INTERNAL",
  /** HAOS:仪表板并发保存冲突(baseVersion 落后于当前版本) */
  HAOS_DASHBOARD_CONFLICT = "HAOS_DASHBOARD_CONFLICT",
  /** HAOS:实体域/动作不支持或参数非法 */
  HAOS_ACTION_UNSUPPORTED = "HAOS_ACTION_UNSUPPORTED",
  /** HAOS:HA 未连接/未配置 */
  HAOS_HA_UNAVAILABLE = "HAOS_HA_UNAVAILABLE",
  /** HAOS:HA 返回错误 */
  HAOS_HA_ERROR = "HAOS_HA_ERROR",
  /** HAOS:摄像头不支持实时流或取流失败 */
  HAOS_CAMERA_NO_STREAM = "HAOS_CAMERA_NO_STREAM",
  /** HAOS:管理员在插件配置里关闭了 HAOS 开关(入口/接口/WS 全部拒绝) */
  HAOS_DISABLED = "HAOS_DISABLED",
}

/** 业务 API 错误响应体(与既有 { success:false, error } 兼容,新增 code 字段)。 */
export interface ApiErrorBody {
  success: false;
  code: BusinessErrorCode;
  error: string;
}

/** 构造统一业务错误响应体。message 既可是中文原文,也可是 i18n catalog key(按请求语言渲染)。 */
export function apiError(code: BusinessErrorCode, message: string, params?: Record<string, string | number>): ApiErrorBody {
  return { success: false, code, error: translate(message, params) };
}

/** 构造统一成功响应体(可选附加 data)。 */
/** 业务错误码 -> HTTP 状态码。apiError() 只造响应体,c.json() 的第二参数由本函数统一给出,
 *  避免各调用点各写各的(历史上 25 处漏传,导致错误响应返回 200)。 */
/** 业务错误码能映射到的 HTTP 状态码集合(窄字面量联合:Hono 的 c.json() 第二参数
 *  只接受 ContentfulStatusCode,plain number 不可赋值)。 */
export type ApiErrorStatus = 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502 | 503;

export const ERROR_STATUS: Record<BusinessErrorCode, ApiErrorStatus> = {
  [BusinessErrorCode.INVALID_PARAM]: 400,
  [BusinessErrorCode.NOT_FOUND]: 404,
  [BusinessErrorCode.CONFLICT]: 409,
  [BusinessErrorCode.BUSY]: 409,
  [BusinessErrorCode.FORBIDDEN]: 403,
  [BusinessErrorCode.UNAUTHORIZED]: 401,
  [BusinessErrorCode.UPSTREAM_ERROR]: 502,
  [BusinessErrorCode.UNAVAILABLE]: 503,
  [BusinessErrorCode.INTERNAL]: 500,
  [BusinessErrorCode.HAOS_DASHBOARD_CONFLICT]: 409,
  [BusinessErrorCode.HAOS_ACTION_UNSUPPORTED]: 400,
  [BusinessErrorCode.HAOS_HA_UNAVAILABLE]: 503,
  [BusinessErrorCode.HAOS_HA_ERROR]: 502,
  [BusinessErrorCode.HAOS_CAMERA_NO_STREAM]: 422,
  [BusinessErrorCode.HAOS_DISABLED]: 403,
};

/** 取业务错误码对应的 HTTP 状态码(未知码回落 500 —— 不能静默降级成 200)。 */
export function apiErrorStatus(code: BusinessErrorCode): ApiErrorStatus {
  return ERROR_STATUS[code] ?? 500;
}

/**
 * 兜底错误:把未预期异常收编成统一契约(INTERNAL / 500)。
 * 之前大量 `catch (e) { return c.json({ error: e.message }, 500) }` 既没有
 * `success:false` 也没有 `code` —— 客户端无法分类,契约形同不存在。
 * message 原样透传(常为上游/驱动异常的原始文案),前端可继续直接展示。
 */
/**
 * 未预期异常的 message 原文是否可以直接返回给客户端。
 *
 * Dockerfile 已设 `ENV NODE_ENV=production`,故**生产部署默认脱敏**:原文只进日志,
 * 响应回落通用文案 —— 否则任意登录用户(含非 admin)在报错弹窗里就能看到
 * SQL / 文件路径 / 插件 id 等内部细节。开发与测试默认保留原文(排障更方便)。
 * 需要显式指定时用环境变量 `MF_EXPOSE_ERROR_DETAIL=1` / `=0` 覆盖。
 *
 * 为什么不放进 utils/env.ts:该模块负责 JWT 密钥懒读取(env 或数据库 settings),而 errors.ts 被几乎所有模块引用 ——
 * 放过去会把读取/初始化副作用扩散到纯逻辑单测里。此处只读一个环境变量,保持 errors.ts 无副作用。
 */
function errorDetailExposed(): boolean {
  const raw = (process.env.MF_EXPOSE_ERROR_DETAIL || "").trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return process.env.NODE_ENV !== "production";
}

/** 未预期异常 → 统一 INTERNAL 错误体(原文按环境分级)。 */
export function apiInternalError(e: unknown): ApiErrorBody {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  const exposed = errorDetailExposed();
  // 原文无论如何都要进服务端日志:脱敏之后,它是唯一的排障线索。
  if (raw) log.error(`内部异常(响应${exposed ? "含原文" : "已脱敏"}): ${raw}`);
  if (!exposed || !raw) return apiError(BusinessErrorCode.INTERNAL, "errors.internal");
  return apiError(BusinessErrorCode.INTERNAL, raw);
}

export function apiOk(data?: Record<string, unknown>): { success: true } & Record<string, unknown> {
  return { success: true, ...(data || {}) };
}
