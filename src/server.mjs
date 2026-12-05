// ai-bridge 中转站：一个零依赖的本地网页控制台。
// - 左边看历史记录（每次辩论/分工的全程 transcript）
// - 右边直接开工：填问题点开始，边跑边看，实时日志
// 只用 node 内置模块；子进程输出写日志文件再轮询，不依赖命名管道（受限环境也能跑）。
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  openSync,
  readSync,
  closeSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, basename } from 'node:path';
import { connect } from 'node:net';
import { ROOT, CONFIG_PATH, RUNS_DIR, ARTIFACTS_DIR, loadConfig } from './config.mjs';
import { KNOWN_AGENTS } from './adapters/index.mjs';
import { listModels } from './util/models.mjs';

const UI_FILE = join(ROOT, 'src', 'ui.html');
const LIVE_DIR = join(ROOT, 'runs', '.live');

const jobs = new Map(); // id -> { id, label, logPath, child, status, startedAt, exitCode }

function ensureLive() {
  if (!existsSync(LIVE_DIR)) mkdirSync(LIVE_DIR, { recursive: true });
}

function listRuns() {
  if (!existsSync(RUNS_DIR)) return [];
  return readdirSync(RUNS_DIR)
    .filter((n) => !n.startsWith('.'))
    .map((n) => {
      const dir = join(RUNS_DIR, n);
      let st;
      try {
        st = statSync(dir);
      } catch {
        return null;
      }
      if (!st.isDirectory()) return null;
      const resultPath = join(dir, 'result.md');
      const transcriptPath = join(dir, 'transcript.md');
      const kind = n.includes('交互') ? '' : existsSync(join(dir, 'messages.jsonl')) ? guessKind(dir) : '未知';
      let headline = '';
      if (existsSync(resultPath)) {
        const txt = readFileSync(resultPath, 'utf8');
        const m = txt.match(/^# (?:结论|成果|成品|Conclusion|Result|Output)[：:]\s*(.+)$/m);
        if (m) headline = m[1].trim();
        const conv = txt.match(/(?:是否谈拢|Converged|Verdict)[：:]\s*([^\n]+)/);
        if (conv) headline += ` ｜ ${conv[1].trim()}`;
      }
      return {
        id: n,
        title: headline || n,
        kind,
        mtime: st.mtimeMs,
        hasResult: existsSync(resultPath),
        hasTranscript: existsSync(transcriptPath),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
}

function guessKind(dir) {
  try {
    const head = readFileSync(join(dir, 'transcript.md'), 'utf8').slice(0, 200);
    if (head.includes('分工协作')) return '分工';
    if (head.includes('辩论') || head.includes('对论')) return '辩论';
    return '运行';
  } catch {
    return '运行';
  }
}

function readRun(id) {
  const dir = join(RUNS_DIR, id);
  if (!dir.startsWith(RUNS_DIR) || !existsSync(dir)) return null;
  const pick = (f) => {
    const p = join(dir, f);
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  };
  return {
    id,
    transcript: pick('transcript.md'),
    result: pick('result.md'),
    messages: pick('messages.jsonl'),
    files: listArtifacts(dir),
  };
}

function listArtifacts(dir) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > 3) return;
    for (const n of readdirSync(d)) {
      if (n.startsWith('.')) continue;
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p, depth + 1);
      else if (!/transcript\.md|result\.md|messages\.jsonl/.test(n)) out.push(p);
    }
  };
  try {
    walk(dir, 0);
  } catch {
    /* 忽略 */
  }
  return out;
}

function startJob({ mode, question, a, b, synth, rounds, loops, writer, reviewer, workdir, models }) {
  ensureLive();
  const id = `job-${Date.now().toString(36)}`;
  const logPath = join(LIVE_DIR, `${id}.log`);
  writeFileSync(logPath, '', 'utf8');
  const fd = openSync(logPath, 'a');

  const args = [join(ROOT, 'src', 'cli.mjs')];
  if (mode === 'debate') {
    args.push('debate', '--question', question, '--a', a, '--b', b, '--synth', synth, '--rounds', String(rounds));
  } else if (mode === 'review') {
    args.push('review', '--task', question, '--writer', writer, '--reviewer', reviewer, '--loops', String(loops));
    if (workdir) args.push('--workdir', workdir);
  } else {
    throw new Error(`未知模式：${mode}`);
  }
  // 这次运行临时指定的模型（auto 表示让后端自己决定）
  const modelArg = Object.entries(models || {})
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  if (modelArg) args.push('--model', modelArg);

  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  const job = { id, label: `${mode} · ${question.slice(0, 40)}`, logPath, child, status: 'running', startedAt: Date.now(), exitCode: null };
  jobs.set(id, job);
  child.on('exit', (code) => {
    job.status = code === 0 ? 'done' : 'failed';
    job.exitCode = code;
    try {
      closeSync(fd);
    } catch {
      /* 已关 */
    }
  });
  child.on('error', (err) => {
    job.status = 'failed';
    job.exitCode = -1;
    try {
      writeFileSync(logPath, `\n[启动失败] ${err.message}\n`, { flag: 'a' });
    } catch {
      /* 忽略 */
    }
  });
  return job;
}

/** 单点 TCP 探测：本机端口通不通（比 HTTP 请求快，也不会触发上游模型调用）。 */
function probePort(host, port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = connect({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* 忽略 */ }
      resolve({ ok, ms: Date.now() - t0 });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function hostPort(urlStr, fallbackPort) {
  try {
    const u = new URL(urlStr);
    return { host: u.hostname || '127.0.0.1', port: Number(u.port) || fallbackPort };
  } catch {
    return { host: '127.0.0.1', port: fallbackPort };
  }
}

/** 三条通道现在的状态：模型名 + 本机中转端口是否在听。 */
async function agentHealth() {
  const cfg = loadConfig();
  const out = [];
  const claudeTarget = cfg.claude?.baseUrl ? hostPort(cfg.claude.baseUrl, 0) : null;
  const codexTarget = cfg.codex?.baseUrl ? hostPort(cfg.codex.baseUrl, 0) : null;
  // 没配端点就表示「用这个应用自己的账号」：不探测端口，直接算可用。
  const one = (id, target, model) => (target
    ? probePort(target.host, target.port).then((r) => {
      out.push({ id, ok: r.ok, ms: r.ms, model, target: `${target.host}:${target.port}` });
    })
    : Promise.resolve().then(() => {
      out.push({ id, ok: true, ms: null, model, target: 'own account' });
    }));
  const jobs = [
    one('claude', claudeTarget, cfg.claude?.model),
    one('codex', codexTarget, cfg.codex?.model),
    Promise.resolve().then(() => {
      const ok = Boolean(cfg.dsh?.binJs || cfg.dsh?.cmd);
      out.push({ id: 'dsh', ok, ms: null, model: cfg.dsh?.profile, target: ok ? '本地 CLI' : '没找到 dsh' });
    }),
  ];
  await Promise.all(jobs);
  const order = ['claude', 'codex', 'dsh'];
  out.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return out;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function serveSse(req, res, job) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  let offset = 0;
  let closed = false;
  const tick = () => {
    if (closed) return;
    try {
      const size = existsSync(job.logPath) ? statSync(job.logPath).size : 0;
      if (size > offset) {
        const fd = openSync(job.logPath, 'r');
        const len = size - offset;
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, offset);
        closeSync(fd);
        offset = size;
        res.write(`data: ${JSON.stringify({ chunk: buf.toString('utf8') })}\n\n`);
      }
      if (job.status !== 'running') {
        res.write(`data: ${JSON.stringify({ done: true, status: job.status, exitCode: job.exitCode })}\n\n`);
        res.end();
        closed = true;
        return;
      }
      res.write(': ping\n\n');
    } catch {
      /* 忽略瞬时错误 */
    }
  };
  const timer = setInterval(tick, 400);
  tick();
  req.on('close', () => {
    closed = true;
    clearInterval(timer);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

export function startServer({ port = 18080, host = '127.0.0.1' } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;

    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const html = readFileSync(UI_FILE);
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && (p === '/icon.png' || p === '/favicon.ico')) {
        // 应用图标（Edge 应用模式的标题栏和任务栏都取这个）
        try {
          const iconPath =
            p === '/favicon.ico' ? join(ROOT, 'desktop', 'ai-bridge.ico') : join(ROOT, 'desktop', 'ai-bridge.png');
          const buf = readFileSync(iconPath);
          res.writeHead(200, {
            'content-type': p === '/favicon.ico' ? 'image/x-icon' : 'image/png',
            'cache-control': 'public, max-age=86400',
          });
          res.end(buf);
        } catch {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('no icon');
        }
        return;
      }
      if (req.method === 'GET' && p === '/api/meta') {
        sendJson(res, 200, {
          agents: KNOWN_AGENTS,
          root: ROOT,
          config: CONFIG_PATH,
          runsDir: RUNS_DIR,
          artifactsDir: ARTIFACTS_DIR,
        });
        return;
      }
      if (req.method === 'GET' && p === '/api/health') {
        sendJson(res, 200, { agents: await agentHealth(), at: Date.now() });
        return;
      }
      if (req.method === 'GET' && p === '/api/export') {
        const id = String(url.searchParams.get('id') || '');
        const data = readRun(id);
        if (!data) return sendJson(res, 404, { error: '找不到这次记录' });
        const name = `${id}.md`.replace(/[\\/:*?"<>|]/g, '-');
        const body = `# ${id}\n\n${data.transcript ? '## 全程对话\n\n' + data.transcript + '\n\n' : ''}${data.result || ''}`;
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (req.method === 'POST' && p === '/api/reveal') {
        const id = String((JSON.parse((await readBody(req)) || '{}') || {}).id || '');
        const dir = join(RUNS_DIR, id);
        if (!id || !dir.startsWith(RUNS_DIR) || !existsSync(dir)) {
          return sendJson(res, 404, { error: '找不到这次记录' });
        }
        try {
          spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
          sendJson(res, 200, { ok: true, dir });
        } catch (err) {
          sendJson(res, 500, { error: err?.message || String(err) });
        }
        return;
      }
      if (req.method === 'GET' && p === '/api/models') {
        const cfg = loadConfig();
        const pairs = [['claude', cfg.claude], ['codex', cfg.codex], ['dsh', cfg.claude]];
        const out = {};
        for (const [id, c] of pairs) {
          const listed = c ? await listModels(c.baseUrl, c.token) : null;
          const own = (cfg[id] && cfg[id].model) || (id === 'dsh' && cfg.claude ? cfg.claude.model : '');
          const options = Array.from(new Set([...(listed || []), own].filter(Boolean)));
          out[id] = { current: own || '', options };
        }
        sendJson(res, 200, out);
        return;
      }
      if (req.method === 'GET' && p === '/api/runs') {
        sendJson(res, 200, { runs: listRuns() });
        return;
      }
      if (req.method === 'GET' && p === '/api/run') {
        const data = readRun(String(url.searchParams.get('id') || ''));
        if (!data) return sendJson(res, 404, { error: '找不到这次记录' });
        sendJson(res, 200, data);
        return;
      }
      if (req.method === 'GET' && p === '/api/jobs') {
        sendJson(res, 200, {
          jobs: [...jobs.values()].map((j) => ({ id: j.id, label: j.label, status: j.status, startedAt: j.startedAt })),
        });
        return;
      }
      if (req.method === 'POST' && p === '/api/start') {
        const body = await readBody(req);
        const spec = JSON.parse(body || '{}');
        if (!spec.question || String(spec.question).trim().length < 2) {
          return sendJson(res, 400, { error: '问题/任务不能为空' });
        }
        const job = startJob(spec);
        sendJson(res, 200, { id: job.id, label: job.label });
        return;
      }
      if (req.method === 'GET' && p === '/api/stream') {
        const job = jobs.get(String(url.searchParams.get('id') || ''));
        if (!job) return sendJson(res, 404, { error: '找不到这个任务' });
        serveSse(req, res, job);
        return;
      }
      if (req.method === 'POST' && p === '/api/stop') {
        const id = String((JSON.parse((await readBody(req)) || '{}') || {}).id || '');
        const job = jobs.get(id);
        if (!job) return sendJson(res, 404, { error: '找不到这个任务' });
        if (job.status === 'running') {
          job.child.kill();
          job.status = 'stopped';
        }
        sendJson(res, 200, { ok: true, status: job.status });
        return;
      }
      sendJson(res, 404, { error: '没有这个接口' });
    } catch (err) {
      sendJson(res, 500, { error: err?.message || String(err) });
    }
  });

  return new Promise((resolve, reject) => {
    let attempt = 0;
    const onErr = (err) => {
      if (err.code === 'EADDRINUSE' && attempt < 20) {
        attempt += 1;
        server.listen(port + attempt, host);
        return;
      }
      reject(err);
    };
    server.on('error', onErr);
    server.once('listening', () => {
      server.removeListener('error', onErr);
      resolve(server);
    });
    server.listen(port, host);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) reject(new Error('请求太大'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// 直接运行时：起服务并尝试打开浏览器
if (import.meta.url === `file://${process.argv[1]}`.replace(/\\/g, '/') || process.argv[1]?.endsWith('server.mjs')) {
  const portArg = process.argv.indexOf('--port');
  const port = portArg > 0 ? Number(process.argv[portArg + 1]) : 18080;
  startServer({ port }).then((srv) => {
    const url = `http://127.0.0.1:${srv.address().port}`;
    console.log(`ai-bridge 中转站已启动：${url}`);
    console.log(`记录目录：${RUNS_DIR}`);
    console.log('按 Ctrl+C 停止。');
    try {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch {
      /* 打不开就算了 */
    }
  });
}
