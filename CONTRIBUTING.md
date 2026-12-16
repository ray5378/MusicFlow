# Contributing to MusicFlow

欢迎贡献。项目由四个仓库组成，本指南针对**主项目 MusicFlow**（服务端 + 前端）；插件相关贡献见
[MusicFlow-plugins](https://github.com/ray5378/MusicFlow-plugins) 的 README。

## 环境要求

| 依赖 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 22（LTS） | `backend` 与 `frontend` 均需要；Docker 基线为 `node:22-alpine` |
| npm | ≥ 10 | — |
| Python（可选） | — | 仅个别测试/脚本用 |

> SQLite 由 `better-sqlite3` 提供，安装时需本地编译（提供预编译二进制，通常无需工具链）。

## 快速跑起来

```bash
# 1. 后端（API :46400）
cd backend
npm install
npm run dev

# 2. 前端（UI :46399，Vite dev server 代理 /rest /api 到后端）
cd frontend
npm install
npm run dev
```

首次启动自动创建管理员 `admin / admin`（登录后强制改密）。
数据默认落在 `backend/data/`（可用 `DATA_DIR` 环境变量覆盖）。

### 生产同款单端口（后端托管前端构建产物）

```bash
cd frontend && npm run build
cd ../backend && rm -rf public && cp -r ../frontend/dist public/
DATA_DIR=<data目录> node dist/index.js   # 先 npm run build 出 dist
```

## 测试与检查（提交前必跑）

```bash
cd backend
npx tsc --noEmit          # 后端类型检查，必须 0 错
npx vitest run            # 全量测试（当前 497 文件 / 6444 用例）
node scripts/run-all-guards.mjs   # 34 项静态守卫全跑（或 --list 查看名单）

cd frontend
npx vue-tsc --noEmit      # 前端类型检查，必须 0 错
```

**新增/修改功能必须带测试**：后端路由改动补 `tests/rest/`、插件沙箱改动补 `tests/plugins/`。
测试环境约定：测试文件第一个 import 必须是 `../plugins/_env.js`（把 `DATA_DIR` 指到临时目录，避免污染本地数据）。

## 代码规范

- **TypeScript strict**：新增代码必须类型完整（禁 `any` 滥用，确需时加注释说明）。
- **路由分层**：`routes/` 只做参数解析/鉴权/响应；业务逻辑在 `services/`。
- **插件化铁律**：核心代码**禁止写死任何 providerId / 平台字符串**。加平台 = 写插件（见 `docs/PLUGIN_DEV.md`）。
- **进程隔离红线**：所有批量任务必须在一次性子进程里跑（`runBatchJob` → `backend/src/batch/`，见 `SPEC.md` §1.3），
  **禁止**在主进程内联跑批量重活，不要在 `services/` 下自建 `child_process.fork`；设备推流/解码由 **mf-ma sidecar** 承担
  （`SPEC.md` §1.9），禁止恢复 native 渲染器运行时（`check-native-tree-removed.mjs` 守卫）。
- **CI 静态守卫（必须全绿）**：守卫脚本按目录枚举，全量由 `backend/scripts/run-all-guards.mjs` 统一执行（当前 **34 项** `check-*.mjs`），
  `check-builtins.mts`（内置插件 manifest/能力白名单校验，19 项）与 `check-core.mts`（核心不越界，新增越界零容忍）因需 tsx 由 `ci.yml` 的 `plugin-spec` job 单独跑。
  常用守卫：`check-core.mts`、`check-builtins.mts`、`check-frontend-plugins.mjs`、`check-frontend-overlays.mjs`、`check-element-overrides.mjs`、
  `check-fixed-playlist-ids.mjs`、`check-i18n.mjs`、`check-renderer-plugin-boundary.mjs`、`check-player-page-boundary.mjs`、`check-native-tree-removed.mjs`、`check-log-format.mjs`。
- **DB 变更**：改 `db/schema.ts`（drizzle）时，同步改 `db/index.ts` 的 `CREATE TABLE IF NOT EXISTS`，两者必须一致。
  **本项目自用，不写向后兼容的迁移代码** —— 新增字段直接改建表语句，老库自行重建；
  `ALTER TABLE ... ADD COLUMN` 补列、「旧字段继承」这类逻辑已全部移除，不要再加回来。
- **错误处理**：`/rest`（OpenSubsonic）失败体用 `status:"failed"` + 错误码（40/50/70/10/0）；原生 `/v1` 失败体返回 `{ error }` 字符串或 `{ success:false, error }`，不抛 500。

## 提交规范

- 提交信息：`<type>(<scope>): <subject>`，如 `feat(plugins): ...` / `fix(rest): ...` / `docs: ...` / `ci: ...`。
- 消息含 `${...}` 时用**单引号**包住，避免 bash 展开。
- 发版：改完推 `main` → `git tag v<版本>` 并推送 → CI 构建镜像（`ray5378/musicflow:<版本>` +
  `ghcr.io/ray5378/musicflow:<版本>`，仅 amd64）并自动创建 GitHub Release（正文「变更」由
  `scripts/gen-changelog.sh` 按提交类型自动分组生成，无需手写；本地可先跑 `bash scripts/gen-changelog.sh` 预览）。

## 文档规范

- 改代码/发版后，**同步更新** `README.md` 与 `docs/` 下相关文档 —— **测试用例数、端点个数、
  内置插件数、表数量**最易脱节，提交前 grep 一遍旧数字与旧版本号。
- README **不再维护「主项目 ↔ 插件版本配套表」**（版本各自独立演进），只保留镜像与能力说明。
- 插件相关改动同步更新 `docs/PLUGIN_DEV.md`（host.* 表、权限白名单、示例）与插件仓库。
- `docs/` 下**带日期的交班/排查记录属于历史快照**，不随代码更新；要写现状请改
  `DEVELOPER.md` / `SPEC.md` / `PLUGIN_ARCHITECTURE.md` / `PLUGIN_DEV.md` 这类活文档。
- 新增能力时在 README 补一句，并保持 README 与插件仓库 README 的跳转链接闭环。

## PR 流程

1. fork 主仓库，切 `feature/<描述>` 分支；
2. 本地通过全部检查（tsc / vitest / vue-tsc）；
3. 提交并推送到 fork，开 PR 到 `main`；
4. PR 描述写明：改动内容、验证方式、是否涉及 DB/文档/发版联动。

## 其他

- 架构总览与数据流：`docs/DEVELOPER.md`
- API 参考（鉴权、端点、WS）：`docs/API.md`
- 插件系统架构（现行权威）：`docs/PLUGIN_ARCHITECTURE.md`
- 插件开发（沙箱契约、host.*、manifest、示例）：`docs/PLUGIN_DEV.md`
- 沙箱限制现状与历史方案：`docs/sandbox-limits-and-plan.md`
