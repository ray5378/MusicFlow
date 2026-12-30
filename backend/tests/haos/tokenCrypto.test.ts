// HAOS 用户令牌加密存储测试。
import "../plugins/_env.js";
import { describe, it, expect } from "vitest";
import { decryptHaToken, encryptHaToken } from "../../src/services/haos/tokenCrypto.js";

describe("HAOS tokenCrypto", () => {
  it("加密后不含明文,可无损解密往返", () => {
    const plain = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.SECRET_TOKEN";
    const enc = encryptHaToken(plain);
    expect(enc).toMatch(/^enc:v1:/);
    expect(enc).not.toContain("SECRET_TOKEN");
    expect(decryptHaToken(enc)).toBe(plain);
  });

  it("同一明文两次加密的密文不同(随机 IV)", () => {
    const a = encryptHaToken("same-token");
    const b = encryptHaToken("same-token");
    expect(a).not.toBe(b);
    expect(decryptHaToken(a)).toBe("same-token");
    expect(decryptHaToken(b)).toBe("same-token");
  });

  it("空串与损坏密文安全退化为未配置", () => {
    expect(encryptHaToken("")).toBe("");
    expect(decryptHaToken("")).toBe("");
    expect(decryptHaToken("plain-token")).toBe("");
    expect(decryptHaToken("enc:v1:not-base64!!!")).toBe("");
    expect(decryptHaToken("enc:v1:" + Buffer.from("short").toString("base64"))).toBe("");
  });
});
