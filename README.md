# dsh-scratch-space

给 DeepSeek Harness（dsh）的每个会话一个专属的临时工作目录：Agent 可以把中间文件写进 `$DSH_WORK`，而非散落各处，插件负责按空闲时间自动清理。

A per-session scratch workspace for DeepSeek Harness: agents write intermediate files to `$DSH_WORK` instead of scattering them, and the plugin cleans them up after they have been idle.

显示名 Scratch Space（临时工作区）。

> [!IMPORTANT]
> Windows 和 macOS 尚未做真机测试；如果遇到问题或有验证结果，欢迎在 [Issues](https://github.com/Octopustank/dsh-scratch-space/issues) 反馈。

## 为什么需要

模型干活时会产生大量中间文件：探针脚本、临时输出、下载的样本、试错产物。dsh 没给它们指定去处，于是只能落到三种地方，每一种都有代价。

**项目工作区。** 最顺手，也最脏：中间文件混进代码目录，git 状态里全是噪声，交付前还得人工分辨哪些是产物、哪些能删。

**缓存目录**（`~/.dsh/cache`、`~/.cache`）。写进去就再没人看它。缓存是给程序自己用的，没人为它安排清理节奏，攒到几百兆也想不起来。dsh 自己有一套 spill：把放不进上下文的工具结果落到会话私有文件，按 `cleanupPeriodDays`（默认 30 天）回收——但它只接工具结果溢出，不接模型自己想写的文件。

**系统临时目录**。沙箱里这条基本走不通：workspace-write 模式下每条 bash 命令各挂一层私有 tmpfs，上一条命令写进 `/tmp` 的文件，下一条就看不见了。不开沙箱时 `/tmp` 确实能跨命令，但它是全机共享的命名空间——没有按会话隔离，清理时机看发行版策略，模型还得自己记住写过哪些路径。Windows 上连这种约定俗成都没有，只有 `%TEMP%`，默认也没人定期清，文件扔进去就真的留在那了。

所以缺的不是"一个目录"，而是一块同时满足四件事的地方：真实磁盘、跨命令还在、会话之间隔离、有人按约定回收。这个插件给每个会话一块这样的固定目录：通过提示词约束模型往哪里写，空闲超过约定时间的目录由插件自动回收。默认根落在 `~/.dsh/cache/scratch/<profile>`，位置在缓存目录里，但它有身份文件、删除台账和自己的回收节奏，不属于"扔进缓存就没人管"的那一类。它只管"中间文件放哪、谁来收"，不接管项目工作区，也不做通用文件管理器。

## 快速开始

**1. 安装到 profile（npm）：**

```sh
dsh plugin --profile <name> add dsh-scratch-space
```

从源码安装时，先按「开发」一节构建并用 `pnpm pack` 生成 `dsh-scratch-space-<版本>.tgz`，再执行 `dsh plugin --profile <name> add ./dsh-scratch-space-<版本>.tgz`。也可以在 [GitHub Releases](https://github.com/Octopustank/dsh-scratch-space/releases) 下载同版本打包文件。

**2. 验证生效：**

让模型跑一句 `echo "$DSH_WORK"`，或调用 `workdir_status` 工具，能打印出本会话 scratch 目录的绝对路径就说明就绪。沙箱可写授权由插件按会话自动注册，无需任何配置。

## 功能特性

- **一会话一目录**：每个会话（含子智能体）有自己的 scratch 目录，互不踩踏，第一次使用时自动创建。跨 Linux/macOS/Windows。
- **跨命令持久**：同一会话里这次 bash 写的文件下次还在。会话恢复后若目录已被清理会重建为空——scratch 不是持久存储，要保留的产物请写回工作区。
- **自动清理**：目录最后一次写入距今超过保留时长（`idleHours`，默认 24 小时）才可能被清理；只含 owner marker 的空目录会在扫描时直接回收，不受保留时长限制；活跃会话、有终端占用的会话、放了 `.keep` 的目录始终保留。
- **保护重要文件**：目录里放一个 `.keep` 或 `KEEP` 文件，该目录就不被自动清理。
- **子智能体协作**：子智能体有自己的目录，并拿到 `$DSH_PARENT_WORK` 指向父会话目录（只读参考）；父会话用 `workdir_status` 能看到所有子会话目录。
- **状态可查**：`workdir_status` 报告根目录健康、当前会话目录、占用统计（扫描不完整时标明已扫数量和总目录数）、上次清理结果，以及哪些目录被 `.keep` 固定。
- **设置页**：设置里的「临时工作区」页可调自动清理开关、保留时长与扫描间隔，不必手改配置文件；修改保留时长后有 5 分钟缓冲期，期间不会执行清理（见下方说明）。
- **提示词自适应**：会话 read-only 或根不可用时，提示词不指示模型去写，而是说明原因。
- **fork 缓存友好**：系统提示段跨会话保持稳定，路径等每会话事实只放在运行时上下文；fork 不会重写父会话的提示节点，继承的前缀缓存不会失效。

## 用法

模型侧的约定（插件写进系统提示与运行时上下文，这里供使用者了解）：

- 运行时上下文快照会直接给出本会话 scratch 的绝对路径；write/edit 和 `run_code` 里用这个字面路径，不要依赖 `process.env.DSH_WORK`。系统提示只保留跨会话稳定的通用约定，不写具体路径。
- bash/pwsh 里可以继续用 `$DSH_WORK`：`python probe.py > "$DSH_WORK/out.txt"`。它只在这个一次性 shell 环境里有值，持久终端和 `run_code` 进程里没有。
- 要交给用户的成果移出 scratch：放到工作区或用户能访问的路径，并告诉用户具体位置。scratch 里的东西不算交付物，会被清理。
- 豁免清理：在目录里放 `.keep` 或 `KEEP` 文件（`touch "$DSH_WORK/.keep"`）。典型场景是会话已结束但任务还在跑、写入间隔超过空闲窗口的长任务，或想保留的失败现场。活跃会话本来就受保护，正常流程用不到它。

## 配置

在 profile 的 `cordis.patch.yml` 里按行 id 覆盖（行 id 即 `dsh-scratch-space`）：

| 参数 | 默认值 | 范围 | 说明 |
|---|---|---|---|
| `root` | `~/.dsh/cache/scratch/<profile>` | 绝对路径（Windows 盘符、UNC 均可）或 `~` 开头 | scratch 根目录 |
| `idleHours` | `24` | 1–8760 的整数 | 会话闲置多久后清理其目录；查无会话记录的目录按创建时间适用同样时长 |
| `sweepHours` | `24` | 1–8760 的整数 | 清理扫描间隔（小时） |
| `autoCleanup` | `true` | 布尔 | true 删除空闲候选；false 只记录不删 |

`root` 不能是 `/`、用户主目录、DSH home 或 DSH cache 目录本身；配置错误在加载时显式失败。按 profile 分根是有意设计：两个 profile 的清理器不会处理对方的目录。

## 设置页

左下角设置 →「临时工作区」。

> [!IMPORTANT]
> **修改保留时长后，5 分钟内不会执行清理**。这是为避免误操作设置的缓冲期：期间扫描只记录、不删除，5 分钟后才按新值执行清理。

- **自动清理**：开关。关闭后只记录"哪些目录该删"，不真删；下方选项随之禁用。
- **保留时长**：预设 1天 / 3天 / 7天，或自定义任意时长。
- **扫描间隔**：清理扫描的频率，默认 1天，在自定义里可调。

自定义里改完点「确认」保存，「取消」放弃未保存的修改。

在这 5 分钟内，符合删除条件的目录只会计入 `workdir_status` 的候选数，不会被实际删除。

## 工作机制

- **清理节奏**：启动后约 1 秒扫一次，之后每 `sweepHours` 小时一次。
- **保留判定**：只看根的直接子目录；会话活跃、有终端占用、有 keep 文件的一律保留。除 owner marker 外没有任何条目的空目录直接回收；其余目录闲置判定用会话事实：有持久化记录的按会话最后活动时间，查无记录的按目录创建时间，不遍历文件树。
- **清理执行**：通过复核的目录先 rename 进根下隔离区（瞬时），再分批增量清空，单轮限时、让出事件循环，剩余下一轮继续；每笔清理追加到根下 `.ledger.jsonl` 台账。
- **安全兜底**：删除前重新核对目录身份与归属，任何一项对不上就放弃；根目录异常（被替换、权限不符、身份文件损坏等）时只报告不删除，且永远不删根本身。

## 已知边界

- **Windows/macOS 兼容性**：清理逻辑跨平台一致，删除前的身份/路径复核在三个平台同样生效。Windows/macOS 目前只有 mock 单测覆盖，真机验证待补。

> [!IMPORTANT]
>
> Windows/macOS 目前还有待测试

- `$DSH_WORK` 只注入一次性 bash/pwsh 调用；持久终端会话和 run_code 的 Node 进程里没有这个变量。运行时上下文快照会直接给出本会话 scratch 的绝对路径，不依赖这个环境变量。
- 不做 `TMPDIR` 重定向、配额、回收站、跨 profile 共享。keep 状态靠 `workdir_status` 查询，无常驻面板。
- 与其他 scratch 类插件（如用 `DSH_SCRATCH` 的 dsh-scratch-vault）二选一，不要同时启用。

## 卸载与回滚

```sh
dsh plugin --profile <name> remove dsh-scratch-space
```

卸载停止清理、移除全部注册（含沙箱可写授权），已创建的目录保留。同时删掉 `cordis.patch.yml` 里的插件配置行（如有）。一次性手动清理目录：

```sh
rm -rf ~/.dsh/cache/scratch/<name>
```

## 开发

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
pnpm run test:coverage
pnpm pack
```

host 半为 TS（`src/*.ts`），客户端半为手写浏览器 factory（`src/client.js`）；测试在 `tests/`。开发约定见 `AGENTS.md`，设计文档在 `plans/`（gitignored）。

## 兼容

- 开发并验证于 DSH `0.2.2-rc.5`；按会话注册可写授权需要该版本起的 `sandboxPolicy.registerWritableRoot`。`engines.dsh`：`>=0.2.2-rc.5 <0.3.1-0`，0.2.3-alpha.2 与 0.3.0-alpha.1 只做了版本窗口和接口适配（编译与组合测试通过），真实使用仍以 0.2.2-rc.5 为基线。
- 运行时零自有依赖，宿主包走 peerDependencies。

## License

木兰宽松许可证 第2版（MulanPSL-2.0），全文见 [LICENSE](LICENSE)。
