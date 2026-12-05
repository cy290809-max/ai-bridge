// 分工协作：一个干活（写代码/写文档），另一个审查；审查不过就打回重做，
// 直到审查方给出 PASS 或到达次数上限。成品直接落在磁盘上，能拿去用。
import { join, resolve } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { writeTextFile, parseVerdict, parseFileBlocks, stripFileBlocks, slugify, shorten } from '../util/text.mjs';
import { createSession, askOnce } from './common.mjs';

const WRITER_SYSTEM = `你是一名要把活干完的工程师/作者。规则：
1. 直接给最终成品，不要写"接下来我会…"这类过程话。
2. 每个文件用下面格式输出（可多个，路径相对项目目录）：
<<<FILE path="相对路径">>>
文件内容
<<<END>>>
3. 文件块之外最多写一句话说明。不要输出 diff，要输出整份文件。
4. 拿不准的地方标 TODO，不要编造事实、不要假装跑过。`;

const REVIEWER_SYSTEM = `你是一名严格但讲理的审查者。规则：
1. 以"这份东西能不能直接拿去用"为标准，不从风格上挑刺。
2. 每条问题都必须给出具体改法，不要只说"建议优化"。
3. 存在会让成品直接用不了的错误（跑不起来、事实错、关键内容缺失、自相矛盾）就必须给 CHANGES。`;

function writerPrompt({ task, round, issues, files }) {
  if (round === 1) {
    return [
      `【任务】`,
      task,
      ``,
      `【交付要求】`,
      `- 直接产出可用的成品（能跑/能读/能交）。`,
      `- 用 <<<FILE path="...">>> 包装每个文件，路径相对项目根目录。`,
      `- 除文件块外只写一句话。`,
    ].join('\n');
  }
  return [
    `【任务】`,
    task,
    ``,
    `【审查方上一轮的意见】`,
    issues || '（无）',
    ``,
    `【你上一轮已经落盘的文件（当前磁盘内容）】`,
    files.map((f) => `--- ${f.path} ---\n${f.content.slice(0, 24000)}`).join('\n\n') || '（无）',
    ``,
    `【本轮要求】`,
    `1. 逐条处理审查意见：采纳的说明改了什么，不采纳的说明为什么。`,
    `2. 然后给出修好后的完整文件（整份重写，不要只给改动片段）。`,
  ].join('\n');
}

function reviewerPrompt({ task, files }) {
  const BUDGET = 24000; // 单文件内联上限，省得撑爆上下文
  const body = files
    .map((f) => {
      const cut = f.content.length > BUDGET;
      return [
        `--- ${f.path} ---`,
        f.content.slice(0, BUDGET),
        cut ? `…（此处被截断，本文件共 ${f.content.length} 字符；需要看完整内容请自己读 ${f.abs}）` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');

  return [
    `【任务】`,
    task,
    ``,
    `【被审查的成品】`,
    `下面就是把磁盘上的完整内容（除非明确标注"被截断"）。**不需要读文件工具也能审**，`,
    `如果本机命令执行被沙箱拦住，就直接依下面的内容逐行审，不要因此拒判。`,
    ``,
    `文件清单：`,
    files.map((f) => `- ${f.path}（${f.content.length} 字符）`).join('\n'),
    ``,
    `【文件全文】`,
    body,
    ``,
    `【输出格式】严格照抄这个结构，第一行必须是裁决：`,
    `裁决：PASS`,
    `问题清单：`,
    `- [严重度 高/中/低] 文件:大致位置 —— 问题 —— 具体改法`,
    `（裁决只能填 PASS 或 CHANGES 二选一；能直接用就 PASS，问题清单写"无"）`,
  ].join('\n');
}

export async function runReview({
  task,
  writer,
  reviewer,
  maxLoops = 3,
  workdir,
  outName,
  session,
  verbose = true,
}) {
  const cwd = workdir || process.cwd();
  const sess = session || createSession({
    kind: 'review',
    title: task.slice(0, 30),
    plan: `${writer.label} 写 → ${reviewer.label} 审（最多 ${maxLoops} 轮）`,
  });

  const files = new Map(); // relPath → {path, abs, content}
  let verdict = null;
  let loop = 0;
  let issues = '';
  const history = [];

  for (loop = 1; loop <= maxLoops; loop++) {
    if (verbose) process.stdout.write(`\n【第 ${loop} 轮 · ${writer.label} 写】\n`);
    const wres = await askOnce(
      writer,
      {
        prompt: writerPrompt({ task, round: loop, issues, files: [...files.values()] }),
        system: WRITER_SYSTEM,
        meta: { phase: 'write', round: loop, task },
        timeoutMs: 300000,
        cwd,
      },
      { session: sess, verbose, meta: { phase: 'write', round: loop } },
    );
    if (!wres.ok) {
      history.push({ loop, stage: 'write', error: wres.error.message });
      break;
    }

    const blocks = parseFileBlocks(wres.text);
    if (blocks.length) {
      for (const blk of blocks) {
        const rel = blk.path.replace(/^[./\\]+/, '');
        const abs = resolve(cwd, rel);
        writeTextFile(abs, blk.content);
        files.set(rel, { path: rel, abs, content: blk.content });
        if (verbose) process.stdout.write(`   ↳ 写入 ${rel}（${blk.content.length} 字符）\n`);
      }
    } else {
      // 没按格式给文件：整段兜成一份 markdown，保证成果不丢
      const rel = outName || `artifacts/${slugify(task)}.md`;
      const abs = resolve(cwd, rel);
      writeTextFile(abs, wres.text);
      files.set(rel, { path: rel, abs, content: wres.text });
      if (verbose) process.stdout.write(`   ↳ 未按文件格式输出，已整体存为 ${rel}\n`);
    }

    if (verbose) process.stdout.write(`【第 ${loop} 轮 · ${reviewer.label} 审】\n`);
    const rres = await askOnce(
      reviewer,
      {
        prompt: reviewerPrompt({ task, files: [...files.values()] }),
        system: REVIEWER_SYSTEM,
        meta: { phase: 'review', round: loop },
        timeoutMs: 300000,
        cwd,
      },
      { session: sess, verbose, meta: { phase: 'review', round: loop } },
    );
    if (!rres.ok) {
      history.push({ loop, stage: 'review', error: rres.error.message });
      verdict = null;
      break;
    }

    verdict = parseVerdict(rres.text);
    const issuesText = stripFileBlocks(rres.text);
    history.push({ loop, stage: 'review', verdict });
    if (verdict === 'PASS') {
      if (verbose) process.stdout.write(`\n✅ 审查通过（第 ${loop} 轮）\n`);
      break;
    }
    if (verdict === 'UNKNOWN') {
      // 审查方明确说"没法审"：把它自己给的理由原文打回去，让写手自己先补
      if (verbose) process.stdout.write(`\n⚠️ 审查方拒绝裁决（UNKNOWN），把它的理由打回给写手\n`);
      verdict = 'CHANGES';
    } else if (verdict !== 'CHANGES') {
      // 审查方连格式都没给：把整段当问题清单打回去
      if (verbose) process.stdout.write(`\n⚠️ 审查没有给出明确裁决，按"需要修改"处理\n`);
      verdict = 'CHANGES';
    }
    issues = issuesText;
    sess.add({ kind: 'note', text: `第 ${loop} 轮打回：${shorten(issuesText, 400)}` });
  }

  const passed = verdict === 'PASS';
  const summaryPath = join(sess.dir, 'result.md');
  writeTextFile(
    summaryPath,
    [
      `# 成果：${task}`,
      ``,
      `- 结果：${passed ? '审查通过，可直接用' : `未通过（跑满 ${maxLoops} 轮 / 中途出错）`}`,
      `- 分工：${writer.label} 写 → ${reviewer.label} 审`,
      `- 轮数：${history.length}`,
      ``,
      `## 成品文件`,
      [...files.values()].map((f) => `- \`${f.abs}\`（${f.content.length} 字符）`).join('\n') || '（无）',
      ``,
      `## 过程记录`,
      `- 对话记录：${sess.mdPath}`,
      ``,
    ].join('\n'),
  );

  return {
    ok: passed,
    verdict,
    loops: history.length,
    files: [...files.values()],
    summaryPath,
    transcript: sess.mdPath,
    dir: sess.dir,
    history,
  };
}
