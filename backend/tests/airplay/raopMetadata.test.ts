import { describe, expect, it } from "vitest";
import { RaopPlayer } from "../../src/services/airplay/raop.js";

interface Captured {
  head: string;
  body: Buffer;
}

/** 用假 socket 捕获 SET_PARAMETER 请求(不建真实 TCP)。 */
function harness() {
  const writes: Captured[] = [];
  const player = new RaopPlayer({
    host: "127.0.0.1",
    port: 5000,
    activeRemote: "1234567890",
    dacpId: "ABCDEF0123456789",
  });
  const anyPlayer = player as any;
  anyPlayer.socket = {
    destroyed: false,
    writable: true,
    write(buf: Buffer) { writes.push(splitRequest(Buffer.from(buf))); return true; },
    destroy() {},
    end() {},
    on() { return this; },
    setTimeout() {},
    removeAllListeners() {},
  };
  anyPlayer.baseTs = 44_100;
  anyPlayer.session = "SID";
  return { player, writes, anyPlayer };
}

function splitRequest(buf: Buffer): Captured {
  const text = buf.toString("latin1");
  const sep = text.indexOf("\r\n\r\n");
  const head = sep >= 0 ? text.slice(0, sep) : text;
  const m = /Content-Length: (\d+)/i.exec(head);
  const len = m ? Number(m[1]) : 0;
  return { head, body: buf.subarray(buf.length - len) };
}

describe("RaopPlayer P1-06 元数据/封面/进度", () => {
  it("sendMetadata 发 DMAP + RTP-Info,Content-Length 为真实字节数", () => {
    const { player, writes, anyPlayer } = harness();
    player.sendMetadata({ title: "夜曲", artist: "周杰伦", album: "十一月的萧邦", durationSec: 185 }, { wantProgress: false });
    expect(writes).toHaveLength(1);
    const req = writes[0];
    expect(req.head).toContain("SET_PARAMETER");
    expect(req.head).toContain("Content-Type: application/x-dmap-tagged");
    expect(req.head).toContain("RTP-Info: rtptime=44100");
    // [P1-01] 每条 RAOP 请求都带 DACP 身份(接收端据此把遥控命令回传)。
    expect(req.head).toContain("Active-Remote: 1234567890");
    expect(req.head).toContain("DACP-ID: ABCDEF0123456789");
    expect(req.body.subarray(0, 4).toString("latin1")).toBe("mlit");
    expect(req.body.includes(Buffer.from("夜曲", "utf8"))).toBe(true);
    expect(req.body.includes(Buffer.from("周杰伦", "utf8"))).toBe(true);
    anyPlayer.clearMetadataTimers();
    player.forceClose();
  });

  it("sendArtwork 按二进制原样发送(image/jpeg)", () => {
    const { player, writes, anyPlayer } = harness();
    const img = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x10, 0x80]);
    player.sendArtwork(img, "image/jpeg");
    expect(writes).toHaveLength(1);
    expect(writes[0].head).toContain("Content-Type: image/jpeg");
    expect(writes[0].head).toContain("Content-Length: 6");
    expect(writes[0].body.equals(img)).toBe(true);
    anyPlayer.clearMetadataTimers();
    player.forceClose();
  });

  it("sendProgress 用 RTP 采样位置;相差 <2s 去重,force 必发", () => {
    const { player, writes, anyPlayer } = harness();
    player.sendMetadata({ title: "t", durationSec: 100 }, { wantText: false, wantProgress: false });
    writes.length = 0;

    expect(player.sendProgress({ startup: true, force: true, positionSec: 10, durationSec: 100 })).toBe(true);
    const start = 44_100;
    expect(writes[0].head).toContain("Content-Type: text/parameters");
    expect(writes[0].body.toString("latin1")).toBe(
      `progress: ${(start - 15360) >>> 0}/${(start + 10 * 44100) >>> 0}/${(start + 100 * 44100) >>> 0}\r\n`,
    );

    expect(player.sendProgress({ startup: false, positionSec: 10.5 })).toBe(false);
    expect(writes).toHaveLength(1);

    expect(player.sendProgress({ startup: false, positionSec: 12.1 })).toBe(true);
    expect(writes).toHaveLength(2);
    expect(writes[1].body.toString("latin1")).toContain("progress: ");

    anyPlayer.clearMetadataTimers();
    player.forceClose();
  });

  it("wantProgress=false 不启动定时器;wantText=false 不发文本", () => {
    const { player, writes, anyPlayer } = harness();
    player.sendMetadata({ title: "t", durationSec: 1 }, { wantText: false, wantProgress: false });
    expect(writes).toHaveLength(0);
    expect(anyPlayer.mdFirstProgressTimer).toBeNull();
    expect(anyPlayer.mdProgressTimer).toBeNull();
    player.forceClose();
  });
});
