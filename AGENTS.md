# AGENTS.md

dsh-scratch-space：给 DSH 每个会话一个独立 scratch 目录（`$DSH_WORK`），按空闲时长自动清理。host 半是 cordis 插件（TS），客户端半是设置页（手写浏览器 factory）。

## 构建与测试

项目要求 Node `>=24.9.0`。tsc 用仓库本地 `./node_modules/.bin/tsc`，不要用 `npx tsc`（会拉到冒名包）。

```sh
pnpm install
pnpm run build          # tsc → lib/，再拷 src/client.js → lib/client.js
pnpm run typecheck
pnpm test               # vitest：单元 + 真实组合 + 客户端冒烟
pnpm run test:coverage  # 门禁 90/85/90/90，低于即失败
```

若 pnpm 需要可写的运行时目录，可把 `XDG_RUNTIME_DIR` 指向仓库内 `.runtime-tmp/`（已 gitignore）；锁目录是临时产物，不入库。

## 结构

- `src/*.ts`：host 半。`index.ts` 装配与自排程定时器，`sweep.ts` 清理与删除复核，`root.ts`/`markers.ts` 根与身份文件，`paths.ts` 目录命名，`policy.ts` 沙箱可写授权，`config.ts` volatile 配置，`status-tool.ts`/`workdir.ts`/`prompt.ts` 工具与提示词。
- `src/client.js`：客户端半，**手写 lazy-CJS factory**（`window.__ModuleLoader__.load` + React.createElement），build 时原样拷到 `lib/client.js`。不引打包器、不加运行时依赖；React 与原生组件（`@deepseek-ai/dsh-client-ui-primitives` 的 Switch/SegmentedControl/Button）由 web shell 提供。
- `tests/unit`：fake Context + 真实临时目录；`tests/composition`：真实宿主服务组合（无模型调用）；`tests/unit/client.test.ts`：factory 冒烟（有状态 React stub）。

## 设计决策

- 会话目录名取 session id 的 SHA-256 前缀（默认 12 个 hex 字符），owner marker 保存完整身份；名字被占用时使用更长前缀，避免会话共用目录。
- 系统提示段（`buildPrompt`）保持跨会话逐字节稳定的纯常量，不写路径、策略或配置；每会话路径、read-only/根不可用和 fork 告知走 `systemPrompt.context`（required）。fork 的首个请求因此与父会话继承的 node0 一致，不会重设基线，父会话的前缀缓存不会被整体作废。
- 中途升级不清理历史 system prompt 节点：新文本追加在历史之后，删除旧节点会让当前会话的前缀缓存全部失效。
- 清理判断以会话持久化记录的最后活动时间为准；目录 mtime 只用于状态展示，不参与删除判定。
- 删除先把整个目录 rename 到根下隔离区，再分批增量清空，避免同步递归删除阻塞宿主事件循环。
- 客户端设置页保持手写 lazy-CJS factory，不引入打包器或运行时依赖。

## 红线

- **删除复核闸不降**：`sweep.ts` 的 `verifyForDelete`（lstat 目录/非 symlink/dev-ino 未变、owner marker 全等、realpath 仍在根内且名字未变、根 token、会话不活跃、keep 仍在）任一变化即放弃删除。这套闸全平台一致，Windows 也生效；跨平台只放宽根级权限预检，删除闸一律不降。改清理逻辑不得绕过或削弱它。
- **删除/移动前核对绝对路径**：不对未核实的计算路径执行删除。
- 插件永不删根本身；根异常（symlink、权限宽于 0700、属主不对、身份文件损坏、被替换）一律 fail closed 只报告。

## 约定

- 配置旋钮 `autoCleanup`/`idleHours`/`sweepHours` 是 `.volatile()`，运行时读活值用 `config.X.get()`，不是普通值；每轮 sweep 读一次，改完下一轮生效。
- 客户端改动手写 `src/client.js`，遵循原生行式布局与 `--dsw-*` token；不新增依赖、不引打包器。
- 注释与提交只写当前必须成立的约束（为什么不能那样做、平台/协议前提），不写本次会话的过程、被否定的假设、谁指出的。约束变了重写整句，不追加"改为……"。
- 测试跟着行为变，不为通过测试改测试。覆盖率门禁必须过。
- `dsh-plugin.naming.json` 与实际的 tools/settingsNamespaces/loaderIds 保持同步。

## 发版

升 `package.json` 版本 → `pnpm pack` 出 tarball。安装到 DSH profile 时，把 profile 依赖指向该 tarball 并 `pnpm install`；host 半改动需要重组合后生效，仅客户端改动可通过 client HMR 热替换。`lib/`、`plans/`、`coverage/`、`*.tgz`、`node_modules/`、`.runtime-tmp/` 均 gitignore，不入库。
