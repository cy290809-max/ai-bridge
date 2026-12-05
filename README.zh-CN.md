# ai-bridge（AI 中转站）

[English](README.md) · **中文**

把本机上的几个 AI 命令行接成一条流水线：**让它们互相辩论、互相挑错，或者一个干活一个审查，循环到双方都认可为止。**

不用你在旁边手动复制粘贴传话，也不用把三个 App 的窗口并排摆着看。

![深色界面](docs/screenshot-dark.png)

<sub>左：选模式、选谁参与、写问题；右：实时日志 / 全程对话 / 结论·成品 / 原始消息。界面右上角可切换中文 / English。</sub>

## 两种用法

**互相对论（debate）**

两个 AI 就同一个问题各自表态，然后从第二轮起互相看对方的上一轮答复、挑错、改进，直到*双方都标 `AGREE`*，再由第三个 AI（或任意一方）把两份答案合并成一份结论。没谈拢也不会假装谈拢——结论里会单列「双方仍未谈拢的分歧」。

**分工协作（review）**

一个写（writer），另一个审（reviewer）。审查方只回 `裁决：PASS` 或 `裁决：CHANGES`，附必须修的问题；有 CHANGES 就打回去重写，直到 PASS 或用完轮数。产出是**真文件**（写进 `--workdir`），不是聊天记录。

```
$ node src/cli.mjs review --task "写一个零依赖的 Node 脚本 tools/net-alive.mjs，探测一批 URL 是否可达" --writer claude --reviewer codex --loops 3
[第 1 轮 · Claude 写] 51.0s  › 写入 net-alive.mjs (2394 字符)
[第 1 轮 · ChatGPT (Codex) 审] 105.8s
  ✅ 审查通过（第 1 轮）
```

## 它怎么做的

不碰任何 App 的私有协议，只调用它们各自**已经能用**的命令行：

| 通道 | 调用方式 | 说明 |
| --- | --- | --- |
| `claude` | `claude -p "<prompt>"` | Claude Code CLI，`-p` 一次性模式 |
| `codex` | `codex exec "<prompt>"` | OpenAI Codex CLI |
| `dsh` | `dsh headless "<prompt>"` | DeepSeek Harness 无头模式 |
| `mock` | 进程内 | 离线演示用，不花额度 |

每个通道是一个适配器，接口就四个东西：`available()`、`ask()`、`label`、`channel`。想接别的 CLI，照 `src/adapters/claude.mjs` 抄 40 行即可。

**为什么读进程输出要用临时文件而不是管道。** Windows 上 `spawn(cmd, { stdio: 'pipe' })` 在受限环境里会直接 `EPERM`（沙箱不允许开命名管道），`.cmd` 文件直接 spawn 又会 `EINVAL`。所以 `src/util/proc.mjs` 用临时文件当 stdin/stdout/stderr，并把 `.cmd/.bat` 包进 `cmd.exe /d /s /c "…"`。这是让桥在真实 Windows 机器上跑起来的关键一行。

**失败怎么分类。** 各个 CLI 的退出码毫无规律，而且模型的**正文里**经常出现「429」「rate limit」这类词。只看退出码会把好答案丢掉，只看关键字会把好答案误判成限流。`failureKind()` 的判据是：*有正文、又不像错误信封 → 就是正常答案*；只有出现 `"type":"error"`、`API Error`、`Reaches Maximum Limit` 这类信封、并且没有正文时，才算 `RATE_LIMIT`；空输出 + 非零退出 = `UNAVAILABLE`。只有 `TIMEOUT` / `RATE_LIMIT` 会重试（指数退避 + 抖动）。

**怎么算「谈拢了」。** 双方都明确标了 `AGREE` 才算。措辞相似度（Jaccard）只写进记录供诊断，不作为判据——否则两个 AI 说同一件事但一详一略时永远收敛不了，这是实测踩出来的。

## 快速开始

要求：Node.js ≥ 20，Windows 10/11（Linux/macOS 也能跑，`proc.mjs` 有 fallback）。

```bash
# 1. 体检：看三个通道能不能用
node src/cli.mjs doctor --probe --refresh

# 2. 不花额度，先看全流程长什么样
node src/cli.mjs demo

# 3. 证明"真的是互相传话"而不是各自自说自话：
#    A 抽一个随机码 → 只凭 A 的原文让 B 复述 → C 核对
node src/cli.mjs verify

# 4. 真跑
node src/cli.mjs debate "4GB 内存无独显的老笔记本，本地跑小模型选 llama.cpp 还是 ollama"
node src/cli.mjs review --task "写一个时钟脚本" --writer claude --reviewer codex

# 5. 打开面板（网页 + 桌面 App 同一个页面）
node src/cli.mjs ui
```

## 模型

三层，优先级从低到高：

1. **三个应用原本用什么就用什么。** 什么都不配时，桥不传任何模型名：Claude Code 用它登录账号的默认模型，Codex 用 `~/.codex/config.toml` 里写的，DSH 用它自己的默认。你不碰这块，跑的就是这个。
2. **`bridge.config.json` 里的 `model`。** 给某条通道钉一个模型，之后每次都用它。
3. **单次覆盖。** 命令行 `--model claude=<名字>,codex=<名字>`，或面板上的下拉框。`auto` 表示「不点名」，即退回第 1 层。

```bash
node src/cli.mjs debate "三个人的小团队要不要上 monorepo" --model claude=auto,codex=auto
node src/cli.mjs review --task "写一个端口扫描器" --model reviewer=某个模型名
```

面板上是三个下拉（分工模式两个）：*跟随配置*、*auto*、你的端点真正报出来的模型，以及端点什么都不报时的*自定义…*。**统一**按钮把其中一个选择套到其余通道——三条通道指向同一个中转时很省事。

**三个应用之间不会同步模型**，桥也做不到：它们是各自独立的进程、各自的配置文件、各自的 provider，某个 Claude 模型名对 Codex 没有意义。同步的是**这一次运行**：桥决定这次每条通道用哪个模型，在命令行里显式传过去，记进 transcript。真要让三条都用一个模型，那是在桥这一层做的决定（统一按钮，或配置里同一个 `model`），不是应用层的。

`doctor` 会把两边都打出来——你配的是什么、端点报的是什么——这样名字过时了会直接看见，而不是被悄悄忽略。
## 配置

首次 `doctor` 会自动探测三台客户端在本机的位置，结果写进 `bridge.config.json`（该文件已在 `.gitignore` 里）：

```jsonc
{
  "claude": { "exe": "...\\claude.exe", "model": "auto", "baseUrl": "https://your-endpoint.example/anthropic", "token": "sk-..." },
  "codex":  { "exe": "...\\codex.exe",  "model": "auto", "baseUrl": "https://your-endpoint.example/v1", "token": "..." },
  "dsh":    { "cmd": "...\\dsh.cmd" },
  "defaults": { "debateRounds": 4, "reviewLoops": 3 }
}
```

`baseUrl` 指向哪，桥就把哪个模型当作这条通道。你可以指向本机的任意 OpenAI/Anthropic 兼容中转，也可以直接填云厂商地址——桥不绑定任何一家。**想让三条通道真正是三个不同的模型，就得让它们指向三个不同的后端**；如果三个 App 恰好共用同一个免费中转，那"三个 AI 讨论"其实是同一个模型在自言自语，`doctor` 会把这一点如实标出来：

```
【可用模型】
  claude  endpoint advertises no model list; using the one from config
  codex   ⚠ configured some-model, endpoint offers: other-model
  ⚠ 几条通道指向同一个中转/同一个模型——这样"三个 AI 讨论"其实是同一个模型在自言自语。
```

`dsh` 通道使用独立的 `DSH_HOME`（`.dsh-home/`）和一份 overlay patch，不会动你 `~/.dsh` 里的任何配置。

## 桌面 App

`desktop/` 里是一个 WinForms + WebView2 的壳：双击就起服务、开窗口，没有地址栏、没有标签页。

**不想自己编译**：直接下 [Releases](https://github.com/cy290809-max/ai-bridge/releases/latest) 里的 `ai-bridge-desktop-*.zip`（约 280KB，含编译好的 `ai-bridge.exe` 和 WebView2 运行时 DLL），解到源码目录双击即可。它只是外壳，底层仍要按上面「快速开始」把源码跑通。

自己编译：

```powershell
# 拉 WebView2 的 DLL（从 NuGet 取，不联网装运行时）+ 用系统自带 csc 编译
powershell -ExecutionPolicy Bypass -File desktop/build.ps1
```

> 为什么不用 Edge 的 `--app=` 模式：由非浏览器进程拉起时渲染进程常常起不来（窗口空白、标题停在 URL）；加 `--disable-gpu-sandbox` 能修好，但会顶出一条"不受支持的命令行标志"警告条。WebView2 是同一套内核、自带运行时，没有这些问题。

界面细节：毛玻璃面板、极光背景 + 会闪会躲鼠标的粒子层、通道健康灯、历史搜索与筛选、问题模板、`Ctrl+Enter` 开跑 / `Esc` 停、完成后复制·下载·打开产物目录、关掉窗口再开能接回正在跑的任务。

![浅色界面](docs/screenshot-light.png)

## 目录

```
src/cli.mjs              命令入口：doctor / debate / review / verify / chat / demo / ui
src/config.mjs           探测三台客户端 + 读写 bridge.config.json
src/adapters/*.mjs       每个通道一个适配器
src/flows/*.mjs          两种协作流程（提示词、裁决解析、收敛判定）
src/util/proc.mjs        子进程执行（临时文件当 stdio）+ 失败分类 + 重试
src/server.mjs           零依赖 HTTP + SSE 面板后端
src/ui.html              面板前端（单文件，无构建）
desktop/App.cs           WebView2 桌面壳
runs/<时间戳>/           每次运行的 transcript.md / result.md / messages.jsonl
```

## 已知限制

- 只支持一次性的 `-p` / `exec` / `headless` 调用，不是常驻会话；上下文靠每轮重发（所以提示词里必须自带背景）。
- DSH 的 headless 冷启动要 25–45 秒（整台 harness 起一遍），适合当"合并/裁判"，不适合进辩论主循环。
- 上游限流是常态。桥会重试并退避，但**一个 3 轮辩论真跑下来 3–6 分钟**是正常范围。
- 内置提示词与 CLI 输出目前是中文（模型答什么语言取决于提示词）。界面右上角可切到 English。
- 桌面壳只在 Windows 上验证过；Linux/macOS 用 `node src/cli.mjs ui` + 浏览器即可。

## 网络提示

`github.com` 在国内有时会解析到一个连不上的 IP。`git clone` 卡住时可以指定一个能连的地址（换成你 ping 得通的那个）：

```bash
git -c http.curloptResolve=github.com:443:140.82.113.3 clone https://github.com/cy290809-max/ai-bridge.git
```

同理，`push` 也可以用这个参数。长期生效就写进仓库配置：`git config http.curloptResolve github.com:443:140.82.113.3`。

## 许可

MIT，见 [LICENSE](LICENSE)。
