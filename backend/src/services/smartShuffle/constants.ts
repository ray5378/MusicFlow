// ==================== 智能随机共享常量 ====================
// 插件 id / 能力名 / 默认窗口等稳定契约;核心服务、插件实现与消费方共用,
// 不放在插件文件里,避免核心反向 import services/plugin/**。

export const SMART_SHUFFLE_PLUGIN_ID = "core-smart-shuffle";
export const SMART_SHUFFLE_CAPABILITY = "smartShuffle" as const;
/** 默认不重听窗口(天)。 */
export const SMART_SHUFFLE_DEFAULT_DAYS = 7;
export const SMART_SHUFFLE_MIN_DAYS = 1;
/** 覆盖天数上限(与旧保留天数上限一致,避免无界值)。 */
export const SMART_SHUFFLE_MAX_DAYS = 3650;
