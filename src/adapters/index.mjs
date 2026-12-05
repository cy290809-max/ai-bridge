import { createClaudeAdapter } from './claude.mjs';
import { createCodexAdapter } from './codex.mjs';
import { createDshAdapter } from './dsh.mjs';
import { createMockAdapter } from './mock.mjs';

const FACTORIES = {
  claude: (cfg) => createClaudeAdapter(cfg),
  codex: (cfg) => createCodexAdapter(cfg),
  dsh: (cfg) => createDshAdapter(cfg),
  mock: () => createMockAdapter(),
};

export const KNOWN_AGENTS = Object.keys(FACTORIES);

/** 只有探测到可执行文件的通道才进候选表（mock 永远在）。 */
export function createAgents(cfg, { include } = {}) {
  const map = new Map();
  for (const id of KNOWN_AGENTS) {
    if (include && !include.includes(id)) continue;
    try {
      map.set(id, FACTORIES[id](cfg));
    } catch (err) {
      // 某个通道构造失败不该拖垮整体
      map.set(id, {
        id,
        label: id,
        channel: '不可用',
        async available() { return `初始化失败：${err.message}`; },
        async ask() { throw Object.assign(new Error(err.message), { code: 'UNAVAILABLE' }); },
      });
    }
  }
  return map;
}

export function resolveAgent(agents, id) {
  const a = agents.get(id);
  if (!a) {
    throw new Error(`未知通道 "${id}"。可用：${[...agents.keys()].join(', ')}`);
  }
  return a;
}
