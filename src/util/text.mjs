// 文本杂活：裁决识别、文件块解析、粗略相似度（判收敛用）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 找最后一行"裁决/立场"标记；模型不老实的时候也能兜住常见的变体写法。 */
export function parseVerdict(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].replace(/[*_`]/g, '');
    if (/^(裁决|结论|判决)\s*[:：]\s*(无法|未完成|不能|未给出)/.test(l)) return 'UNKNOWN';
    if (/^(裁决|结论|判决)\s*[:：]\s*(PASS|通过|CHANGES|CHANGES_REQUESTED|需要修改|不通过)/i.test(l)) {
      return /PASS|通过/i.test(l.replace(/不通过/g, '')) ? 'PASS' : 'CHANGES';
    }
    if (/^(VERDICT|DECISION)\s*[:：]\s*(PASS|CHANGES)/i.test(l)) return /PASS/i.test(l) ? 'PASS' : 'CHANGES';
    if (/^(AGREE|同意)$/i.test(l)) return 'AGREE';
    if (/^(DISAGREE|不同意)$/i.test(l)) return 'DISAGREE';
    if (/^(立场标记|收敛)\s*[:：]\s*(AGREE|DISAGREE|同意|不同意)/i.test(l)) {
      return /AGREE|同意/i.test(l) ? 'AGREE' : 'DISAGREE';
    }
  }
  return null;
}

/** 抽出 <<<FILE path="...">>> ... <<<END>>> 之间的文件内容。 */
export function parseFileBlocks(text) {
  const src = String(text || '');
  const re = /<<<FILE\s+path\s*=\s*"([^"]+)"\s*>>>\r?\n([\s\S]*?)<<<END>>>/g;
  const out = [];
  let m;
  while ((m = re.exec(src))) {
    out.push({ path: m[1].trim(), content: m[2].replace(/\s+$/, '') + '\n' });
  }
  return out;
}

export function stripFileBlocks(text) {
  return String(text || '').replace(/<<<FILE[\s\S]*?<<<END>>>/g, '').trim();
}

/** 粗糙 Jaccard：只用来判断"两者说法是否已经基本一致"，不追求精确。 */
export function similarity(a, b) {
  const tok = (s) =>
    new Set(
      String(s || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 1),
    );
  const A = tok(a);
  const B = tok(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

export function slugify(s, fallback = 'run') {
  const out = String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return out || fallback;
}

export function timestampId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function ensureDirFor(filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
}

export function writeTextFile(filePath, content) {
  ensureDirFor(filePath);
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

export function fmtMs(ms) {
  if (ms == null) return '—';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function shorten(s, n = 220) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

export function joinPath(...parts) {
  return join(...parts);
}
