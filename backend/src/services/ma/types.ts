// ==================== MA sidecar 配置类型 ====================

/** 渲染后端：ma = Music Assistant sidecar；none = 没有渲染后端。
 *
 *  v5.1.1 起 native 渲染链路（airplay / dlna / sendspin 三棵子树）已整树删除，
 *  `none` 不是「回退 native」，而是明确的「无后端」态（MA 未配置或 control=off）：
 *  播放器页保持为空，由插件页提示用户去配置。任何实现都不得把 `none` 解释成
 *  「MF 自己出流」—— 见 SPEC §1.9 负面清单第 14 条。 */
export type TransportBackendMode = "ma" | "none";

/** MA 控制模式：off 不构造；observe 只读对账；on 允许控制设备。 */
export type MaControlMode = "off" | "observe" | "on";

export interface MaConfig {
  readonly backend: TransportBackendMode;
  readonly url: string;
  readonly token: string;
  readonly control: MaControlMode;
  readonly allowlist: readonly string[];
  readonly apiMin: string;
  readonly apiMax: string;
  readonly connectTimeoutMs: number;
  readonly commandTimeoutMs: number;
  readonly reconnectMs: number;
  /** MA 的 Sendspin 服务端端口：MusicFlow 代发 `_sendspin-server._tcp` 时使用。 */
  readonly sendspinPort: number;
}
