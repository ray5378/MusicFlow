import type { ChineseTextVariant, FetchConfig, TagRepairScope, UpgradeConfig } from "@/api/fetch";

/** 转码采样率/位深的「跟随源」占位值：UI 用它表示缺省，提交时省略该键。 */
export type TranscodeFollow = "follow";

/** 配置页表单形态（转码采样率/位深可选「跟随源」）。 */
export type FetchConfigForm = Omit<Required<FetchConfig>, "transcodeSampleRateHz" | "transcodeBitDepth"> & {
  transcodeSampleRateHz: number | TranscodeFollow;
  transcodeBitDepth: 16 | 24 | TranscodeFollow;
};

/** 洗版设置表单形态。 */
export type UpgradeConfigForm = Required<UpgradeConfig>;

/** 标签修复页签需要读写的共享配置片段。 */
export interface TagRepairConfigSlice {
  tagRepairEnabled: boolean;
  tagRepairIntervalHours: number;
  tagRepairScope: TagRepairScope;
  chineseVariant: ChineseTextVariant;
}
