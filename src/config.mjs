// 运行时配置：自动探测三台「AI 客户端」在本机的可编程入口。
// 探测结果写入 bridge.config.json，之后可手工改（比如换成真 API key）。
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_PATH = join(ROOT, 'bridge.config.json');
export const RUNS_DIR = join(ROOT, 'runs');
export const ARTIFACTS_DIR = join(ROOT, 'artifacts');

const LOCAL = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const ROAMING = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
const HOME = homedir();

function pick(...candidates) {
  for (const c of candidates) if (c && existsSync(c)) return c;
  return null;
}

function findFile(rootDir, fileName, maxDepth = 4) {
  if (!rootDir || !existsSync(rootDir)) return null;
  const queue = [[rootDir, 0]];
  while (queue.length) {
    const [dir, depth] = queue.shift();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isFile() && e.name.toLowerCase() === fileName.toLowerCase()) return full;
      if (e.isDirectory() && depth < maxDepth) queue.push([full, depth + 1]);
    }
  }
  return null;
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** 从 Claude 桌面版读取它实际在用的推理网关（3p 部署会把地址写进 configLibrary）。 */
function detectClaude() {
  const exe = findFile(join(LOCAL, 'Claude-3p', 'claude-code'), 'claude.exe', 4)
    || findFile(join(LOCAL, 'Programs'), 'claude.exe', 5);
  const libDir = join(LOCAL, 'Claude-3p', 'configLibrary');
  // 默认什么都不指定：用 Claude 自己的登录/默认端点、默认模型。
  // 只有本机真有网关配置（或设置了环境变量）才覆盖。
  let baseUrl = process.env.ANTHROPIC_BASE_URL || '';
  let model = process.env.ANTHROPIC_MODEL || 'auto';
  if (existsSync(libDir)) {
    for (const name of readdirSync(libDir)) {
      if (!name.endsWith('.json')) continue;
      const cfg = readJson(join(libDir, name));
      if (!cfg) continue;
      if (cfg.inferenceGatewayBaseUrl) baseUrl = cfg.inferenceGatewayBaseUrl;
      const first = Array.isArray(cfg.inferenceModels) ? cfg.inferenceModels[0] : null;
      if (first?.name) model = first.name;
      if (cfg.inferenceProvider === 'gateway') break;
    }
  }
  return {
    exe,
    baseUrl,
    model,
    // 本机 shim 不校验 Bearer；若日后换成真网关，这里改成真 key 即可。
    token: process.env.ANTHROPIC_AUTH_TOKEN || (baseUrl ? 'sk-bridge' : ''),
  };
}

/** Codex（ChatGPT 桌面版）用的是 ~/.codex/config.toml 里的 model_provider。 */
function detectCodex() {
  const exe = findFile(join(LOCAL, 'OpenAI', 'Codex', 'bin'), 'codex.exe', 3);
  const srcHome = join(HOME, '.codex');
  // 默认不指定端点：直接用它自己 config.toml 里的 provider（可能是 ChatGPT 登录，
  // 也可能是用户自己配的中转）。没配 model 就让 provider 决定。
  let model = process.env.CODEX_MODEL || 'auto';
  let baseUrl = process.env.CODEX_BASE_URL || '';
  let token = process.env.CODEX_TOKEN || '';
  const cfgPath = join(srcHome, 'config.toml');
  if (existsSync(cfgPath)) {
    const txt = readFileSync(cfgPath, 'utf8');
    const m = txt.match(/^\s*model\s*=\s*"([^"]+)"/m);
    if (m) model = m[1];
    const b = txt.match(/base_url\s*=\s*"([^"]+)"/);
    if (b) baseUrl = b[1];
    const t = txt.match(/experimental_bearer_token\s*=\s*"([^"]+)"/);
    if (t) token = t[1];
  }
  return { exe, model, baseUrl, token, srcHome, home: join(ROOT, '.codex-home') };
}

/** DSH 命令行：dsh headless 是它自带的一次性任务入口。 */
function detectDsh() {
  const desktop = join(LOCAL, 'Programs', 'DeepSeek Harness');
  const cmd = pick(join(ROAMING, 'npm', 'dsh.cmd'), join(desktop, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
  // 优先直接跑 JS 入口（不经过 cmd.exe）：提示词里的引号不会被 shell 再解释一遍，
  // 而且 cmd.exe 单条命令行只允许 8191 字符，走 shell 会把长提示词截断。
  // 两种部署的入口不同：npm 版是 @deepseek-ai/dsh/lib/bin.js，
  // 桌面版是 resources/app/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js。
  const binJs = pick(
    join(ROAMING, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    join(desktop, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
    join(desktop, 'resources', 'app', 'dsh', 'lib', 'bin.js'),
  );
  // 桌面版入口要用它自带的 node（版本对齐，且不依赖用户 PATH 里的 Node）。
  const node = pick(
    join(desktop, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    join(desktop, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node'),
  ) || process.execPath;
  return { cmd, binJs, node, home: join(ROOT, '.dsh-home'), profile: 'headless' };
}

export function detectAll() {
  const claude = detectClaude();
  const codex = detectCodex();
  const dsh = detectDsh();
  const cfg = {
    updatedAt: new Date().toISOString(),
    claude,
    codex,
    dsh,
    defaults: {
      maxRounds: 4,
      maxLoops: 3,
      timeoutMs: { claude: 240000, codex: 300000, dsh: 300000, mock: 5000 },
      synthAgent: 'claude',
      agents: ['claude', 'codex', 'dsh'],
    },
  };
  return cfg;
}

export function loadConfig({ refresh = false } = {}) {
  if (!refresh && existsSync(CONFIG_PATH)) {
    const cfg = readJson(CONFIG_PATH);
    if (cfg) return cfg;
  }
  const cfg = detectAll();
  ensureDirs();
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return cfg;
}

export function saveConfig(cfg) {
  ensureDirs();
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return cfg;
}

export function ensureDirs() {
  for (const d of [RUNS_DIR, ARTIFACTS_DIR]) {
    if (!existsSync(d)) mkdirSync(d, { recursive: true });
  }
}

export function runDir(id) {
  const d = join(RUNS_DIR, id);
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  return d;
}

export function exists(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}
