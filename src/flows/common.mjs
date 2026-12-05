// 一场协作的"记忆"：每条消息先落盘再继续，跑到一半崩了也能回看。
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDir } from '../config.mjs';
import { fmtMs, shorten, timestampId, slugify } from '../util/text.mjs';
import { withRetry } from '../util/proc.mjs';

export function createSession({ kind, title, plan }) {
  const id = `${timestampId()}-${slugify(title, kind)}`;
  const dir = runDir(id);
  const jsonlPath = join(dir, 'messages.jsonl');
  const mdPath = join(dir, 'transcript.md');
  writeFileSync(jsonlPath, '', 'utf8');
  writeFileSync(
    mdPath,
    [
      `# ${kind === 'debate' ? '互相对论' : kind === 'review' ? '分工协作' : '会话'}：${title}`,
      ``,
      `- 会话目录：\`${dir}\``,
      `- 开始时间：${new Date().toLocaleString('zh-CN')}`,
      plan ? `- 参与方：${plan}` : '',
      ``,
      `---`,
      ``,
    ]
      .filter((l) => l !== '')
      .join('\n') + '\n',
    'utf8',
  );

  function add(entry) {
    const rec = { at: new Date().toISOString(), ...entry };
    appendFileSync(jsonlPath, JSON.stringify(rec) + '\n', 'utf8');
    if (entry.kind === 'turn') {
      appendFileSync(
        mdPath,
        [
          `## 第 ${entry.round} 轮 · ${entry.speaker}（${fmtMs(entry.ms)}）`,
          ``,
          entry.text.trim(),
          ``,
          `---`,
          ``,
        ].join('\n'),
        'utf8',
      );
    } else if (entry.kind === 'note') {
      appendFileSync(mdPath, `> ${entry.text}\n\n`, 'utf8');
    } else if (entry.kind === 'error') {
      appendFileSync(mdPath, `> ⚠️ ${entry.speaker} 出错：${entry.text}\n\n`, 'utf8');
    }
    return rec;
  }

  return { id, dir, jsonlPath, mdPath, add };
}

/**
 * 问一个通道：带重试、带日志、带进度显示。
 * 返回 {ok, text, ms, error}，绝不因为某一路挂了就把整场跑挂。
 */
export async function askOnce(agent, req, { session, meta, verbose = true, retries = 3, label }) {
  const who = label || agent.label;
  const started = Date.now();
  if (verbose) process.stdout.write(`   ${who} 思考中… `);

  try {
    const res = await withRetry(() => agent.ask(req), {
      tries: retries,
      baseDelayMs: 12000,
      onRetry: ({ attempt, wait, err }) => {
        if (verbose) process.stdout.write(`\n   ⏳ ${who} 第 ${attempt} 次受限/超时，${Math.round(wait / 1000)}s 后重试（${err.code}）… `);
        session?.add({ kind: 'note', text: `${who} 第 ${attempt} 次重试：${err.message}` });
      },
    });
    const ms = res.ms ?? Date.now() - started;
    session?.add({
      kind: 'turn',
      speaker: who,
      round: meta?.round ?? 0,
      phase: meta?.phase,
      text: res.text,
      ms,
      channel: agent.channel,
    });
    if (verbose) process.stdout.write(`${fmtMs(ms)}\n`);
    return { ok: true, text: res.text, ms };
  } catch (err) {
    const ms = Date.now() - started;
    session?.add({
      kind: 'error',
      speaker: who,
      round: meta?.round ?? 0,
      phase: meta?.phase,
      text: err.message,
      code: err.code,
    });
    if (verbose) process.stdout.write(`失败（${fmtMs(ms)}）：${shorten(err.message, 160)}\n`);
    return { ok: false, error: err, ms };
  }
}
