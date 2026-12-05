// DSH 通道：用 dsh 自带的 headless 入口（一次性任务：给了活就干完打印结果再退出）。
// 关键点：它自己的账号通道额度是 0，所以把 llm-deepseek 指到本机 Anthropic 兼容中转上。
import { existsSync, mkdirSync, writeFileSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { run, failureKind } from '../util/proc.mjs';

const KEY_ENV = 'BRIDGE_DSH_KEY';

function copyCredentials(srcHome, dstHome) {
  // headless 需要一份凭证存储；从真实 .dsh 复制（只读操作，不改原文件）。
  const names = ['.credentials.yaml'];
  for (const n of names) {
    const src = join(srcHome, n);
    const dst = join(dstHome, n);
    if (existsSync(src) && !existsSync(dst)) {
      try { copyFileSync(src, dst); } catch { /* 没有就算了，凭据用环境变量给 */ }
    }
  }
}

function ensureHome(c, cfg) {
  const home = c.home;
  if (!existsSync(home)) mkdirSync(home, { recursive: true });
  // DSH 自己在 cwd 上做沙箱授权；给它一个自己完全掌控的目录，
  // 避免它去改工作区 ACL（在 Windows 上会因为缺 WRITE_DAC 直接失败）。
  const cwd = join(home, 'cwd');
  if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
  copyCredentials(join(homedir(), '.dsh'), home);
  const overlay = join(home, 'bridge.patch.yml');
  // 只有当用户给了一个上游端点时才改写 provider；否则完全用它自己的账号和默认模型。
  const baseURL = (cfg.claude && cfg.claude.baseUrl) || '';
  const model = (c.model && c.model !== 'auto' && c.model) || '';
  const lines = ['# 由 ai-bridge 生成'];
  if (baseURL) {
    lines.push(
      '# 把 DSH 的模型请求指到指定的兼容端点，绕开它自己的账号额度',
      '- id: llm-deepseek',
      '  config:',
      `    baseURL: ${baseURL}`,
      `    apiKeyEnv: ${KEY_ENV}`,
      '    reasoningEffort: off',
      '- id: agent-default-model',
      '  config:',
      '    provider: deepseek-official',
      ...(model ? [`    model: ${model}`] : []),
    );
  } else if (model) {
    lines.push('- id: agent-default-model', '  config:', `    model: ${model}`);
  }
  lines.push('');
  const text = lines.join('\n');
  writeFileSync(overlay, text, 'utf8');
  return { home, overlay };
}

/** headless 的 stdout 可能混着日志；取最后一段像答案的内容。 */
export function extractDshAnswer(stdout) {
  let text = String(stdout || '');
  // 去掉 ANSI
  text = text.replace(/\u001b\[[0-9;]*m/g, '');
  const lines = text.split(/\r?\n/);
  const noisy = /^(dsh: |\[llm-|warning:|Loaded |正在|Starting )/i;
  const kept = lines.filter((l) => !noisy.test(l.trim()));
  const joined = kept.join('\n').trim();
  return joined || text.trim();
}

export function createDshAdapter(cfg) {
  const c = cfg.dsh || {};

  return {
    id: 'dsh',
    label: 'DeepSeek Harness',
    channel: `dsh --profile headless → ${(cfg.claude && cfg.claude.baseUrl) ? 'upstream relay' : 'own account'} (${(c.model && c.model !== 'auto' ? c.model : 'auto')})`,
    async available() {
      const useJs = Boolean(c.binJs) && existsSync(c.binJs);
      if (!useJs && !(c.cmd && existsSync(c.cmd))) {
        return '找不到 dsh 入口（DeepSeek Harness 没装，或装完路径变了——跑 doctor --refresh 重新探测）';
      }
      return true;
    },
    async ask({ prompt, timeoutMs = 300000, cwd }) {
      const useJs = Boolean(c.binJs) && existsSync(c.binJs);
      if (!useJs && !(c.cmd && existsSync(c.cmd))) {
        const e = new Error('找不到 dsh 入口（跑 doctor --refresh 重新探测）');
        e.code = 'UNAVAILABLE';
        throw e;
      }
      const { home, overlay } = ensureHome(c, cfg);
      // headless 从 argv 取 prompt，没有 argv 解析器，所以整段提示词就是一个参数。
      // 直接 node <bin.js> 起，不经过 cmd.exe——避免引号被 shell 再解释一遍（prompt 里有 " 就会截断）。
      // 代价是受 Windows 命令行长度限制，超长要截（下面留了安全余量）。
      // 走 JS 入口时受 Windows 命令行长度限制（32767）；走 cmd.exe 时只有 8191，要留余量。
      const MAX = useJs ? 26000 : 7000;
      const safePrompt = prompt.length > MAX ? `${prompt.slice(0, MAX)}\n…（提示词过长，尾部已截断）` : prompt;
      const cmd = useJs ? c.node || process.execPath : c.cmd;
      const args = useJs
        ? [c.binJs, '--profile', c.profile || 'headless', '--patch', overlay, safePrompt]
        : ['--profile', c.profile || 'headless', '--patch', overlay, safePrompt];
      const r = await run(cmd, args, {
        timeoutMs,
        cwd: join(home, 'cwd'),
        env: { ...process.env, DSH_HOME: home, [KEY_ENV]: 'sk-local-shim' },
      });
      const text = extractDshAnswer(r.stdout);
      const all = `${r.stdout}\n${r.stderr}`;
      const kind = failureKind(r);
      if (kind === 'TIMEOUT') {
        const e = new Error(`DSH 超时（${Math.round(r.ms / 1000)}s）`);
        e.code = 'TIMEOUT';
        throw e;
      }
      if (kind === 'RATE_LIMIT') {
        const e = new Error(`DSH 被上游限流：${all.slice(0, 300)}`);
        e.code = 'RATE_LIMIT';
        e.retryAfterMs = 30000;
        throw e;
      }
      if (!text) {
        const e = new Error(`DSH 没有返回内容（exit=${r.code}）：${all.slice(0, 500)}`);
        e.code = 'UNAVAILABLE';
        throw e;
      }
      return { text, ms: r.ms, raw: r };
    },
  };
}
