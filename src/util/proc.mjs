// 子进程执行：超时可杀、输出限长、Windows 上用 taskkill /T 连带子进程一起收掉。
//
// 注意（DSH 沙箱踩过的坑）：沙箱里禁止程序打开命名管道，`spawn(..., stdio:'pipe')`
// 会直接 EPERM。所以这里一律用「临时文件当 stdin/stdout/stderr」的方式，
// 既绕开管道限制，也能在超时被杀之后照样把已产出的内容读回来。
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, openSync, closeSync, readFileSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const MAX_OUT = 8 * 1024 * 1024;
let seq = 0;

function tmpRoot() {
  for (const dir of [join(tmpdir(), 'ai-bridge-tmp'), join(process.cwd(), '.bridge-tmp')]) {
    try {
      mkdirSync(dir, { recursive: true });
      const probe = join(dir, '.probe');
      writeFileSync(probe, '');
      unlinkSync(probe);
      return dir;
    } catch { /* 换下一个 */ }
  }
  throw new Error('找不到可写的临时目录');
}

function q(arg) {
  const s = String(arg);
  if (s && !/[\s"&|<>^]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

/** .cmd/.bat 在 Node 里不能直接 spawn（EINVAL），必须经 cmd.exe。 */
function normalize(cmd, args) {
  if (/\.(cmd|bat)$/i.test(cmd)) {
    const line = [cmd, ...args].map(q).join(' ');
    return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
  }
  return { cmd, args, verbatim: false };
}

export function run(cmd, args, { timeoutMs = 120000, cwd, env, input } = {}) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const root = tmpRoot();
    const tag = `${process.pid}-${++seq}-${started}`;
    const inPath = join(root, `${tag}.in`);
    const outPath = join(root, `${tag}.out`);
    const errPath = join(root, `${tag}.err`);
    writeFileSync(inPath, input == null ? '' : String(input), 'utf8');

    let inFd; let outFd; let errFd;
    try {
      inFd = openSync(inPath, 'r');
      outFd = openSync(outPath, 'w');
      errFd = openSync(errPath, 'w');
    } catch (err) {
      resolvePromise({ code: -1, stdout: '', stderr: `临时文件打开失败：${err}`, ms: 0, timedOut: false });
      return;
    }

    const { cmd: realCmd, args: realArgs, verbatim } = normalize(cmd, args || []);
    let child;
    try {
      child = spawn(realCmd, realArgs, {
        cwd,
        env: env || process.env,
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        stdio: [inFd, outFd, errFd],
      });
    } catch (err) {
      closeAll();
      resolvePromise({ code: -1, stdout: '', stderr: String(err), ms: Date.now() - started, timedOut: false, spawnError: String(err) });
      return;
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);

    function closeAll() {
      for (const fd of [inFd, outFd, errFd]) {
        try { closeSync(fd); } catch { /* 已关 */ }
      }
    }

    function readAndClean() {
      const read = (p) => {
        try {
          const t = readFileSync(p, 'utf8');
          return t.length > MAX_OUT ? t.slice(0, MAX_OUT) : t;
        } catch { return ''; }
      };
      const out = { stdout: read(outPath), stderr: read(errPath) };
      for (const p of [inPath, outPath, errPath]) {
        try { unlinkSync(p); } catch { /* 忽略 */ }
      }
      return out;
    }

    let settled = false;
    const settle = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeAll();
      const { stdout, stderr } = readAndClean();
      resolvePromise({
        code,
        signal,
        stdout,
        stderr: spawnError ? `${stderr}\n${spawnError}`.trim() : stderr,
        ms: Date.now() - started,
        timedOut,
        spawnError,
      });
    };

    child.on('error', (err) => settle(-1, null, String(err)));
    child.on('close', (code, signal) => settle(code, signal, null));
  });
}

export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
    }
  } catch { /* 已经退出就算了 */ }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 429 / 上游限流识别：这类错误等一会儿重试是合理的，其他错误不该无脑重试。 */
export function isRateLimit(text) {
  if (!text) return false;
  return /429|Rate Reaches Maximum|rate.?limit|too many requests/i.test(text);
}

/**
 * 判定一次调用是「真失败」还是「正常返回」。
 * 关键教训：模型正文里聊到 429 / rate limit 时，别把好答案当限流丢掉。
 * 只有「正文为空」或「正文本身就是错误信封」才算失败；有正文就是答案。
 */
export function failureKind(r) {
  if (!r) return null;
  if (r.timedOut) return 'TIMEOUT';
  const out = String(r.stdout || '').trim();
  const err = String(r.stderr || '');
  const both = `${out}\n${err}`;
  const errorEnvelope =
    /"type"\s*:\s*"error"/i.test(both) ||
    /^\s*API Error/i.test(out) ||
    /^\s*(error|Error)\s*[:：]/m.test(out) ||
    /Reaches Maximum Limit/i.test(both);
  // 有正文、又不像错误信封 → 那就是正常答案（哪怕 exit≠0、stderr 里有警告）
  if (isRateLimit(both) && (errorEnvelope || !out)) return 'RATE_LIMIT';
  if (!out && r.code !== 0) return 'UNAVAILABLE';
  return null;
}

export async function withRetry(fn, { tries = 4, baseDelayMs = 15000, onRetry } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn(i);
    } catch (err) {
      lastErr = err;
      const retryable = err && (err.code === 'RATE_LIMIT' || err.code === 'TIMEOUT');
      if (!retryable || i === tries - 1) throw err;
      const wait = baseDelayMs * Math.pow(1.8, i);
      if (onRetry) onRetry({ attempt: i + 1, wait, err });
      await sleep(wait);
    }
  }
  throw lastErr;
}
