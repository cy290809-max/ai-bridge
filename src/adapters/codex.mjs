// ChatGPT 通道：调 Codex（ChatGPT 桌面版）自带的 codex.exe，非交互 exec 模式。
// 用独立的 CODEX_HOME，避免加载桌面版那一堆 MCP / 插件导致每次启动等好几分钟。
import { existsSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { run, failureKind } from '../util/proc.mjs';

function ensureHome(c) {
  const home = c.home;
  if (!existsSync(home)) mkdirSync(home, { recursive: true });
  // Codex 需要 auth.json 才能启动（内容对本地 relay 无所谓，但文件必须在）。
  const authSrc = join(c.srcHome || join(homedir(), '.codex'), 'auth.json');
  const authDst = join(home, 'auth.json');
  if (!existsSync(authDst) && existsSync(authSrc)) {
    try { copyFileSync(authSrc, authDst); } catch { /* 复制失败就让 codex 自己处理 */ }
  }
  const cfgPath = join(home, 'config.toml');
  const auto = !c.model || c.model === 'auto';
  const cfgText = [
    `model_provider = "bridge"`,
    // auto：不写 model，让 provider（中转）自己挑默认模型。
    ...(auto ? [] : [`model = "${c.model}"`]),
    `model_reasoning_effort = "medium"`,
    ``,
    `[model_providers.bridge]`,
    `name = "bridge"`,
    `base_url = "${c.baseUrl}"`,
    `wire_api = "responses"`,
    `requires_openai_auth = false`,
    `experimental_bearer_token = "${c.token || 'dummy'}"`,
    ``,
  ].join('\n');
  writeFileSync(cfgPath, cfgText, 'utf8');
  return home;
}

/** codex exec 的 stdout 是「头信息 + 正文 + tokens used」，把正文抠出来。 */
export function extractCodexAnswer(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === 'codex') { start = i + 1; break; }
  }
  if (start < 0) return String(stdout || '').trim();
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    if (/^tokens used/i.test(lines[i].trim())) { end = i; break; }
  }
  return lines.slice(start, end).join('\n').trim();
}

export function createCodexAdapter(cfg) {
  const c = cfg.codex || {};
  const auto = !c.model || c.model === 'auto';
  // 没配端点 = 原生模式：用用户自己的 ~/.codex（自己的登录/自己的 provider）。
  const native = !c.baseUrl;

  async function invoke({ prompt, system, timeoutMs = 300000, cwd }) {
    const full = system ? `${system}\n\n---\n\n${prompt}` : prompt;
    if (native) {
      const args = ['exec', '--skip-git-repo-check', '-C', cwd || process.cwd()];
      if (!auto) args.push('-m', c.model);
      const home = c.srcHome || join(homedir(), '.codex');
      return run(c.exe, args, { timeoutMs, env: { ...process.env, CODEX_HOME: home }, input: full });
    }
    const home = ensureHome(c);
    return run(
      c.exe,
      ['exec', '--skip-git-repo-check', '-C', cwd || process.cwd()],
      { timeoutMs, env: { ...process.env, CODEX_HOME: home }, input: full },
    );
  }

  return {
    id: 'codex',
    label: 'ChatGPT (Codex)',
    channel: `codex.exe exec → ${c.baseUrl || 'own config'} (${auto ? 'auto' : c.model})`,
    async available() {
      if (!c.exe) return '找不到 codex.exe（ChatGPT 桌面版没装或路径变了）';
      return true;
    },
    async ask(req) {
      const r = await invoke(req);
      const text = extractCodexAnswer(r.stdout);
      const kind = failureKind(r);
      if (kind === 'TIMEOUT') {
        const e = new Error(`Codex 超时（${Math.round(r.ms / 1000)}s）`);
        e.code = 'TIMEOUT';
        throw e;
      }
      if (kind === 'RATE_LIMIT') {
        const e = new Error(`Codex 被上游限流：${(r.stderr || r.stdout).slice(0, 300)}`);
        e.code = 'RATE_LIMIT';
        e.retryAfterMs = 30000;
        throw e;
      }
      if (!text) {
        const e = new Error(`Codex 没有返回内容（exit=${r.code}）：${(r.stderr || '').slice(0, 400)}`);
        e.code = 'UNAVAILABLE';
        throw e;
      }
      return { text, ms: r.ms, raw: r };
    },
  };
}
