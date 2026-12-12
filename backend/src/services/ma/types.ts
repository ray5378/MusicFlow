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

/** MA opensubsonic provider 的 Sync/import options（7 个 library_sync_* 开关）。
 *
 *  MA 2.10.16 默认全部 true；MF 建源时按插件页勾选值显式写入，
 *  未勾选 = false（不同步该类型内容到 MA 库）。见 `services/ma/ensureProvider.ts`。 */
export interface MaLibrarySyncConfig {
  readonly artists: boolean;
  readonly albums: boolean;
  readonly tracks: boolean;
  readonly playlists: boolean;
  readonly podcasts: boolean;
  readonly radios: boolean;
  /** 双向同步：MA 库内增删是否回写源（2-way sync）。 */
  readonly back: boolean;
}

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
  /** 指定用哪个 MA 侧 `opensubsonic` 实例承载 MF 的歌曲（A 方案）。
   *
   *  空串 = 自动匹配（实例 id 以 `opensubsonic--musicflow` 开头、或实例名就是
   *  `MusicFlow`，且 available）。手工给实例起过别的名字时填这一项即可；
   *  填了但 MA 里不存在 ⇒ 退回旧路径（builtin + membuf URL），不报错。
   *  见 `services/ma/subsonicProvider.ts`。 */
  readonly opensubsonicProvider: string;
  /** MF 音乐源地址（MA 侧 opensubsonic provider 的 baseURL）。
   *
   *  来自 MF 的 MA 插件页输入框，原样保存/回显。空串 = `http://127.0.0.1`
   *  + 端口 46400（MA 与 MF 同机 host 网络）。可填域名/IP，可带端口；
   *  带端口时端口从 URL 拆出，避免 MA 把 `:port` 拼两次。
   *  见 `services/ma/ensureProvider.ts`。 */
  readonly mfSourceUrl: string;
  /** 建源/更新时写入 MA 的 Sync/import options；默认全 false。 */
  readonly librarySync: MaLibrarySyncConfig;
}
