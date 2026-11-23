# AGENTS.md

dsh-scratch-space：给 DSH 每个会话一个独立 scratch 目录（`$DSH_WORK`），按空闲时长自动清理。host 半是 cordis 插件（TS），客户端半是设置页（手写浏览器 factory）。

## 构建与测试

Node 用 nvm 的 v24（把 `/home/octopustank/.nvm/versions/node/v24.22.1/bin` 加进 `PATH`）。tsc 用仓库本地 `./node_modules/.bin/tsc`，不要用 `npx tsc`（会拉到冒名包）。

```sh
pnpm install
pnpm run build          # tsc → lib/，再拷 src/client.js → lib/client.js
pnpm run typecheck
pnpm test               # vitest：单元 + 真实组合 + 客户端冒烟
pnpm run test:coverage  # 门禁 90/85/90/90，低于即失败
```

pnpm 在沙箱里需要 `XDG_RUNTIME_DIR` 指向可写目录（如仓库内 `.runtime-tmp/`，已 gitignore）；它建的锁目录是临时产物，不入库。

## 结构

- `src/*.ts`：host 半。`index.ts` 装配与自排程定时器，`sweep.ts` 清理与删除复核，`root.ts`/`markers.ts` 根与身份文件，`paths.ts` 目录命名，`policy.ts` 沙箱可写授权，`config.ts` volatile 配置，`status-tool.ts`/`workdir.ts`/`prompt.ts` 工具与提示词。
- `src/client.js`：客户端半，**手写 lazy-CJS factory**（`window.__ModuleLoader__.load` + React.createElement），build 时原样拷到 `lib/client.js`。不引打包器、不加运行时依赖；React 与原生组件（`@deepseek-ai/dsh-client-ui-primitives` 的 Switch/SegmentedControl/Button）由 web shell 提供。
- `tests/unit`：fake Context + 真实临时目录；`tests/composition`：真实宿主服务组合（无模型调用）；`tests/unit/client.test.ts`：factory 冒烟（有状态 React stub）。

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

升 `package.json` 版本 → `pnpm pack` 出 tarball → 改 profile `package.json` 的 file: 依赖指向新 tarball → `pnpm install`。host 半改动需触发重组合（改 profile `cordis.patch.yml` 的注释即可热加载）；仅客户端改动靠 client HMR 热替换。`lib/`、`plans/`、`coverage/`、`*.tgz`、`node_modules/`、`.runtime-tmp/` 均 gitignore，不入库。
