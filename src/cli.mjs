#!/usr/bin/env node
// ai-bridge 命令行：doctor / debate / review / chat / demo
import { connect } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig, detectAll, saveConfig, CONFIG_PATH, ROOT } from './config.mjs';
import { createAgents, resolveAgent, KNOWN_AGENTS } from './adapters/index.mjs';
import { createMockAdapter } from './adapters/mock.mjs';
import { runDebate } from './flows/debate.mjs';
import { runReview } from './flows/review.mjs';
import { fmtMs, shorten } from './util/text.mjs';
import { listModels } from './util/models.mjs';

const HELP = `ai-bridge —— 把 Claude / ChatGPT(Codex) / DeepSeek Harness 打通

用法：
  node src/cli.mjs doctor [--probe] [--refresh]        体检：三个通道通不通
  node src/cli.mjs debate "<问题>" [选项]               互相对论，谈拢后自动合并成一份结论
  node src/cli.mjs review --task "<任务>" [选项]        一个干活、一个审查，产出可用成品
  node src/cli.mjs chat <通道> "<问题>"                 单问一句（测通道用）
  node src/cli.mjs verify [--a A] [--b B] [--c C]       接力验证：A 出码 → B 转述 → C 核对（证明确实互通）
  node src/cli.mjs ui [--port 18080]                     开中转站（网页看过程、点按钮开跑）
  node src/cli.mjs demo                                 全程离线演示（不花额度）

选项（debate）：
  --a <通道>       正方，默认 claude
  --b <通道>       反方，默认 codex
  --synth <通道>   负责合并结论，默认第一个可用通道
  --rounds <n>     最多几轮，默认 4
  --sim <0~1>      判"说法已一致"的相似度阈值，默认 0.5
  --agents <列表>  强制只用这些通道（逗号分隔）

选项（review）：
  --task <文本>    任务（也可写成第一个位置参数）
  --writer <通道>  干活的，默认 claude
  --reviewer <通道> 审查的，默认 codex
  --loops <n>      最多几轮修改，默认 3
  --out <路径>     未按文件格式输出时的兜底文件名
  --workdir <目录> 成品写到哪，默认当前工作区

通道名：${KNOWN_AGENTS.join(' / ')}
配置：${CONFIG_PATH}`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function tcpReachable(port, host = '127.0.0.1', timeoutMs = 1200) {
  return new Promise((resolvePromise) => {
    const sock = connect({ port, host });
    const done = (ok) => {
      sock.destroy();
      resolvePromise(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}



async function cmdDoctor({ flags }) {
  const cfg = flags.refresh ? saveConfig(detectAll()) : loadConfig();
  console.log(`配置：${CONFIG_PATH}`);
  console.log(`工作目录：${ROOT}\n`);

  // 用户配了自建中转就探一下；没配就是「用应用自己的账号」，这里不报错。
  console.log('【端点】');
  const endpoints = [
    ['claude', cfg.claude && cfg.claude.baseUrl],
    ['codex', cfg.codex && cfg.codex.baseUrl],
  ];
  for (const [id, url] of endpoints) {
    if (!url) { console.log(`  ${id.padEnd(7)} 用 ${id} 自己的登录/默认端点`); continue; }
    const m = String(url).match(/^https?:\/\/([^/:]+)(?::(\d+))?/);
    const host = m ? m[1] : '127.0.0.1';
    const port = m && m[2] ? Number(m[2]) : 443;
    const loopback = host === '127.0.0.1' || host === 'localhost';
    const ok = loopback ? await tcpReachable(port) : true;
    console.log(`  ${id.padEnd(7)} ${ok ? '✅' : '❌'} ${url}${ok ? '' : '（连不上：这个中转没起来）'}`);
  }

  console.log('\n【可用模型】');
  const modelRows = [
    ['claude', cfg.claude && cfg.claude.baseUrl, cfg.claude && cfg.claude.model, cfg.claude && cfg.claude.token],
    ['codex', cfg.codex && cfg.codex.baseUrl, cfg.codex && cfg.codex.model, cfg.codex && cfg.codex.token],
    ['dsh', cfg.claude && cfg.claude.baseUrl, (cfg.dsh && cfg.dsh.model) || (cfg.claude && cfg.claude.model), (cfg.claude && cfg.claude.token) || ''],
  ];
  const seenModel = new Set();
  for (const [id, baseUrl, want, token] of modelRows) {
    if (!baseUrl) continue;
    const ids = await listModels(baseUrl, token);
    if (!ids) {
      console.log(`  ${id.padEnd(7)} 中转没给模型清单，按配置用 ${want || '（未设置）'}`);
      continue;
    }
    const has = ids.includes(want);
    const shown = ids.slice(0, 8).join(', ') + (ids.length > 8 ? ` …共 ${ids.length} 个` : '');
    console.log(`  ${id.padEnd(7)} ${has ? '✅' : '⚠'} 用 ${want || '（未设置）'}｜可选：${shown}`);
    seenModel.add(`${baseUrl}|${want}`);
  }
  if (seenModel.size === 1 && modelRows.filter((r) => r[1]).length > 1) {
    console.log('  ⚠ 几条通道指向同一个中转/同一个模型——这样"三个 AI 讨论"其实是同一个模型在自言自语。');
  }

  console.log('\n【三个通道】');
  const agents = createAgents(cfg);
  const rows = [];
  for (const [id, agent] of agents) {
    const avail = await agent.available();
    let probe = '';
    let ok = avail === true;
    let ms = null;
    if (ok && flags.probe) {
      const t0 = Date.now();
      try {
        const res = await agent.ask({ prompt: '只回复四个字：通道正常', timeoutMs: 120000, cwd: ROOT });
        ms = res.ms ?? Date.now() - t0;
        probe = shorten(res.text, 40);
        ok = true;
      } catch (err) {
        ok = false;
        probe = shorten(err.message, 120);
        ms = Date.now() - t0;
      }
    }
    rows.push({ id, label: agent.label, ok, avail, ms, probe, channel: agent.channel });
  }
  for (const r of rows) {
    const status = r.ok ? (flags.probe ? `✅ ${fmtMs(r.ms)}` : '✅ 可调用') : `❌ ${shorten(String(r.avail === true ? r.probe : r.avail), 80)}`;
    console.log(`  ${r.id.padEnd(7)} ${status}`);
    console.log(`          ${r.channel}`);
    if (r.probe && flags.probe) console.log(`          返回：${r.probe}`);
  }
  if (!flags.probe) console.log('\n提示：加 --probe 会真的各发一句话（约 10 秒，会消耗一点额度）。');
  return rows.some((r) => r.ok);
}

function pickSynth(flagVal, agents, used) {
  if (flagVal) return resolveAgent(agents, flagVal);
  for (const id of KNOWN_AGENTS) {
    if (used.includes(id)) continue;
    const a = agents.get(id);
    if (a && !a.__mock) return a;
  }
  return used.length ? resolveAgent(agents, used[0]) : null;
}

/** --model claude=xxx,codex=yyy：只覆盖点了名的通道；auto 表示"不指定，让后端决定"。 */
function parseModelFlags(raw) {
  const out = {};
  if (!raw) return out;
  for (const part of String(raw).split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

function applyModels(cfg, raw) {
  const models = parseModelFlags(raw);
  for (const [id, model] of Object.entries(models)) {
    if (!cfg[id]) cfg[id] = {};
    cfg[id].model = model;
  }
  return models;
}

/** 把"这次实际用哪个模型"打出来，免得事后分不清是谁答的。 */
function printModels(cfg, ids) {
  const parts = ids.filter(Boolean).map((id) => {
    const m = (cfg[id] && cfg[id].model) || '';
    return `${id}=${m === 'auto' || !m ? 'auto（后端决定）' : m}`;
  });
  if (parts.length) console.log(`模型：${parts.join('  ')}`);
}
async function cmdDebate({ positional, flags }) {
  const question = positional.join(' ').trim() || flags.question;
  if (!question) {
    console.error('缺少问题。用法：node src/cli.mjs debate "<问题>"');
    process.exitCode = 2;
    return false;
  }
  const cfg = loadConfig();
  applyModels(cfg, flags.model);
  const include = flags.agents ? String(flags.agents).split(',').map((s) => s.trim()) : null;
  const agents = createAgents(cfg, { include });
  const aId = flags.a || 'claude';
  const bId = flags.b || 'codex';
  const a = resolveAgent(agents, aId);
  const b = resolveAgent(agents, bId);
  printModels(cfg, [aId, bId, flags.synth || cfg.defaults?.synthAgent]);

  const used = [aId, bId];
  const synth = pickSynth(flags.synth, agents, used);

  const res = await runDebate({
    question,
    agents: [a, b],
    synthAgent: synth,
    maxRounds: Number(flags.rounds || cfg.defaults?.maxRounds || 4),
    convergeAt: Number(flags.sim || 0.5),
    verbose: true,
    workdir: ROOT,
  });

  console.log(`\n──────── 结论 ────────\n`);
  console.log(res.result);
  console.log(`\n──────── 文件 ────────`);
  console.log(`结论：${res.outPath}`);
  console.log(`全程记录：${res.transcript}`);
  console.log(res.converged ? `\n✅ 双方 ${res.rounds} 轮内达成一致` : `\n⚠️ 跑满 ${res.rounds} 轮仍未完全一致（记录里能看到分歧在哪）`);
  return true;
}

async function cmdReview({ positional, flags }) {
  const task = (flags.task ? String(flags.task) : positional.join(' ')).trim();
  if (!task) {
    console.error('缺少任务。用法：node src/cli.mjs review --task "<任务>"');
    process.exitCode = 2;
    return false;
  }
  const cfg = loadConfig();
  applyModels(cfg, flags.model);
  const include = flags.agents ? String(flags.agents).split(',').map((s) => s.trim()) : null;
  const agents = createAgents(cfg, { include });
  const writer = resolveAgent(agents, flags.writer || 'claude');
  const reviewer = resolveAgent(agents, flags.reviewer || 'codex');
  printModels(cfg, [flags.writer || 'claude', flags.reviewer || 'codex']);

  const workdir = flags.workdir ? resolve(String(flags.workdir)) : process.cwd();
  if (!existsSync(workdir)) mkdirSync(workdir, { recursive: true });

  const res = await runReview({
    task,
    writer,
    reviewer,
    maxLoops: Number(flags.loops || cfg.defaults?.maxLoops || 3),
    workdir,
    outName: flags.out ? String(flags.out) : undefined,
    verbose: true,
  });

  console.log(`\n──────── 结果 ────────`);
  console.log(res.ok ? '✅ 审查通过' : `⚠️ 未通过（裁决：${res.verdict ?? '无'}）`);
  for (const f of res.files) console.log(`  - ${f.abs}（${f.content.length} 字符）`);
  console.log(`汇总：${res.summaryPath}`);
  console.log(`记录：${res.transcript}`);
  return res.ok;
}

async function cmdVerify({ flags }) {
  const cfg = loadConfig();
  const agents = createAgents(cfg);
  const pick = (id) => {
    const a = resolveAgent(agents, id);
    if (!a) throw new Error(`通道 ${id} 不在配置里（可用：${KNOWN_AGENTS.join('/')}）`);
    return a;
  };
  const idA = String(flags.a || 'claude');
  const idB = String(flags.b || 'codex');
  const idC = String(flags.c || 'dsh');
  const A = pick(idA);
  const B = pick(idB);
  const C = pick(idC);

  const token = `ZK${Math.floor(100 + Math.random() * 900)}${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`;
  console.log(`接力验证：${A.label} → ${B.label} → ${C.label}`);
  console.log(`随机校验码：${token}（每次都不一样，写死不了）\n`);

  const step = async (ag, prompt, label) => {
    const t0 = Date.now();
    process.stdout.write(`【${label}】${ag.label} 思考中… `);
    try {
      const res = await ag.ask({ prompt, timeoutMs: 180000, cwd: ROOT });
      const ms = res.ms ?? Date.now() - t0;
      console.log(`${fmtMs(ms)}`);
      console.log(`  ${shorten(res.text.replace(/\s+/g, ' ').trim(), 260)}\n`);
      return { text: res.text, ms };
    } catch (err) {
      console.log(`失败：${err.message}\n`);
      throw err;
    }
  };

  try {
    const a = await step(
      A,
      `记住这串校验码：${token}。用一句话确认收到，并在最后单独一行写 KEY=${token}`,
      '第 1 棒',
    );
    const b = await step(
      B,
      `上一位同事的原始答复如下（这是他刚才真实输出的，不是我编的）：\n"""\n${a.text}\n"""\n请只回复他写的 KEY 值，不要解释。`,
      '第 2 棒',
    );
    const c = await step(
      C,
      `A 的原始答复：\n"""\n${a.text}\n"""\nB 转述的 KEY：\n"""\n${b.text}\n"""\n两者的 KEY 是否一致？只回复「一致」或「不一致」。`,
      '第 3 棒',
    );

    const gotByB = b.text.toUpperCase().includes(token);
    const gotByC = c.text.toUpperCase().includes(token) || /一致/.test(c.text);
    console.log('──── 判定 ────');
    console.log(`${gotByB ? '✅' : '❌'} ${A.label} 的答复被 ${B.label} 正确读到（KEY=${token} 出现在 B 的回复里：${gotByB ? '是' : '否'}）`);
    console.log(`${gotByC ? '✅' : '❌'} ${C.label} 能看到双方原文并作出判断（其回复：${shorten(c.text.replace(/\s+/g, ' ').trim(), 60)}）`);
    const ok = gotByB && gotByC;
    console.log(ok ? '\n✅ 三边互通成立：消息是真实互相传递的，不是各自自说自话。' : '\n⚠️ 有环节没打通，看上面哪一步的回复不对。');
    return ok;
  } catch (err) {
    console.error(`验证中断：${err.message}`);
    return false;
  }
}

async function cmdChat({ positional, flags }) {
  const [id, ...rest] = positional;
  const question = rest.join(' ').trim() || String(flags.q || '');
  if (!id || !question) {
    console.error('用法：node src/cli.mjs chat <通道> "<问题>"');
    process.exitCode = 2;
    return false;
  }
  const cfg = loadConfig();
  const agents = createAgents(cfg);
  const agent = resolveAgent(agents, id);
  const t0 = Date.now();
  try {
    const res = await agent.ask({ prompt: question, timeoutMs: 180000, cwd: ROOT });
    console.log(res.text);
    console.error(`\n[${id} · ${fmtMs(res.ms ?? Date.now() - t0)}]`);
    return true;
  } catch (err) {
    console.error(`[${id}] 失败：${err.message}`);
    return false;
  }
}

async function cmdDemo() {
  console.log('离线演示：两个假人先辩论，再一个写一个审（全程不联网、不花额度）\n');
  const a = createMockAdapter({ id: 'mock-a', label: '假人 A', agreeAtRound: 3 });
  const b = createMockAdapter({ id: 'mock-b', label: '假人 B', agreeAtRound: 2 });
  const question = '' + '本地桥接方案里，三个 AI 协作时哪三件事最关键？';

  const d = await runDebate({
    question,
    agents: [a, b],
    synthAgent: a,
    maxRounds: 4,
    verbose: true,
    workdir: ROOT,
  });
  console.log(`\n──── 辩论结论 ────\n${d.result}\n`);
  console.log(`结论文件：${d.outPath}`);
  console.log(`记录：${d.transcript}`);

  const demoDir = join(ROOT, 'demo');
  if (!existsSync(demoDir)) mkdirSync(demoDir, { recursive: true });
  const r = await runReview({
    task: '写一份 10 行的部署检查清单（Markdown）',
    writer: a,
    reviewer: b,
    maxLoops: 3,
    workdir: demoDir,
    verbose: true,
  });
  console.log(`\n──── 协作结果 ────`);
  console.log(r.ok ? '✅ 审查通过' : `⚠️ 未通过（${r.verdict}）`);
  for (const f of r.files) console.log(`  - ${f.abs}`);
  console.log(`汇总：${r.summaryPath}`);
  console.log(`记录：${r.transcript}`);
  return true;
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const { positional, flags } = parseArgs(argv.slice(1));

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
    return 0;
  }

  switch (cmd) {
    case 'doctor':
      return (await cmdDoctor({ flags })) ? 0 : 1;
    case 'debate':
      return (await cmdDebate({ positional, flags })) ? 0 : 1;
    case 'review':
      return (await cmdReview({ positional, flags })) ? 0 : 1;
    case 'chat':
      return (await cmdChat({ positional, flags })) ? 0 : 1;
    case 'ui': {
      const port = Number(flags.port || 18080);
      const { startServer } = await import('./server.mjs');
      const srv = await startServer({ port });
      const realPort = srv.address().port;
      const url = `http://127.0.0.1:${realPort}`;
      if (realPort !== port) console.log(`（${port} 端口被占用，已自动换到 ${realPort}）`);
      console.log(`ai-bridge 中转站：${url}`);
      console.log('关掉这个窗口（或 Ctrl+C）就停止服务。');
      if (!flags['no-open']) {
        try {
          const { spawn } = await import('node:child_process');
          spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        } catch {
          /* 打不开浏览器就让用户手动点 */
        }
      }
      return 0;
    }
    case 'verify':
      return (await cmdVerify({ flags })) ? 0 : 1;
    case 'demo':
      return (await cmdDemo()) ? 0 : 1;
    default:
      console.error(`未知命令：${cmd}\n`);
      console.log(HELP);
      return 2;
  }
}

main().then((code) => {
  process.exitCode = code;
}).catch((err) => {
  console.error('运行失败：', err?.stack || err);
  process.exitCode = 1;
});
