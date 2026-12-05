// Claude 通道：调 Claude 桌面版自带的 Claude Code 可执行文件（无 UI、无点击）。
// 地址取自桌面版自己的网关配置，所以它和你在桌面版里用的是同一条线路。
import { run, failureKind } from '../util/proc.mjs';

const OPTIONAL_FLAGS = ['--append-system-prompt'];

export function createClaudeAdapter(cfg) {
  const c = cfg.claude || {};
  // model = 'auto' 表示不点名，让中转/后端自己决定。
  const auto = !c.model || c.model === 'auto';
  const env = {
    ...process.env,
    // 只有配置了端点才覆盖；否则让它用自己登录好的账号。
    ...(c.baseUrl ? { ANTHROPIC_BASE_URL: c.baseUrl, ANTHROPIC_AUTH_TOKEN: c.token || 'sk-bridge' } : {}),
    ...(auto ? {} : {
      ANTHROPIC_MODEL: c.model,
      ANTHROPIC_SMALL_FAST_MODEL: c.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: c.model,
    }),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
  };

  async function invoke({ prompt, system, timeoutMs = 240000, cwd }, useOptional = true) {
    const args = ['-p', prompt, '--output-format', 'text'];
    if (!auto) args.push('--model', c.model);
    if (useOptional && system) args.push('--append-system-prompt', system);
    return run(c.exe, args, { env, timeoutMs, cwd });
  }

  return {
    id: 'claude',
    label: 'Claude',
    channel: `claude.exe -p → ${c.baseUrl || 'own account'} (${auto ? 'auto' : c.model})`,
    async available() {
      if (!c.exe) return '找不到 claude.exe（Claude 桌面版没装或路径变了）';
      return true;
    },
    async ask(req) {
      let r = await invoke(req);
      // 旧版/被改过的 CLI 可能不认某些可选参数：去掉再试一次。
      if (r.code !== 0 && /unknown option|unrecognized|不支持的选项/i.test(r.stderr || '')) {
        r = await invoke(req, false);
      }
      const out = (r.stdout || '').trim();
      const errText = `${out}\n${r.stderr || ''}`;
      const kind = failureKind(r);
      if (kind === 'TIMEOUT') {
        const e = new Error(`Claude 超时（${Math.round(r.ms / 1000)}s）`);
        e.code = 'TIMEOUT';
        throw e;
      }
      if (kind === 'RATE_LIMIT') {
        const e = new Error(`Claude 被上游限流：${errText.slice(0, 300)}`);
        e.code = 'RATE_LIMIT';
        e.retryAfterMs = 30000;
        throw e;
      }
      if (!out) {
        const e = new Error(`Claude 没有返回内容（exit=${r.code}）：${(r.stderr || '').slice(0, 300)}`);
        e.code = 'UNAVAILABLE';
        throw e;
      }
      return { text: out, ms: r.ms, raw: r };
    },
  };
}
