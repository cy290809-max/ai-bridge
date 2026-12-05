// 互相对论：两个 AI 针对同一个问题交换观点、互相挑错、共同改好同一份结论，
// 直到双方都打出 AGREE（且说法已经基本一致）才算完；否则到轮数上限就如实报告"没谈拢"。
import { join } from 'node:path';
import { writeTextFile, parseVerdict, similarity, shorten } from '../util/text.mjs';
import { createSession, askOnce } from './common.mjs';

const SYSTEM = `你在一场两个 AI 之间的辩论里。规则：
1. 不要迎合对方，也不要为了赢而赢；只认证据、逻辑、可执行性。
2. 对方说对的地方要明确承认，并说明你据此改了什么。
3. 改变立场必须写清是被哪一条说服的。
4. 不要复述整个问题，不要客套，直接给内容。`;

function round1Prompt({ question, self, other, persona }) {
  return [
    `【问题】`,
    question,
    ``,
    `【你的身份】${persona || `${self}（另一方是 ${other}）`}`,
    ``,
    `【本轮要求】先独立给出你的第一版判断，不要猜测 ${other} 会怎么说。`,
    ``,
    `【输出格式】严格按下面四段，不要加别的标题：`,
    `立场：<一句话说清你的主张>`,
    `要点：`,
    `- 1. <论点 + 依据>`,
    `- 2. <论点 + 依据>`,
    `- 3. <论点 + 依据>`,
    `保留意见：<你自己觉得最可能被对方打掉的地方>`,
  ].join('\n');
}

function roundNPrompt({ question, self, other, ownPrev, otherPrev }) {
  return [
    `【问题】`,
    question,
    ``,
    `【对方（${other}）上一轮原话】`,
    otherPrev,
    ``,
    `【你自己（${self}）上一轮原话】`,
    ownPrev,
    ``,
    `【本轮要求】`,
    `1. 逐条回应对方的论点，指明是对方的第几条：要么给出反驳理由，要么明确接受并说明原因。`,
    `2. 据此写出你修改后的立场（如果没变就说没变，并说明为什么对方的批评不成立）。`,
    `3. 只有当你认为双方已无**实质**分歧时，最后一行只写 AGREE；剩下纯粹是措辞/详略差异不算分歧——那部分交给合并方统一，不要为它判 DISAGREE。只要还有会导致落地做法不同的分歧（做不做、先做哪个、判据是什么），就写 DISAGREE。`,
    ``,
    `【输出格式】严格按下面四段：`,
    `逐条回应：`,
    `- 对第 X 条：<反驳理由 或 接受+原因>`,
    `修改后立场：<一段话说清>`,
    `仍存在的分歧：<没有就写"无">`,
    `AGREE 或 DISAGREE（单独一行，只写这一个词）`,
  ].join('\n');
}

function synthPrompt({ question, aText, bText, aName, bName, converged }) {
  const head = converged
    ? `【任务】两人已经达成一致。把两份立场合并成**一份**可以直接拿去用的结论，不要写"双方都认为"这种转述，直接给结论本身。`
    : `【任务】两人跑满轮数仍未完全一致。请先写出一份可以拿去用的结论（对已一致的部分直接给结论），再把**真正还没谈拢的分歧**单独列清楚，并给出你作为第三方的判断。`;
  return _synthBody({ question, aText, bText, aName, bName, head });
}

function _synthBody({ question, aText, bText, aName, bName, head }) {
  return [
    `【问题】`,
    question,
    ``,
    `【${aName} 的最终立场】`,
    aText,
    ``,
    `【${bName} 的最终立场】`,
    bText,
    ``,
    head,
    `【输出格式】`,
    `# 结论`,
    `<一段话的总判断>`,
    `## 关键理由`,
    `- ...`,
    `## 落地要点`,
    `- ...`,
    `## 仍未解决 / 需要验证`,
    `- ...（没有就写"无"）`,
    `## 双方仍未谈拢的分歧`,
    `- ...（已完全一致就写"无"）`,
  ].join('\n');
}

export async function runDebate({
  question,
  agents, // [adapterA, adapterB]
  synthAgent,
  maxRounds = 4,
  convergeAt = 0.5,
  session,
  verbose = true,
  workdir,
}) {
  const [a, b] = agents;
  const sess = session || createSession({
    kind: 'debate',
    title: question.slice(0, 30),
    plan: `${a.label} ↔ ${b.label}（最多 ${maxRounds} 轮）`,
  });

  const state = new Map([
    [a.id, { adapter: a, name: a.label, own: '', verdict: null, dropped: false }],
    [b.id, { adapter: b, name: b.label, own: '', verdict: null, dropped: false }],
  ]);

  let converged = false;
  let round = 0;
  let roundsUsed = 0;
  const log = [];

  for (round = 1; round <= maxRounds; round++) {
    roundsUsed = round;
    if (verbose) process.stdout.write(`\n【第 ${round} 轮】\n`);
    for (const me of [a, b]) {
      const mine = state.get(me.id);
      const theirs = state.get(me === a ? b.id : a.id);
      if (mine.dropped) continue;

      const prompt =
        round === 1
          ? round1Prompt({ question, self: mine.name, other: theirs.name })
          : roundNPrompt({
              question,
              self: mine.name,
              other: theirs.name,
              ownPrev: mine.own,
              otherPrev: theirs.own,
            });

      const meta = { phase: 'debate', round, name: mine.name, other: theirs.name };
      const res = await askOnce(
        me,
        { prompt, system: SYSTEM, meta, timeoutMs: 240000, cwd: workdir },
        { session: sess, verbose, meta },
      );
      if (!res.ok) {
        mine.dropped = true;
        log.push({ round, speaker: mine.name, error: res.error.message });
        continue;
      }
      mine.own = res.text;
      mine.verdict = parseVerdict(res.text);
      log.push({ round, speaker: mine.name, verdict: mine.verdict, chars: res.text.length, ms: res.ms });
    }

    const A = state.get(a.id);
    const B = state.get(b.id);
    if (A.dropped || B.dropped) {
      if (verbose) process.stdout.write(`\n⚠️ 有一方掉线，停止辩论。\n`);
      break;
    }
    const bothAgree = A.verdict === 'AGREE' && B.verdict === 'AGREE';
    const sim = similarity(A.own, B.own);
    if (round === 1) {
      // 第 1 轮是各自独立表态，本来就没见过对方观点，不拿它判收敛
      if (verbose) process.stdout.write(`\n（第 1 轮各自独立表态，不做收敛判定，进入互相挑错）\n`);
      continue;
    }
    if (bothAgree) {
      converged = true;
      if (verbose) {
        process.stdout.write(
          `\n✅ 第 ${round} 轮双方都 AGREE，判定谈拢（措辞相似度 ${sim.toFixed(2)}，仅作记录；差异交给合并方对齐）\n`,
        );
      }
      break;
    }
    if (round < maxRounds) {
      if (verbose) {
        process.stdout.write(
          `\n（分歧仍在：${A.name}=${A.verdict || '未按格式标立场'} / ${B.name}=${B.verdict || '未按格式标立场'}，继续下一轮）\n`,
        );
      }
    }
  }

  // 合并成成品
  let result = null;
  let synthErr = null;
  const A = state.get(a.id);
  const B = state.get(b.id);
  if (A.own && B.own) {
    if (verbose) process.stdout.write(`\n【合并结论】负责人：${synthAgent?.label || '（无）'}\n`);
    const sres = synthAgent
      ? await askOnce(
          synthAgent,
          {
            prompt: synthPrompt({ question, aText: A.own, bText: B.own, aName: A.name, bName: B.name, converged }),
            system: SYSTEM,
            meta: { phase: 'synth', round: roundsUsed },
            timeoutMs: 240000,
            cwd: workdir,
          },
          { session: sess, verbose, meta: { phase: 'synth', round: roundsUsed } },
        )
      : null;
    if (sres?.ok) result = sres.text;
    else if (sres) synthErr = sres.error.message;
  }
  if (!result) {
    // 合并失败就退化成"把双方最终立场并排放"
    result = [
      `# 结论（自动降级：合并步骤未完成）`,
      ``,
      `## ${A.name} 的最终立场`,
      A.own || '（无）',
      ``,
      `## ${B.name} 的最终立场`,
      B.own || '（无）',
      ``,
      synthErr ? `> 合并失败原因：${shorten(synthErr, 200)}` : '',
    ].join('\n');
  }

  const outPath = join(sess.dir, 'result.md');
  writeTextFile(
    outPath,
    [
      `# 结论：${question}`,
      ``,
      `- 是否谈拢：${converged ? '是（双方 AGREE）' : '否（到轮数上限仍未一致）'}`,
      `- 轮数：${roundsUsed}`,
      `- 参与：${A.name} ↔ ${B.name}；合并：${synthAgent?.label || '无'}`,
      `- 记录：${sess.mdPath}`,
      ``,
      result,
      ``,
    ].join('\n'),
  );

  sess.add({ kind: 'note', text: `结束：converged=${converged} rounds=${roundsUsed}` });

  return { ok: converged, converged, rounds: roundsUsed, result, outPath, transcript: sess.mdPath, dir: sess.dir, log, states: { a: A, b: B } };
}
