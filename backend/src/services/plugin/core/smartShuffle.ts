// ==================== Core plugin: 智能随机播放(core-smart-shuffle) ====================
//
// 独立内置插件(可单独启停):窗口解析 / play_history 分层 head-tail / 自适应 tail 分块 /
// 同歌手 8 首间隔 / 起播选择 / 按 entryKey 增量映射。
//
// 数据边界:只读 play_history / songs / 歌单条目;不写数据库、不写播放历史、不建/改队列、
// 不改歌单内容、不碰换源/预取/流链接写回。
// 算法实现与配置读取位于 services/smartShuffle/(纯只读服务),本文件提供插件 manifest
// 与能力门面方法;核心消费方一律经 pluginAccess 的 smartShuffleApi() 调用。

import type { PluginManifest } from "../../../plugins/types.js";
import {
  SMART_SHUFFLE_PLUGIN_ID,
  SMART_SHUFFLE_CAPABILITY,
  SMART_SHUFFLE_DEFAULT_DAYS,
} from "../../smartShuffle/constants.js";
import { buildOrder, applyIncremental } from "../../smartShuffle/algorithm.js";
import {
  getEffectiveWindowDays,
  getRetentionDays,
} from "../../smartShuffle/config.js";

export const smartShuffleManifest: PluginManifest = {
  id: SMART_SHUFFLE_PLUGIN_ID,
  name: "智能随机播放",
  version: "1.0.0",
  type: "core",
  description:
    "播放历史驱动的分层约束洗牌:窗口内听过的歌沉底(最久未听在前、块内随机),未听过的歌随机优先,同歌手间隔 8 首;支持当前曲/指定曲锚点与按条目 key 的增量维护。所有歌单统一使用全局默认窗口,播放历史保留期 = 该窗口天数;所有音乐歌单的随机播放、今日漫游/类合/固定推荐生成排序统一经本插件。",
  capabilities: [SMART_SHUFFLE_CAPABILITY],
  defaultEnabled: true,
  configSchema: [
    {
      key: "defaultDays",
      label: "默认不重听天数",
      type: "number",
      default: SMART_SHUFFLE_DEFAULT_DAYS,
      help: "全局窗口天数(最小 1,默认 7):所有歌单统一使用该窗口,窗口内听过的歌排到未听过的歌之后。当前值同时是播放历史保留天数;调小会立即清理更早的播放历史,保存时需二次确认。",
    },
  ],
  i18n: {
    en: {
      name: "Smart Shuffle",
      description:
        "Play-history driven layered constrained shuffle: recently played songs sink to the tail (oldest first, randomized inside adaptive blocks), unheard songs come first, same artist keeps an 8-track gap; supports current/specified anchor and incremental updates by entryKey. All music playlists and daily roam/keyword roam/fixed recommendations use this plugin.",
      fields: {
        defaultDays: {
          label: "Default no-repeat window (days)",
          help: "Global window in days (minimum 1, default 7) applied to all playlists. Songs played within the window are placed after unheard songs. This value is also the play history retention window; lowering it immediately deletes older play history and requires confirmation on save.",
        },
      },
    },
  },
  documentation: `### 功能介绍
播放历史驱动的**分层约束洗牌**(参考 Music Assistant \`smart_shuffle\` 思路):

- **分层**:按当前用户 \`play_history\` 计算每个同曲多源组(\`songs.group_id\`,无组兜底 \`song.id\`)最近播放时间;窗口内(默认 7 天)听过的歌归入 \`tail\`,未听过/已超窗口的归入 \`head\`;
- **同组多源**:候选池内同组的不同源只保留一个代表源(local > smb > webdav > web),同一首歌不会因多源重复入队;
- **head**:随机打乱,打乱后的第一首即整列随机的起播曲;
- **tail**:按最久未播升序,自适应分块(块大小 = clamp(ceil(tailLen/10), 1, 8)),块间最久未播在前、块内随机;
- **同歌手间隔 8 首**:严格分层优先(head 永远在 tail 前),层内/块内降级不跨层;
- **锚点**:当前曲/指定曲按条目 \`entryKey\` 固定为 \`order[0]\` 并豁免分层,歌手算作已出现 1 次;
- **增量维护**:删歌/加歌/拖拽/跳播按 \`entryKey\` 增量映射,不整体重排。

### 适用范围
全部 \`kind='music'\` 歌单的随机播放,以及今日漫游、类合歌单、每日推荐/本地推荐/随机歌曲/外置日推歌单的生成排序。学习歌单与专辑/艺人/流派/收藏/搜索不套用。

### 配置
- \`defaultDays\`:全局默认不重听天数(最小 1,默认 7),所有歌单统一生效,不支持逐歌单覆盖;
- 播放历史保留天数 = \`defaultDays\`,只决定历史存多久;调小会立即清理更早的播放历史。

停用本插件只停止智能排序(消费方回退普通随机),不清空播放历史,保留期仍按已保存配置推导。`,
};

export const smartShufflePlugin = {
  id: SMART_SHUFFLE_PLUGIN_ID,
  buildOrder,
  applyIncremental,
  getEffectiveWindowDays,
  getRetentionDays,
};
