# @kirkchinese/dsh-capability-catalog

DeepSeek Harness 的统一能力目录：一份紧凑索引加三个固定工具，按需提供 MCP 工具与 skill。

Lazy capability catalog for DeepSeek Harness: one compact index plus three fixed tools serve MCP tools and skills on demand, instead of every schema on every request.

## 模型看到什么

- 系统提示词中的 `## Capability catalog` 段：每个来源的能力族、数量和代表名称；skill 列出名称与短描述。
- 固定工具：

| 工具 | 作用 |
| --- | --- |
| `capability_search` | 关键词检索（BM25，拆分 snake_case），或用 `family` 浏览一族；可按 `source`、`kind` 过滤 |
| `capability_describe` | 完整说明与参数。schema 不超过 `schemaInlineMaxBytes` 时原样返回，否则返回紧凑签名，折叠处标出 JSON Pointer，用 `path` 展开。带判别字段的多分支参数（oneOf/anyOf）每个分支一行，列出判别值与字段 |
| `capability_call` | 用原始 schema 校验参数（错误带字段路径），再调用 MCP |
| `skill`（接管时） | 按名称加载 skill，输出与原生 `skill` 工具一致 |

未开启原生激活时，工具列表在会话中不变；索引只随目录内容变化，同一配置下逐字节稳定。

## 原生激活（`activation`）

模型用 `capability_describe` 查看过的 MCP 工具，会在**当前会话**里同时注册为普通工具 `mcp__<server>__<tool>`（与 DSH 官方 MCP 客户端同名规则），下一步起模型直接按精确 schema 调用；执行仍经过本插件的开关、参数校验和按需启动。DSH 会把新工具记为 `tool-addition`：声明了 `toolUpdate` 的模型（内置的 `deepseek-flash`）把它作为延迟声明加 `tool_addition` 追加在历史之后，前缀缓存不断；未声明的模型（如 `deepseek-v4-pro`）每激活一次，前缀缓存失效一次。

| `mode` | 行为 |
| --- | --- |
| `off`（默认） | 不激活，只用三个固定工具 |
| `auto` | 只在当前模型声明了 `toolUpdate` 时激活（推荐） |
| `native` | 所有模型都激活 |

- `maxActive`（默认 32）：每个会话最多同时持有的原生工具数。
- `maxSchemaBytes`（默认 0，不限）：超过此大小的 schema 继续走 `capability_call`。激活一个大 schema 的代价是它进入上下文：REA 最大的 `compare_web_captures`（约 160 KB）首次约 4.9 万输入 token，之后走缓存。
- 会话或全局关掉某服务器、或插件总开关关闭时，已激活的工具随即注销。
- 主机重启、插件更新后，按会话最近一次请求的工具列表恢复激活，DSH 不会记录移除，缓存不断。
- 「能力」弹窗列出本会话已加载的原生工具，可单个或全部释放。

实测（DSH 0.2.2-rc.3，DeepSeek 官方 API，`deepseek-flash`，同一 REA 任务）：激活后 25 KB 的 `inspect_analysis_view` 被直接调用 9 次、无需逐分支展开，总步数由约 25 降到 12。

## 配置

```yaml
- id: capability-catalog
  config:
    enabled: true                 # 总开关
    mcp:
      - name: rea                 # 条目 id 形如 mcp:rea/<tool>
        enabled: true
        title: REA reverse engineering
        description: 索引中显示的一两句话；默认取服务器 instructions
        transport: stdio          # 或 streamable-http（配 url、headers）
        command: rea
        args: [mcp]
        env: {}                   # 叠加在已清洗凭据的父进程环境之上
        allowTools: []            # 通配符白名单，空表示全部
        denyTools: []             # 通配符黑名单，优先于白名单
        families:                 # 人工能力族；未匹配的按名称自动分组，服务器在 _meta 中声明的 family 也会被采用
          - name: javascript
            description: JS/Electron 应用
            match: ['*javascript*', '*electron*']
        idleDisconnectMs: 300000  # 空闲断开
        callTimeoutMs: 600000
        discoveryTimeoutMs: 60000
        catalogTtlMs: 86400000    # 缓存超过此时长后后台刷新
    skills:
      enabled: true
      takeOverCatalog: true       # 用索引替换原生 skill 目录
      indexMode: brief            # brief：名称 + 短描述；names：只列名称
      briefChars: 80
      families: []
      allow: []
      deny: []
      extraDirs: ['~/.claude/skills']                      # 原生目录之外再索引的目录
      extraProjectDirs: ['.dsh/skills', '.claude/skills', '.agents/skills']   # 相对每个会话工作目录
      extraRescanMs: 2000         # 扫描节流；新技能下一步即进索引
    toolNames: { search: capability_search, describe: capability_describe, call: capability_call }
    limits: { searchLimit: 8, maxSearchLimit: 60, schemaInlineMaxBytes: 6000, describeMaxChars: 14000, callResultMaxChars: 120000 }
    cacheDir: ''                  # 默认 $DSH_HOME/capability-catalog
    discover:                     # 自动发现，见下文
      enabled: true
      files: ['{dshHome}/mcp.json', '{home}/.claude.json', '{home}/.cursor/mcp.json']
      include: []
      deny: []
      rescanMs: 30000
    activation:                   # 原生激活，见上文
      mode: off                   # off / auto / native
      maxActive: 32
      maxSchemaBytes: 0           # 0 表示不限
```

覆盖这一行时会替换整个 `config`，请写全自己要保留的字段。

其他包添加服务器而不覆盖主配置：

```yaml
- insert:
    - id: capability-catalog-github
      name: '@kirkchinese/dsh-capability-catalog/server'
      config: { name: github, command: npx, args: ['-y', '@modelcontextprotocol/server-github'] }
```

## 自动发现

两件事不用再手写配置：

- **MCP 服务器**：按 `discover.files` 读其他 MCP 客户端已有的配置，取出其中的 `mcpServers` 映射并登记。Claude Code、Cursor 和 Claude Desktop 都是这个格式，所以同一个服务器不必配第二遍。路径可用 `~`、`{home}`、`{dshHome}`、`{cwd}`；文件不存在不算错误，读不懂或格式不合法的条目会写进日志。文件里删掉的服务器会随下一次扫描下线。
- **skill**：`skills.extraDirs` 与 `extraProjectDirs` 里的 `<目录>/<技能>/SKILL.md` 会被索引并可加载，`~/.claude/skills` 默认在内。同名时原生目录优先，所以原生技能的行为不变。

优先级与安全：显式 `mcp` 条目、以及别的包通过 `/server` 行注册的服务器，永远赢过自动发现；`discover.include` / `deny` 按名称通配过滤。发现只读 `files` 里列出的文件，不会去扫工作目录下的 `.mcp.json`——那个文件属于仓库，自动启动其中的命令等于让任意仓库执行代码。要接项目级服务器，请显式写一条 `mcp`。

## 开关与设置界面

- 全局：「插件」页本插件（或整合包）详情中的设置卡片。
- 会话：输入框左侧「能力」按钮，每项「默认 / 开 / 关」。
- 生效顺序：会话 > 全局 > 配置（`mcp[].enabled`，skill 默认开启）。全局关闭的服务器断开且不在启动时运行，也不进其他会话的索引；某会话单独设为「开」时，只为该会话按需发现和启动。会话关闭只对该会话隐藏。
- 状态文件：`cacheDir/toggles.json`，最多保留最近 500 个会话的覆盖。插件只在启动时读取它，请通过界面修改；直接编辑文件需重启 DSH。
- 界面在窗口重新获得焦点、弹窗每次打开时重新读取状态，因此其他浏览器或主机重启后的变化会被拾取。

## 行为细节

- **缓存：** 工具清单写入 `cacheDir/mcp-<name>.json`，键为命令、参数、环境、URL 的哈希。有缓存时启动不连接服务器；启动时的首次发现结束后立即断开。
- **连接：** 检索与说明只读缓存，只有 `capability_call` 会连接服务器；空闲 `idleDisconnectMs` 后断开；插件卸载或关闭时立即断开。
- **skill 接管：** 为每个 agent 注册同名的作用域 `skill` 工具，并在这些 agent 的每一步里去掉原生目录消息（DSH 0.3 起，原生插件不再因工具被遮蔽而停发目录）；`/name` 手势由原生插件继续处理。
- **安全：** 子进程环境沿用 DSH 的凭据清洗；本插件不提升任何权限。`capability_call` 是普通工具，照常经过 DSH 的审批流程，但审批粒度是这一个工具名；开启原生激活后，激活的工具按各自的 `mcp__<server>__<tool>` 名称审批。

## 已知限制

- 中文查询与英文工具描述之间没有语义匹配；索引用英文族名，模型通常用英文检索。
- 多一步检索与说明；对每轮都要用到的少数工具，直接注册更简单。
- MCP 结果中的图片、音频以文字占位，不进入模型上下文。
- 自动发现只读 `discover.files` 列出的文件，不读工作目录下的 `.mcp.json`；项目级服务器请显式配置。`~/.claude.json` 里按项目分组（`projects.<path>.mcpServers`）的服务器也不在发现范围内。
- 使用 `sse` 传输的服务器不支持，扫描时会记一条说明并跳过。
- 原生激活由 describe 触发；模型凭名称猜测未 describe 过的 `mcp__…` 工具会得到「未知工具」，再按索引走检索。
- 工具结果中的 `tool_reference`（一次检索直接激活）仍需 DSH 适配器支持，见仓库 `docs/upstream/`。
