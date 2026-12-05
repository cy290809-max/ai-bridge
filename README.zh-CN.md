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

## 换模型

每条通道在 `bridge.config.json` 里有个 `model`，也能**每次运行临时换**，不用改配置：

```bash
# 这次只把 codex 那边换成 SCNet-Max
node src/cli.mjs debate "4GB 老笔记本跑 llama.cpp 还是 ollama" --model codex=SCNet-Max

# 交给中转自己决定（这时不传任何模型名）
node src/cli.mjs review --task "写一个时钟脚本" --model claude=auto,codex=auto
```

`--model <通道>=<模型>` 可以逗号分隔写多条。`auto` 的含义是「不点名」——由各自的 provider 决定用哪个默认模型。面板里就是参与者下面那三个下拉（分工模式是两个）：第一项「跟随配置」、第二项「auto（后端决定）」，后面是这个中转 `/v1/models` 里真报出来的模型。

`doctor` 两边都会报：你配的是什么、中转给的是什么，所以「配的是 `deepseek-flash`、中转只认 `SCNet-Max`」这种不一致会直接显示出来，而不是悄悄用它跑。

模型始终是逐次显式指定，没有哪条通道自己猜。这是故意的：如果一个桥说不清哪段话是哪个模型写的，它就不可审计；两个同一个模型的实例互相辩论，也证明不了任何事。

## 配置

首次 `doctor` 会自动探测三台客户端在本机的位置，结果写进 `bridge.config.json`（该文件已在 `.gitignore` 里）：

```jsonc
{
  "claude": { "exe": "...\\claude.exe", "model": "claude-sonnet-5", "baseUrl": "http://127.0.0.1:18791/anthropic", "token": "sk-..." },
  "codex":  { "exe": "...\\codex.exe",  "model": "gpt-5-codex", "baseUrl": "http://127.0.0.1:18790/v1", "token": "..." },
  "dsh":    { "cmd": "...\\dsh.cmd" },
  "defaults": { "debateRounds": 4, "reviewLoops": 3 }
}
```

`baseUrl` 指向哪，桥就把哪个模型当作这条通道。你可以指向本机的任意 OpenAI/Anthropic 兼容中转，也可以直接填云厂商地址——桥不绑定任何一家。**想让三条通道真正是三个不同的模型，就得让它们指向三个不同的后端**；如果三个 App 恰好共用同一个免费中转，那"三个 AI 讨论"其实是同一个模型在自言自语，`doctor` 会把这一点如实标出来：

```
【可用模型】
  claude  中转没给模型清单，按配置用 claude-sonnet-5
  codex   ⚠ 用 deepseek-flash｜可选：SCNet-Max
  ⚠ 几条通道指向同一个中转/同一个模型——这样"三个 AI 讨论"其实是同一个模型在自言自语。
```

`dsh` 通道使用独立的 `DSH_HOME`（`.dsh-home/`）和一份 overlay patch，不会动你 `~/.dsh` 里的任何配置。

## 桌面 App

`desktop/` 里是一个 WinForms + WebView2 的壳：双击就起服务、开窗口，没有地址栏、没有标签页。

**不想自己编译**：直接下 [Releases](https://github.com/cy290809-max/ai-bridge/releases/latest) 里的 `ai-bridge-desktop-*.zip`（约 280KB，含编译好的 `AI中转站.exe` 和 WebView2 运行时 DLL），解到源码目录双击即可。它只是外壳，底层仍要按上面「快速开始」把源码跑通。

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
