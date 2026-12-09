// P4-b'：从 services/sendspin/playerCore.ts 平移的纯组名映射（零依赖、MA 活跃路径依赖）。
// QueueController 热换倍速判据、watchdog/airplay/group 均用；原位置 re-export 兼容。

/** 用户组 → sendspin 组名映射:与单设备组(clientId 裸名)互不碰撞。
 *  路由层/组 player/测试统一走这里,不要手拼前缀。 */
export function sendspinGroupName(userGroupId: string): string {
  return `ug:${userGroupId}`;
}

/** peerId → sendspin 组名(sendspin 设备 = 裸 clientId;用户组 = `ug:<groupId>`)。
 *  非 sendspin 系(本机 / DLNA / AirPlay)返回 null。
 *
 *  ⚠️ 返回 null **不等于**「那个端不能复用服务端的解码结果」—— 它能,而且一直都在复用:
 *  解码 + 响度归一(+ per-peer DSP)这一段是**端无关**的,服务端本来就握在手里。
 *  null 只说明那端在服务端侧**没有可移交的推送泵**(GroupPump)——DLNA / 客户端走 HTTP
 *  **拉**流,出流会话绑死在各自 socket 上;要让它们复用同一段 PCM,需要的是
 *  「多消费者共享 PCM 窗口」(见 `services/audio/buffer.ts` 已备好的骨架 + AudioBuffer
 *  的两段式管道),那是**另一套机制**,不是本文件的泵移交。别把这两件事混为一谈。 */
export function sendspinGroupNameForPeer(peerId: string): string | null {
  if (peerId.startsWith("sendspin:")) return peerId.slice("sendspin:".length);
  if (peerId.startsWith("group:")) return sendspinGroupName(peerId.slice("group:".length));
  return null;
}
