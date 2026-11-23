# dsh-scratch-space

给 DeepSeek Harness（dsh）的每个会话一个专属的临时工作目录：模型把中间文件写进`$DSH_WORK`，插件负责按空闲时间自动清理。显示名 Scratch Space（临时工作区）。

## 为什么需要

模型干活时会产生大量中间文件：探针脚本、临时输出、下载的样本、试错产物。没有指定去处时，它们通常落在两个糟糕的地方：

- **项目工作区**：混进你的代码目录，弄脏 git 状态，还得人工分辨哪些能删。
- **系统 `/tmp`**：dsh 的 bash 沙箱在 workspace-write 模式下给每条命令挂一个私有临时层，上一条命令写进 `/tmp` 的文件，下一条命令就看不到了。

这个插件给每个会话一块真实磁盘上的固定目录：跨命令持久、会话之间互不干扰、模型从提示词里就知道该往哪写，空闲超过约定时间的目录由插件自动回收。它只管"中间文件放哪、谁来收"，不接管项目工作区，也不做通用文件管理器。

## 快速开始

**1. 安装到 profile：**

```sh
dsh plugin --profile <name> add dsh-scratch-space
```

未发布到 npm 时用本地包：`dsh plugin --profile <name> add ./dsh-scratch-space-0.4.0.tgz`。host 半边更新需重启 dsh web；客户端设置页 bundle 走 dsh-client-hmr 热替换。

**2. 沙箱授权（自动，无需配置）：**

插件通过宿主的 `sandboxPolicy.registerWritableRoot` 按会话注册各自目录的可写授权，不需要在 `cordis.patch.yml` 里给 scratch 根加 `additionalWritableRoots`。这样沙箱策略行每轮显示的就是本会话自己的目录路径，模型直接看得到该往哪写；共享的根不再出现在提示词里，也不会被授权。read-only 会话不注册、不注入 `$DSH_WORK`，提示词会说明原因。

**3. 验证生效：**

让模型跑一句 `echo "$DSH_WORK"`，或调用 `workdir_status` 工具。能打印出`~/.dsh/cache/scratch/<name>/<12位hex>` 形式的绝对路径（目录名是会话 id 的 SHA-256 前 12 位），就说明一切就绪。

**4. 观察期（可选）：**

清理默认开启（`autoCleanup: true`）。想先观察判定不真删，把 `autoCleanup` 设为 `false`——只记录"哪些目录该删"。这几个旋钮都能在插件设置页直接改，即时生效，不必手改配置文件。

## 功能特性

- **一会话一目录**：每个会话（包括子智能体）有自己的 scratch 目录，互不踩踏。目录在第一次使用时自动创建，posix 平台权限 0700；Windows 靠用户目录隔离。跨 Linux/macOS/Windows。
- **跨命令持久**：同一会话里，这次 bash 写的文件，下次 bash 还在。会话恢复后目录若已被清理，会重建为空——scratch 不是持久存储，要保留的产物请写回工作区。
- **自动清理**：目录里最后一次写入距今超过 `idleHours`（默认 24 小时）才成为候选；活跃会话、有终端占用的会话、放了 `.keep` 文件的目录永远跳过。保留时长变更后 5 分钟内豁免删除，避免刚改短就误删。
- **保护重要文件**：在目录里放一个 `.keep` 或 `KEEP` 文件，该目录就不被自动清理。
- **子智能体协作**：子智能体有自己的目录，同时拿到 `$DSH_PARENT_WORK` 指向父会话目录（只读参考）；父会话用 `workdir_status` 能看到所有子会话的目录。
- **状态可查**：`workdir_status` 工具报告根目录健康、当前会话目录、占用统计、上次清理结果，以及哪些目录被 `.keep` 固定（kept 列表）。模型和部署方都能查；问 agent"哪些会话被 keep 了"即可得知。
- **设置页**：设置里有「临时工作区」一页，原生行式布局——自动清理拨动开关（乐观翻转+pending）、保留时长分段预设（1/3/7天/自定义）、自定义展开 staged 详情（保留时长+扫描间隔，天/小时单位、天限整数，确认才生效、取消丢弃未保存修改，保存中/已保存提示）。关闭自动清理则下方禁用。
- **提示词自适应**：会话是 read-only 或根不可用时，提示词不会指示模型去写，而是说明原因。

## 用法

模型侧的约定（插件已写进系统提示词，这里供使用者了解）：

- bash 里直接用 `$DSH_WORK`：`python probe.py > "$DSH_WORK/out.txt"`。
- write/edit 等工具不展开 shell 变量：先 `echo "$DSH_WORK"` 或调 `workdir_status`拿到绝对路径再写。
- 要交给用户的成果移出 scratch：放到工作区或用户能访问的路径，并告诉用户具体位置。scratch 里的东西不算交付物，会被清理。
- 豁免清理：在目录里放 `.keep` 或 `KEEP` 文件（`touch "$DSH_WORK/.keep"`）。典型场景是会话已结束但任务还在跑、写入间隔超过空闲窗口的长任务，或想保留的失败现场。活跃会话本来就受保护，正常流程用不到它。

## 配置

在 profile 的 `cordis.patch.yml` 里按行 id 覆盖（行 id 即 `dsh-scratch-space`）：

| 参数 | 默认值 | 范围 | 说明 |
|---|---|---|---|
| `root` | `~/.dsh/cache/scratch/<profile>` | 绝对路径或 `~` 开头 | scratch 根目录 |
| `idleHours` | `24` | 1–8760 的整数 | 空闲多久成为清理候选 |
| `sweepHours` | `24` | 1–8760 的整数 | 清理扫描间隔（小时） |
| `autoCleanup` | `true` | 布尔 | true 删除空闲候选；false 只记录不删 |

`root` 不能是 `/`、用户主目录、DSH home 或 DSH cache 目录本身；配置错误在加载时显式失败。按 profile 分根是有意设计：两个 profile 的清理器不会处理对方的目录。

## 设置页

左下角设置 →「临时工作区」，原生行式布局（左标题+描述、右控件、行间分隔线，`--dsw-*` 设计 token）：

- **自动清理**：原生拨动开关（`primitives.Switch`）。点击立即乐观翻转，同时 busy 禁用表示正在写入，host 确认后落定、失败回弹——不会让人觉得卡住。
- **保留时长**：原生分段控件（`primitives.SegmentedControl`）`1天 / 3天 / 7天 / 自定义`（对应 `idleHours` = 24 / 72 / 168）。选预设乐观即时切换、防抖提交（连点只落最后一次）；当前值不在三档自动落到自定义。
- **自定义详情**（仅选自定义时展开）：保留时长自由配置 + 扫描间隔配置，各是一个数字输入框 + 单位分段（天/小时），天单位限整数（换算自动取整，不留小数）。底部「取消 / 确认」：确认键仅在有改动且输入有效时可用，**点确认才提交** `idleHours` 与 `sweepHours`，期间显示「保存中…」、落定显示「已保存」；取消丢弃未保存修改、回弹到已保存值。详情用进入时捕获的基准值算改动，预设落定不引起按钮抖动。扫描间隔默认 1天（24小时）。
- 关闭自动清理后，保留时长与自定义详情控件全部禁用灰掉。

机制：host 半边把 `autoCleanup`/`idleHours`/`sweepHours` 标了 `.volatile()`，dsh-settings 据此自动派生配置描述符（无需 host 注册）；客户端读 `ctx.configForms.get('dsh-scratch-space')` 快照渲染，提交调 `form.set`（内建 revision 围栏，冲突自动重读回弹），写回 profile cordis patch 并原地更新插件配置引用——每轮 sweep 读活值，不重启条目、不掉工具。`root` 是结构性改动，不进表单。

客户端是手写的 lazy-CJS factory（`window.__ModuleLoader__.load`，React.createElement），**无打包器、无新增运行时依赖**；React 与原生组件（`@deepseek-ai/dsh-client-ui-primitives` 的 Switch/SegmentedControl/Button）由 web shell 提供。源文件 `src/client.js` 在 build 时原样拷到 `lib/client.js`。

`sweepHours` 的改动在"下一个扫描周期"生效：定时器自排程，每轮结束按当时间隔排下一次，已挂起的那次按旧间隔走完。

## 工作机制

- **创建**：插件启动时只建根目录和根身份文件；会话目录在会话创建或第一次解析 `$DSH_WORK` 时创建，内含记录会话归属的身份文件，同时向沙箱策略注册该目录的可写授权（授权是运行期的，会话恢复/分叉后自动重新注册）。
- **命名**：目录名是会话 id 的 SHA-256 前 12 位 hex，短且确定；完整 id 存在身份文件里供审计。名字被外来条目占用时自动改用更长的 hash 前缀（16/24/32/64 位），绝不共享目录。v0.1 的 `session-<id>` 旧目录仍被识别，随空闲清理自然退场。
- **清理节奏**：启动后约 1 秒扫一次，之后每 `sweepHours` 小时一次（自排程定时器，每轮读活值）；同一时刻只有一个扫描在跑。
- **变更豁免**：`idleHours` 一变，接下来 5 分钟内扫描只记录不删除，给浏览预设或刚改短保留时长留反悔窗口；窗口过后按新阈值正常清理。
- **清理判定**：只看根的直接子目录；会话活跃、有终端占用、有 keep 文件、子树里最新写入不足 `idleHours` 的，一律保留。时间戳在未来的文件视为活跃（时钟跳变保护）。
- **删除前复核**：重新核对目录身份、归属文件、路径仍在根内、会话仍不活跃，任何一项变了就放弃删除。删除失败只影响该目录，其余继续。
- **fail closed**：根目录是 symlink、权限宽于 0700、属主不对、身份文件缺失或损坏、目录被替换——全部只报告不删除。根被另一个活进程持有时，清理降级为只报告。插件永远不删根本身。
- **删除复核（全平台一致）**：每次删除前重查 lstat（目录、非 symlink、dev/ino 未变）、owner marker（token/sessionId/dirName 全等）、realpath 后仍是根的直接子目录且名字未变、根 marker token、会话仍不活跃、keep 仍在，任一变化即放弃。这套身份/路径闸不依赖 posix 权限位，Windows 上同样生效；跨平台放宽的只是根级权限预检，删除闸一律不降。
- **预算**：单个目录和整次扫描都有节点数与时间上限，超了就跳过并标记 deferred，不阻塞宿主。
- **日志**：每次扫描输出一行摘要（扫描数、候选数、删除数、跳过原因、耗时）；失败只 warn，不让插件加载失败。

## 实测

- 154 项自动化测试全过（单元 + 真实组合 + 客户端冒烟），host 逻辑覆盖率 94.6% 行 / 89.5% 分支。组合测试含设置页活值生效（volatile 保存后下一轮 sweep 行为改变、不重启）、kept 列表查询与变更豁免；客户端冒烟测试验证 factory 格式、服务接线、乐观开关、防抖预设、自定义确认/取消与整数天换算。
- 组合测试用真实宿主服务 + 真实 bwrap 沙箱 bash 执行器（无模型调用）验证：两次 bash 读写同一 `$DSH_WORK`、越界写被沙箱拒绝、read-only 会话不注入变量、会话中途安装下一轮可见、卸载后定时器停止、根被删/权限放宽/所有权转移等生命周期分支。
- 隔离 profile 冷启动冒烟通过：bundle 正确挂载、根目录 0700 初始化、web 服务正常启动。
- 已在真实会话中验证模型驱动调用：bash 注入 `$DSH_WORK` 并跨命令读写、`workdir_status` 正常返回；长期日常使用的反馈仍在收集。

## 已知边界

- 清理支持 Linux、macOS、Windows。Windows 无 posix 权限位，根级权限/属主预检按 dsh-spill-local 范式跳过，安全靠用户目录隔离 + 每次删除的身份/路径复核（realpath containment、dev/ino、symlink、marker，全平台一致，见下）。macOS/Windows 无 `/proc`，pid 复用保护较弱。Windows/macOS 目前为平台 mock 单测覆盖，真机验证待补。
- `$DSH_WORK` 注入一次性 bash/pwsh 调用；持久终端会话不经过该注入机制，终端里没有这个变量。run_code 的 Node 进程环境也不含该变量（shellEnv 只进 shell），需要绝对路径时先 `echo "$DSH_WORK"` 或调 `workdir_status`。
- 不做 `TMPDIR` 重定向、配额、回收站、跨 profile 共享、按任务工作区。设置页是手写客户端 factory（零打包器零新依赖）；keep 状态靠 `workdir_status` 查询，不做常驻呈现面板。
- 同一 profile 的根按单进程假设设计；检测到其他活进程时降级为只报告。
- 与其他 scratch 类插件（如使用 `DSH_SCRATCH` 的 dsh-scratch-vault）二选一，不要同时启用。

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
pnpm run build          # tsc → lib/ + 拷贝手写 src/client.js → lib/client.js
pnpm run typecheck      # src + tests
pnpm test               # vitest：单元 + 真实组合
pnpm run test:coverage  # 覆盖率门禁 90/85/90/90
```

源码在 `src/`（host 为 TS，`client.js` 为手写浏览器 factory），测试在 `tests/`（unit 为 fake Context + 真实临时目录，composition 为真实宿主服务组合，client 为 factory 冒烟）。设计文档在 `plans/`（gitignored）。

## 兼容

- 开发并验证于 DSH `0.2.2-rc.5`（`dsh.verifiedWith`）；按会话注册可写授权需要该版本起的 `sandboxPolicy.registerWritableRoot`。
- `engines.dsh`：`>=0.2.2-rc.5 <0.2.3-0`。
- 运行时零自有依赖，宿主包全部走 peerDependencies；客户端 React/dsh-client-ui-settings/dsh-settings 为可选 peer（web shell 提供），手写 factory 无打包器。

## License

木兰宽松许可证 第2版（MulanPSL-2.0），全文见 [LICENSE](LICENSE)。
