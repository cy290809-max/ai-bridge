#!/usr/bin/env node
/**
 * scan-ports.mjs —— 零依赖本机端口扫描器
 *
 *   node tools/scan-ports.mjs                     默认 18000-19100
 *   node tools/scan-ports.mjs 18000 18100         起止端口
 *   node tools/scan-ports.mjs 18000-18100         区间写法
 *   node tools/scan-ports.mjs --timeout 5000      单个外部命令超时，默认 15000 毫秒
 *   node tools/scan-ports.mjs --json              JSON 数组输出
 *   node tools/scan-ports.mjs --all               不看端口范围，输出全部 TCP 监听与 UDP 绑定
 *   node tools/scan-ports.mjs -h                  帮助
 *
 * 输出: 每行「端口  协议  进程名」。
 * Windows 用 netstat -ano + tasklist /fo csv /nh，缺名时用 wmic 兜底；
 * 其他平台依次尝试 ss、lsof。只用 Node 内置模块。
 */

import { spawn } from 'node:child_process';

const DEFAULT_START = 18000;
const DEFAULT_END = 19100;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 600000;
const WMIC_BATCH = 40;

function printHelp(code) {
  const text = [
    '用法: node tools/scan-ports.mjs [起始端口] [结束端口]',
    '      node tools/scan-ports.mjs 18000-19100',
    '选项:',
    '  --timeout <毫秒>   单个外部命令超时，默认 15000',
    '  --json             以 JSON 数组输出（含 pid、address）',
    '  --all              忽略端口范围，输出全部 TCP 监听项与 UDP 绑定项',
    '  -h, --help         显示本帮助',
  ].join('\n');
  (code === 0 ? console.log : console.error)(text);
  process.exit(code);
}

function toPort(raw, label) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`中文提示: ${label} "${raw}" 不是合法端口（应为 1-65535 的整数）。`);
    process.exit(2);
  }
  return n;
}

function toPositiveMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`中文提示: 超时值 "${raw}" 不是有效的正数毫秒数。`);
    process.exit(2);
  }
  return Math.min(Math.floor(n), MAX_TIMEOUT_MS);
}

function parseArgs(argv) {
  const opts = { start: DEFAULT_START, end: DEFAULT_END, timeoutMs: DEFAULT_TIMEOUT_MS, json: false, all: false };
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') printHelp(0);
    else if (arg === '--json') opts.json = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--timeout') {
      if (argv[i + 1] === undefined) {
        console.error('中文提示: --timeout 后面需要跟一个毫秒数，例如 --timeout 5000');
        process.exit(2);
      }
      opts.timeoutMs = toPositiveMs(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--timeout=')) opts.timeoutMs = toPositiveMs(arg.slice(10));
    else if (arg.startsWith('-')) {
      console.error(`中文提示: 未知选项 "${arg}"。可用 --json / --all / --timeout <毫秒> / --help`);
      process.exit(2);
    } else pos.push(arg);
  }
  if (pos.length === 1) {
    const m = /^(\d+)\s*[-~]\s*(\d+)$/.exec(pos[0]);
    if (m) {
      opts.start = toPort(m[1], '起始端口');
      opts.end = toPort(m[2], '结束端口');
    } else {
      const p = toPort(pos[0], '端口');
      opts.start = p;
      opts.end = p;
    }
  } else if (pos.length === 2) {
    opts.start = toPort(pos[0], '起始端口');
    opts.end = toPort(pos[1], '结束端口');
  } else if (pos.length > 2) {
    console.error('中文提示: 位置参数过多，最多接受「起始端口 结束端口」两个。');
    process.exit(2);
  }
  if (opts.start > opts.end) [opts.start, opts.end] = [opts.end, opts.start];
  return opts;
}

/** 执行外部命令，超时即 kill 子进程并以中文错误 reject。 */
function run(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (child) {
        try { child.kill(); } catch { /* 进程可能已退出 */ }
      }
      reject(new Error(`执行命令 ${command} 超时（${timeoutMs} 毫秒），已终止该命令。`));
    }, timeoutMs);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish(reject, new Error(`无法启动命令 ${command}：${err.message}`));
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => {
      const msg = err.code === 'ENOENT'
        ? `系统中找不到命令 ${command}，请确认它已安装并在 PATH 中。`
        : `执行命令 ${command} 失败：${err.message}`;
      finish(reject, new Error(msg));
    });
    child.on('close', (code) => finish(resolve, { stdout, stderr, code }));
  });
}

const PROTOCOLS = new Map([
  ['TCP', 'TCP'], ['TCPV4', 'TCP'], ['TCP6', 'TCP6'], ['TCPV6', 'TCP6'],
  ['UDP', 'UDP'], ['UDPV4', 'UDP'], ['UDP6', 'UDP6'], ['UDPV6', 'UDP6'],
]);

// 个别本地化的 netstat 会输出中文状态词，故不硬编码单一字符串。
const LISTEN_WORDS = ['LISTENING', 'LISTEN', '侦听', '监听'];

function isListening(state) {
  const s = String(state || '').toUpperCase();
  return LISTEN_WORDS.some((w) => s.includes(w.toUpperCase()));
}

/** 从 "0.0.0.0:18000" / "[::]:18000" 取端口，取不到返回 null。 */
function portOf(address) {
  const idx = address.lastIndexOf(':');
  if (idx === -1) return null;
  const tail = address.slice(idx + 1).trim();
  if (!tail) return null;
  const n = Number(tail);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null;
}

function parseNetstat(raw) {
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const proto = PROTOCOLS.get(cols[0].toUpperCase());
    if (!proto) continue;
    // TCP: proto 本地 外部 状态 PID   UDP: proto 本地 外部 PID
    const isTcp = proto.startsWith('TCP');
    if (isTcp && cols.length < 5) continue;
    const state = isTcp ? cols[3] : 'BOUND';
    const pid = Number(isTcp ? cols[4] : cols[3]);
    const port = portOf(cols[1]);
    if (port === null || !Number.isInteger(pid) || pid < 0) continue;
    rows.push({ port, protocol: proto, pid, state, address: cols[1] });
  }
  return rows;
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** tasklist /fo csv /nh：每行 "映像名","PID","会话名",... */
function parseTasklist(raw) {
  const map = new Map();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = parseCsvLine(line.trim());
    if (cols.length < 2) continue;
    const name = cols[0].trim();
    const pid = Number(cols[1].trim());
    if (name && Number.isInteger(pid)) map.set(pid, name);
  }
  return map;
}

/** wmic 补名。列序由 get 顺序决定，所以先看表头定位列，不写死下标。 */
async function namesViaWmic(pids, timeoutMs) {
  const names = new Map();
  for (let i = 0; i < pids.length; i += WMIC_BATCH) {
    const batch = pids.slice(i, i + WMIC_BATCH);
    const where = batch.map((p) => `ProcessId=${p}`).join(' or ');
    let stdout;
    try {
      ({ stdout } = await run('wmic', ['process', 'where', where, 'get', 'Name,ProcessId', '/format:csv'], timeoutMs));
    } catch {
      break; // 新版 Windows 无 wmic，直接放弃兜底
    }
    let nameIdx = 1;
    let pidIdx = 2;
    for (const line of stdout.split(/\r?\n/)) {
      const cols = line.trim().split(',');
      if (cols.length < 3) continue;
      if (/^node$/i.test(cols[0])) {
        const ni = cols.findIndex((c) => /^name$/i.test(c));
        const pi = cols.findIndex((c) => /^processid$/i.test(c));
        if (ni !== -1) nameIdx = ni;
        if (pi !== -1) pidIdx = pi;
        continue;
      }
      const name = (cols[nameIdx] || '').trim();
      const pid = Number((cols[pidIdx] || '').trim());
      if (name && Number.isInteger(pid)) names.set(pid, name);
    }
  }
  return names;
}

async function scanWindows(opts) {
  let raw;
  try {
    const r = await run('netstat', ['-ano'], opts.timeoutMs);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `netstat 退出码 ${r.code}`);
    raw = r.stdout;
  } catch (err) {
    throw new Error(`无法执行 netstat，${err.message}`);
  }

  const inRange = (p) => opts.all || (p >= opts.start && p <= opts.end);
  const rows = parseNetstat(raw).filter(
    (r) => inRange(r.port) && (r.protocol.startsWith('TCP') ? isListening(r.state) : true),
  );
  if (rows.length === 0) return [];

  const pids = [...new Set(rows.map((r) => r.pid))];
  let names = new Map();
  try {
    names = parseTasklist((await run('tasklist', ['/fo', 'csv', '/nh'], opts.timeoutMs)).stdout);
  } catch {
    names = new Map(); // 拿不到就退化成 PID:xxx
  }
  const missing = pids.filter((p) => p > 0 && !names.has(p));
  if (missing.length) {
    for (const [pid, name] of await namesViaWmic(missing, Math.min(opts.timeoutMs, 10000))) {
      names.set(pid, name);
    }
  }

  return rows.map((r) => ({
    port: r.port,
    protocol: r.protocol,
    process: names.get(r.pid) || (r.pid === 0 ? 'System Idle Process' : `PID:${r.pid}`),
    pid: r.pid,
    address: r.address,
  }));
}

function parseSs(raw, opts) {
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const proto = cols[0].toLowerCase();
    const isTcp = proto.startsWith('tcp');
    const isV6 = proto.includes('6');
    if (!isTcp && !opts.all) continue;
    const port = portOf(cols[4]);
    if (port === null) continue;
    if (!opts.all && (port < opts.start || port > opts.end)) continue;
    const m = /\(\("([^"]+)",pid=(\d+)/.exec(line);
    rows.push({
      port,
      protocol: isTcp ? (isV6 ? 'TCP6' : 'TCP') : isV6 ? 'UDP6' : 'UDP',
      process: m ? m[1] : '未知',
      pid: m ? Number(m[2]) : null,
      address: cols[4],
    });
  }
  return rows;
}

async function scanUnix(opts) {
  try {
    const { stdout, code } = await run('ss', ['-lntupH'], opts.timeoutMs);
    if (code === 0) return parseSs(stdout, opts);
  } catch {
    // 没有 ss，改用 lsof
  }

  const { stdout, code } = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], opts.timeoutMs);
  if (code !== 0) throw new Error(`lsof 退出码 ${code}`);

  const rows = [];
  const seen = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim() || /^COMMAND\s/i.test(line)) continue;
    const cols = line.trim().split(/\s+/);
    if (cols.length < 9) continue;
    // 地址列是 NAME(8)，去尾随 (LISTEN)，否则端口解析会拿到 null
    const local = cols[8].replace(/\(LISTEN\)$/i, '').split('->')[0].trim();
    const port = portOf(local);
    if (port === null) continue;
    if (!opts.all && (port < opts.start || port > opts.end)) continue;
    const name = cols[0];
    const key = `${port}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ port, protocol: 'TCP', process: name, pid: null, address: local });
  }
  return rows;
}

function normalize(rows) {
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = `${r.port}|${r.protocol}|${r.process}|${r.pid ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  out.sort(
    (a, b) =>
      a.port - b.port ||
      a.protocol.localeCompare(b.protocol) ||
      String(a.process).localeCompare(String(b.process)),
  );
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const rows = process.platform === 'win32' ? await scanWindows(opts) : await scanUnix(opts);
    const result = normalize(rows);

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    if (result.length === 0) {
      console.log(`未发现 ${opts.all ? '任何' : `${opts.start}-${opts.end}`} 范围内的监听端口。`);
      return;
    }
    for (const r of result) {
      console.log(`${String(r.port).padEnd(7)}${r.protocol.padEnd(6)}${r.process}`);
    }
  } catch (err) {
    console.error(`中文错误提示: 端口扫描失败 —— ${err && err.message ? err.message : String(err)}`);
    console.error(
      process.platform === 'win32'
        ? '提示: 请在 Windows 的 cmd 或 PowerShell 中运行 node，并确认 netstat、tasklist 可用。'
        : '提示: 精简系统可能缺少 ss/lsof，请安装 iproute2 或 lsof 后重试。',
    );
    process.exit(1);
  }
}

main();
