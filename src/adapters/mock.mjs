// 离线假人：不联网、永远可用。用来验证「讨论/审查/收敛」这套流程本身是对的，
// 也用来在没有额度、没网的时候给三条真线做对照。
export function createMockAdapter({ id = 'mock', label = '离线假人 (Mock)', agreeAtRound = 3 } = {}) {
  return {
    id,
    label,
    channel: '本地假人（不调用任何 AI）',
    async available() { return true; },
    async ask({ prompt, meta = {} }) {
      const phase = meta.phase || 'chat';
      const round = meta.round || 1;
      const name = meta.name || '我';
      const other = meta.other || '对方';
      await new Promise((r) => setTimeout(r, 120));

      if (phase === 'debate') {
        if (round === 1) {
          return {
            text: [
              `立场：这件事应先满足「现在就能用」，再谈「以后更优雅」。`,
              `要点：`,
              `- 1. 缺少失败兜底：任何一路通道挂掉，整个流程就停在那里，用户只会看到卡住。`,
              `- 2. 产出没有落盘约定，双方各说各话，最后没人知道"成品"是哪个文件。`,
              `- 3. 收敛条件必须可判定，不能靠"感觉聊完了"。`,
              `保留意见：我说的第 2 条可能和"先跑通再说"冲突，如果 $${other} 有更强的理由，我会让步。`,
            ].join('\n'),
          };
        }
        if (round < agreeAtRound) {
          return {
            text: [
              `逐条回应 $${other}：`,
              `- 对第 1 条：接受——失败必须降级而不是中断，我改。`,
              `- 对第 2 条：部分接受，但要求保留"每条消息先写日志再继续"的顺序。`,
              `修改后立场：先跑通，同时把兜底与落盘写进最小实现里。`,
              `DISAGREE`,
            ].join('\n'),
          };
        }
        return {
          text: [
            `逐条回应 $${other}：这一轮没有发现新的实质分歧。`,
            `修改后立场：先跑通，兜底与落盘是必需项，其余延后。`,
            `AGREE`,
          ].join('\n'),
        };
      }

      if (phase === 'review') {
        if (round === 1) {
          return {
            text: [
              `裁决：CHANGES`,
              `问题清单：`,
              `- [高] 缺少错误处理：任一通道失败后没有降级或重试，整个流程会静默停住。`,
              `- [中] 文件路径写死成绝对路径，换机器就废；应使用相对产物目录。`,
              `- [低] 输出里没有任何"下一步怎么做"的提示。`,
            ].join('\n'),
          };
        }
        return {
          text: [`裁决：PASS`, `问题清单：`, `- 无阻断问题；上轮的 [低] 项继续保持现状即可。`].join('\n'),
        };
      }

      if (phase === 'synth') {
        return {
          text: [
            `# 结论`,
            `先保证整条链路能跑、故障能降级，再谈分工是否优雅；落盘约定和可判定的收敛条件是必需品。`,
            ``,
            `## 关键理由`,
            `- 缺兜底会让一处故障表现为"整体卡住"，用户无法判断是哪一环的错。`,
            `- 没有落盘约定时，双方各说各话，"成品"到底指哪个文件无人能指认。`,
            ``,
            `## 落地要点`,
            `- 每条消息先写日志再继续；单路失败只丢这一路。`,
            `- 文件用统一块格式落盘，路径相对项目根目录。`,
            `- 收敛条件写成机器可判定的标记（AGREE / PASS）。`,
            ``,
            `## 仍未解决 / 需要验证`,
            `- 上游限流下的最坏时延未知，需实测。`,
          ].join('\n'),
        };
      }

      if (phase === 'write') {
        return {
          text: [
            `已按任务产出。`,
            `<<<FILE path="artifacts/mock-note.md">>>`,
            `# 说明`,
            ``,
            `这是 ${name} 按任务写出的成品草稿。`,
            ``,
            `- 目标：${(meta.task || '').slice(0, 60)}`,
            `- 说明：离线假人产出，仅用于验证流程。`,
            `<<<END>>>`,
          ].join('\n'),
        };
      }

      return { text: `（离线假人）收到：${String(prompt).slice(0, 80)}` };
    },
  };
}
