# Changelog

## v0.9.5

- 修复在 DSH `0.4.0-alpha.2` 及以上版本无法激活的问题：`timer` 服务改名为 `std:timer` 后，原先声明的 `timer` 注入会一直等待服务。清理定时器使用全局 `setTimeout`，插件不依赖宿主定时器服务，现已移除 `timer` 注入与 `@deepseek-ai/cordis-plugin-timer` 依赖。
- `@deepseek-ai/cordis` peer 放宽至 `<5.0.0-0`、`@deepseek-ai/schemastery` peer 放宽至 `<4.0.0-0` 以覆盖 `0.4.0-rc.1` 随包版本；兼容下限保持 `0.2.2-rc.5`，`dshReleases` 补记 `0.4.0-rc.1`。
- 插件卡片声明本地化标题与描述。

## v0.9.4

- 放宽兼容窗口到 DSH `0.4.0-alpha.1`（`>=0.2.2-rc.5 <0.4.1-0`）：未发现相关破坏性更新，未做实际使用验证。
- 优化设置页说明文案。

## v0.9.3

- 版本窗口放宽到 DSH `0.3.0-alpha.1`：`engines.dsh` 与 dsh 包 peer 改成 `>=0.2.2-rc.5 <0.3.1-0`，cordis、schemastery、cordis-plugin-timer 的 peer 覆盖 0.3.0 所用的预发布版本。基线仍是 0.2.2-rc.5。
- Windows 上自定义 `root` 可用盘符路径（`D:\scratch`）与 UNC 路径（`\\server\share`）；相对路径改为在加载时明确报错，不再被默默解析到当前目录。
- 设置页保留时长分段控件不再随面板变窄被压缩：控件保持自然宽度，选中高亮不再偏到文字右侧；窄屏下整行换行，说明文字不再被挤成一字一行。
- 测试跟随 0.3.0 的拆分：会话经 `ctx.sessionData` 构造并挂载 native tool registry，替换已移除的 `@deepseek-ai/dsh-tool-executor-native`。

## v0.9.2

- 只含 owner marker 的会话目录在扫描时直接回收，不再等待空闲时长。
- `workdir_status` 在扫描不完整时显示已扫描目录数和总目录数。

## v0.9.1

- scratch 提示词压缩为纯常量，只保留行动所需的约定，减少提示词开销。

## v0.9.0

- 清理判定改为依据会话持久化记录的最后活动时间；无记录的目录按创建时间计算。
- 删除改为先移动进隔离区，再分批增量清空并记录台账，避免同步递归删除阻塞事件循环。

## v0.8.1

- fork 提示只保留事实，删除额外指示和操作建议，减少提示词噪音。

## v0.8.0

- 每会话 scratch 路径、read-only 状态和 fork 告知移入 required runtime context。
- 系统提示段保持跨会话稳定，fork 的首个请求不重写继承节点，避免前缀缓存整体失效。

## v0.7.1

- 修复设置页保留时长预设快速切换时的闪回。
- 补充保留时长变更后 5 分钟内只记录、不删除的说明。

## v0.7.0

- 兼容 DSH 0.2.3-alpha 线，同时保留 0.2.2-rc.5 支持。

## v0.6.2

- 当前 git 历史中的基线版本：每会话独立 scratch 目录、hash 命名、按空闲时间清理、`workdir_status` 与设置页。
