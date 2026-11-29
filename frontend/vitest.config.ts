import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 只跑纯逻辑单测：不依赖 DOM、网络或后端，保持秒级、可重复。
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
