# Super-agent 插件架构与开发指南

> 首版兼容目标：**Pi 原生插件**。借鉴 DeepSeek Harness 的组合、生命周期与能力管理，但不直接兼容 DSH/Cordis 插件或 bundle。

## 1. 运行时边界

```text
admin 安装精确来源 → staging 校验 → 不可变版本目录 + SQLite 注册表
                                      │ enabled/order/revision
                                      ▼
                         全局 PluginSnapshot（每轮一致）
                                      │
                NodeSessionRunner / agent-runtime 子进程
                                      │
        DefaultResourceLoader 关闭自动发现，只读批准绝对路径
                                      │
        工具/技能/提示词/context.append → 末尾不可替换权限门
```

- Pi 是唯一 Agent 引擎；不会在同一进程里再跑一套 DSH Agent loop。
- SQLite 保存插件 ID、版本、来源、摘要、启停、顺序和 revision。文件安装在 `superagent/plugins/packages/<name-version-digest>/`，更新不原地覆盖。
- 每个会话子进程记录配置 revision。插件启停、排序或更新不会中断当前轮次；空闲或下一 queued run 前，旧子进程退出并按同一 `sessionFile` 恢复新快照。
- 工作区 `.pi/extensions`、全局扩展目录和其他自动来源不会自动获得执行权。只加载注册表中的批准路径。
- 首版只读生命周期和自定义提问可进入 Web/IM；TUI 专属编辑器、快捷键、主题、复杂自定义组件不支持。

## 2. 首版能力表

| 能力 | 支持情况与约束 |
| --- | --- |
| `tools` | 新增 Pi 自定义工具。禁止覆盖宿主工具，插件间重名会在启用前报错；工具仍走参数校验、权限门和 Trace |
| `skills` | 来自批准包的显式 Pi skills 路径 |
| `prompts` | 来自批准包的显式 Pi prompt 路径 |
| `context.append` | 只允许新增插件命名空间的 system section 或 custom message；不得替换完整 system prompt、删消息或改工具声明 |
| Provider / 虚拟模型 | 首版禁止。供应商管理只走“系统设置 → 模型与供应商” |
| 自定义压缩、`context/context_with_system` 有损变换 | 首版禁止，避免与 microcompact、证据回读和主机策略形成多个 owner |
| Agent loop / RunGuard / 权限门替换 | 永久不作为普通插件能力开放，属于产品主干不变量 |
| DSH/Cordis 插件 | 不直接兼容；未来若需要，先做隔离 sidecar 的窄工具适配，不映射其 Session/LLM 内部写入能力 |

manifest 只是协调契约。加载时还会检查真实 `LoadExtensionsResult`：handler、工具、命令、Provider 注册队列和诊断。声明 `tools` 却注册 Provider，仍会被拒绝。

## 3. 安装与管理

系统设置 → 插件：

1. 输入来源并确认安全警告：
   - `npm:@example/pi-tools@1.2.3`（必须精确 SemVer）
   - `git:https://github.com/example/pi-tools#<40位完整commit>`（URL 不得带用户名/密码）
   - `file:/absolute/path/to/package` 或绝对本地目录
2. 安装器在控制面 staging 下载/复制，禁用依赖生命周期脚本，校验 manifest 和内容摘要后原子切换到不可变目录。失败不影响现有版本。
3. 新插件默认停用。审查详情后启用；可排序或卸载。所有写操作仅 admin，并记录 actor 审计。
4. 核心镜像仍保持“服务器零构建、零下载”；**管理员主动安装第三方插件是明确例外**，需要对应 npm/Git 网络可达。

卸载不立即删除安装目录，因为旧 revision 子进程可能仍在执行。后台 GC 只有在证明无引用后才能清理。

## 4. 信任与安全

**受控加载不等于 OS 沙盒。** Pi 扩展是 Node 进程内代码，可能读取会话、文件、auth.json 并访问网络。Bash 的 bubblewrap 不包裹扩展自身。请只安装审查过代码与依赖的包。

- 权限门不可替换且始终最后执行；插件工具不能借 annotation 自动降级为免审批。
- `context.append` 使用 `plugin-<规范化插件ID>-` 前缀，宿主语言、权限和证据策略最后重注。
- 加载失败会阻止该快照的新运行并给出诊断；不会静默只加载半套插件。
- `select/confirm/input/editor` 统一进入 Confirmation Broker，Web 与飞书共享 requestId、超时、取消和幂等裁决。通知进入 Run activity/Trace，IM 不被内部日志刷屏。
- 插件错误带 pluginId/path、event 与 revision 进入诊断；Provider payload、密钥和插件自由文本默认不进入 Trace。

## 5. 最小插件包

`package.json`：

```json
{
  "name": "@example/research-tools",
  "version": "1.0.0",
  "pi": {
    "extensions": ["./index.ts"],
    "skills": ["./skills/research"]
  },
  "spcode": {
    "superagent": {
      "apiVersion": 1,
      "displayName": "Research Tools",
      "description": "只读检索工具和项目研究技能",
      "capabilities": ["tools", "skills"]
    }
  }
}
```

`index.ts`：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "example_echo",
    label: "Echo",
    description: "Return text without changing external state",
    parameters: Type.Object({ text: Type.String() }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: params.text }], details: {} };
    },
  });
}
```

若使用 `context.append`，在 manifest 增加该能力，并在 `before_agent_start` 中只追加 `plugin-example-research-tools-*` section；不要返回 `systemPrompt`。

## 6. 后续高风险路线

- 上下文变换与压缩：采用独占槽位和结构校验，明确 microcompact/pruning owner，不依赖加载顺序“最后覆盖”。
- Provider 插件：控制面模型目录和会话子进程必须加载同一 revision；先支持新增独立 provider ID，内置 Provider 重定向另行独占仲裁。
- DSH 插件：另立 RFC，以真实样本评估隔离 Cordis sidecar；先支持无状态工具，不让 DSH Session/LLM 服务直接改写 Pi 会话。
