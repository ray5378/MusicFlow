// Player 模块单例 + 接线。对照 MA:PlayerController 决策 → QueueController 切歌。
import { PlayerController } from "./PlayerController.js";
import { QueueController } from "./QueueController.js";
import { setNowPlayingSongIds, setStandbySongIds } from "../source/bufferedFetch.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("player");

let playerCtrl: PlayerController | null = null;
let queueCtrl: QueueController | null = null;

export function getPlayerController(): PlayerController {
  if (!playerCtrl) playerCtrl = new PlayerController();
  return playerCtrl;
}

export function getQueueController(): QueueController {
  if (!queueCtrl) queueCtrl = new QueueController();
  return queueCtrl;
}

/** 接线:PlayerController 的决策转发给 QueueController。在 index.ts 启动时调一次。 */
export function wirePlayerQueueControllers(): void {
  const pc = getPlayerController();
  const qc = getQueueController();
  pc.onDecision = (decision, playerId) => {
    qc.handleDecision(decision, playerId).catch((e) => {
      log.warn(`播放决策 ${decision} 处理失败`, { playerId, err: e });
    });
  };
  // [P1 2026-12-11] 把「在播 songId」反向注入 source 层：membuf 据此让在播曲的条目
  // 不参与 120s 空闲回收(MA 一次读完整曲后长时间不再请求 → 之后重连就 miss 回源)。
  // [A1′ 2026-12-11] 再注入「队列后续窗口」：MA 的 StreamFeeder 会在曲末前约 95s
  // 预打开下一首,读一次后静置待播 —— 它既不在播(旧 pin 管不到)又已被读过(会被
  // 120s 空闲误杀),是 240 实测 3 次「预取好好的却要回源」的直接成因。
  // 方向:player → source，单向；source 侧只持有回调，不反向 import 播放层。
  setNowPlayingSongIds(() => qc.nowPlayingSongIds());
  setStandbySongIds(() => qc.standbySongIds());
}
