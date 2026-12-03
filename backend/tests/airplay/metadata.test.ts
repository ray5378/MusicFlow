import { describe, expect, it } from "vitest";
import {
  MD_DELAY_STARTUP_SAMPLES,
  MD_DELAY_SWITCH_SAMPLES,
  coverArtUrlOf,
  encodeMetadata,
  formatProgressLine,
  parseWantsMetadata,
} from "../../src/services/airplay/metadata.js";

/** 读一层 DMAP 容器(tag + u32 length + value)。 */
function readContainer(buf: Buffer): { tag: string; value: Buffer; rest: Buffer } | null {
  if (buf.length < 8) return null;
  const tag = buf.subarray(0, 4).toString("latin1");
  const len = buf.readUInt32BE(4);
  if (buf.length < 8 + len) return null;
  return { tag, value: buf.subarray(8, 8 + len), rest: buf.subarray(8 + len) };
}

function tagsOf(body: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let cur = body;
  while (cur.length >= 8) {
    const item = readContainer(cur);
    if (!item) break;
    out.set(item.tag, item.value);
    cur = item.rest;
  }
  return out;
}

describe("metadata: DMAP 编码", () => {
  it("mlit 容器内包含 minm/asar/asal/astm 与身份前导", () => {
    const buf = encodeMetadata({
      title: "夜曲",
      artist: "周杰伦",
      album: "十一月的萧邦",
      durationSec: 185.4,
    });
    const top = readContainer(buf);
    expect(top?.tag).toBe("mlit");
    expect(top?.rest.length).toBe(0);

    const tags = tagsOf(top!.value);
    expect(tags.get("mikd")?.[0]).toBe(2);
    expect(tags.get("asdk")?.[0]).toBe(0);
    expect(tags.get("minm")?.toString("utf8")).toBe("夜曲");
    expect(tags.get("asar")?.toString("utf8")).toBe("周杰伦");
    expect(tags.get("asal")?.toString("utf8")).toBe("十一月的萧邦");
    expect(tags.get("astm")?.readUInt32BE(0)).toBe(185400);
    expect(tags.get("ased")?.readUInt16BE(0)).toBe(1);
    expect(tags.get("asac")?.readUInt16BE(0)).toBe(1);
  });

  it("缺省字段不产生空标签;时长非法时省略 astm", () => {
    const top = readContainer(encodeMetadata({ title: "t", durationSec: 0 }))!;
    const tags = tagsOf(top.value);
    expect(tags.has("minm")).toBe(true);
    expect(tags.has("asar")).toBe(false);
    expect(tags.has("astm")).toBe(false);
  });
});

describe("metadata: 能力与进度格式", () => {
  it("TXT md 缺省 = 三项全开;显式值按位裁剪", () => {
    expect(parseWantsMetadata(undefined)).toEqual({ text: true, artwork: true, progress: true });
    expect(parseWantsMetadata("0,2")).toEqual({ text: true, artwork: false, progress: true });
    expect(parseWantsMetadata("1")).toEqual({ text: false, artwork: true, progress: false });
  });

  it("progress 行 = display/pos/end + CRLF", () => {
    expect(formatProgressLine(1, 2, 3)).toBe("progress: 1/2/3\r\n");
    // u32 回绕(display 可能小于 0)
    expect(formatProgressLine(-15360, 44100, 88200)).toBe("progress: 4294951936/44100/88200\r\n");
  });

  it("MD 延迟常量与 OwnTone 一致", () => {
    expect(MD_DELAY_STARTUP_SAMPLES).toBe(15360);
    expect(MD_DELAY_SWITCH_SAMPLES).toBe(30720);
  });

  it("coverArtUrlOf 去掉尾斜杠并编码 id", () => {
    expect(coverArtUrlOf("http://192.168.1.2:8080/", "a b.jpg"))
      .toBe("http://192.168.1.2:8080/rest/getCoverArt?id=a%20b.jpg&size=500");
    expect(coverArtUrlOf(undefined, "x")).toBeUndefined();
    expect(coverArtUrlOf("http://h", undefined)).toBeUndefined();
  });
});
