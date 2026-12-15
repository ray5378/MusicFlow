import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import AutoImport from "unplugin-auto-import/vite";
import Components from "unplugin-vue-components/vite";
import { ElementPlusResolver } from "unplugin-vue-components/resolvers";
import { resolve } from "path";

export default defineConfig({
  plugins: [
    vue(),
    AutoImport({
      imports: ["vue"],
      // Element Plus API(如 ElMessage)自动导入 JS 即可；样式不在此动态注入(T12)——统一由
      // main.ts 静态按需引入 theme-chalk 的 el-*.css,保证与 global.scss 的先后顺序可控。
      resolvers: [ElementPlusResolver({ importStyle: false })],
      dts: "src/auto-imports.d.ts",
    }),
    Components({
      resolvers: [
        // Element Plus 组件 JS 按需导入；组件样式不按需注入（统一由 main.ts 静态按需引入），
        // 避免运行时动态 <style> 晚于 global.scss 加载而覆盖自定义主题底色。
        ElementPlusResolver({ importStyle: false }),
      ],
      dts: "src/components.d.ts",
    }),
  ],
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  build: {
    // 把框架(vue/router/pinia/i18n)单独拆成一个长期缓存块:它们升级频率远低于业务代码。
    // 注意不要按库名把 element-plus 等 UI 库强行合成一个大块 —— 实测会把只被懒加载页面
    // 用到的组件也拉进入口 modulepreload(初始 JS 反而从 776KB 涨到 1.4MB);其余依赖交给
    // Rollup 按实际引用图自动分块(懒加载路由各自带走自己的依赖)。
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (
            id.includes("/vue/") || id.includes("\\vue\\") || id.includes("@vue/") ||
            id.includes("vue-router") || id.includes("pinia") || id.includes("vue-i18n")
          ) return "vue";
          return undefined;
        },
      },
    },
  },
  server: {
    host: "0.0.0.0",
    port: 46399,
    proxy: {
      "/rest": {
        target: "http://127.0.0.1:46400",
        changeOrigin: true,
      },
      "/api": {
        target: "http://127.0.0.1:46400",
        changeOrigin: true,
      },
      "/ping": {
        target: "http://127.0.0.1:46400",
        changeOrigin: true,
      },
    },
  },
  // `vite preview`(生产构建预览)复用同一套代理,供 CI 响应式 e2e 在同源下登录 + 拉取数据。
  preview: {
    port: 4173,
    proxy: {
      "/rest": {
        target: "http://127.0.0.1:46400",
        changeOrigin: true,
      },
      "/api": {
        target: "http://127.0.0.1:46400",
        changeOrigin: true,
      },
      "/ping": {
        target: "http://127.0.0.1:46400",
        changeOrigin: true,
      },
    },
  },
});