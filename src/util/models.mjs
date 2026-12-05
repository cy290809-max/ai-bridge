// 问中转有哪些模型：OpenAI 风格和 Anthropic 风格都试一遍，拿不到就返回 null。
// CLI（doctor）和面板（/api/models）共用这一份，免得两边判据不一致。
export async function listModels(baseUrl, token, { timeoutMs = 6000 } = {}) {
  if (!baseUrl) return null;
  const base = String(baseUrl).replace(/\/+$/, '');
  const cands = base.endsWith('/v1') ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`];
  for (const url of cands) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        signal: ac.signal,
        headers: {
          authorization: `Bearer ${token || ''}`,
          'x-api-key': token || '',
          'anthropic-version': '2023-06-01',
        },
      });
      if (!r.ok) continue;
      const j = await r.json();
      const arr = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : null;
      if (!arr) continue;
      const ids = arr.map((m) => m && (m.id || m.name || m.model)).filter(Boolean);
      if (ids.length) return ids;
    } catch {
      /* 换下一个地址试 */
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
