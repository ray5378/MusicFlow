import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config";

// ==================== 渲染器插件化覆盖率门禁(三协议 + 播放器契约) ====================
//
// 与主配置 backend/vitest.config.ts 的「阈值仅提示不阻断」不同:那份配置跑**全量**、
// 存量代码未全覆盖,一刀切卡阈值会把无关模块的红算到这条链路上;本配置只跑渲染器
// 插件化相关测试,并对「播放器契约核心 + 三个内置渲染器适配层」设**硬阈值**,破了即红。
//
// 为什么不 perFile:
//   dlna/control.ts、sendspin/protocolPlayer.ts 这类协议适配层集成度高,真实链路要设备/
//   子进程,perFile 会让它们长期假红,逼出「为了绿而 mock 掉真实逻辑」的反向激励。
//   整体下限 + text 报告里逐文件可见,才是可持续的组合。
//
// 阈值口径 = 实测值下调 4 个百分点(棘轮):作用不是催覆盖率上涨,而是保证**不回退**。
// 往上调阈值应当是「实测涨了之后顺手把闸跟上」,而不是先定漂亮数字再倒逼补测试。
//
// 为什么必须显式 enabled:配置里写 coverage 不会自动开启采集,thresholds 永远不会被
// 评估 —— 门禁形同虚设(vitest.coverage.config.ts / vitest.coverage.airplay.config.ts 同一坑)。
const cfg = mergeConfig(
  base,
  defineConfig({
    test: {
      coverage: {
        enabled: true,
        reporter: ["text"],
        thresholds: {
          // 2026-11-29 实测(66 文件 / 908 用例):lines 81.29 / statements 78.92 /
          // functions 76.54 / branches 68.43 ⇒ 各自下调 4pp 作为不回退的棘轮。
          lines: 77,
          statements: 74,
          functions: 72,
          branches: 64,
          perFile: false,
        },
      },
    },
  }),
);

// mergeConfig 对数组是**拼接**语义:必须覆盖 base.test.include(全量 tests/**),
// 否则本门禁会退化成「全量测试」,既慢又会被无关目录的红牵连。
cfg.test!.include = [
  "tests/plugins/renderer*.test.ts",
  "tests/player/**/*.test.ts",
  "tests/dlna/**/*.test.ts",
  "tests/airplay/airplayProtocolPlayer.test.ts",
  "tests/airplay/raopPlayer.test.ts",
  "tests/sendspin/protocolPlayer.test.ts",
  "tests/sendspin/protocolPlayerUnits.test.ts",
];

// 同理收敛报告/判定范围:只测「插件化后的播放器面」。
//   - player/**:解析、绑定、能力位、生命周期、健康、设备配置、队列与播放控制器;
//   - renderers/**:三个内置渲染器的插件适配层;
//   - pluginAccess.ts:核心读取插件能力的唯一门面;
//   - 三协议 protocolPlayer/control:被插件 createPlayer 包出去的真实实现。
cfg.test!.coverage!.include = [
  "src/services/player/**/*.ts",
  "src/services/plugin/renderers/**/*.ts",
  "src/services/pluginAccess.ts",
  "src/services/airplay/protocolPlayer.ts",
  "src/services/dlna/control.ts",
  "src/services/sendspin/protocolPlayer.ts",
];

// 口径排除(2026-12-10 v5.1.0 门禁实测 functions 68.92% < 72%):
// playerWebhook.ts 是「外部控制 Webhook 端点 + 渠道 token 管理」,不是播放器契约面,
// 它由 tests/services/playerWebhook*.test.ts 覆盖;而本门禁只跑 44 个插件化用例、
// 执行路径永远碰不到这 17 个函数 ⇒ 计入就是恒定的未覆盖分母,只会让全局阈值假红。
// 只排它一个:player/ 其余文件(含 index.ts 接线)仍必须被本门禁覆盖。
cfg.test!.coverage!.exclude = [
  ...(cfg.test!.coverage!.exclude ?? []),
  "src/services/player/playerWebhook.ts",
];

export default cfg;
