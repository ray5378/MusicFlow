// ==================== MA sidecar 配置类型 ====================

/** 渲染后端总开关：native = 现有 Node 协议栈；ma = Music Assistant sidecar。 */
export type TransportBackendMode = "native" | "ma";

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
