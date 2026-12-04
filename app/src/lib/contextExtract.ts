/**
 * 原文语境（单词本 context / AI 上下文）提取。
 *
 * 演革：
 *  - 4.4.33 及以前：抓「目标词所在段落」整段（PDF 兜底整段截 300 字符），太长。
 *  - 4.4.34：改为只取单句，但用「200 字符硬上限 + 以词为中心切窗口」实现，
 *    句子一旦超过 200 字符就被**从中间切断**（学术 / 数学书里极常见）→ 用户反馈
 *    「容易把完整的句子截断」。
 *  - 4.4.36（本版）：**句子是原子单位**。先分句，再整句装配：
 *      · 目标句必完整，绝不切半句；
 *      · 预算有余才追加前 / 后各一句，装不下就整句省略并标 `…`；
 *      · 目标句自身超过硬上限（说明分句失败）才退化为居中窗口。
 *
 * 分句器的两条关键规则（旧版「不智能」的根源）：
 *  1. 单个 `\n` **不是**句界（TXT / EPUB 的硬换行，一句话被折成多行）；
 *     只有空行（`\n` + 可选空白 + `\n`）才是段落边界。
 *  2. 句末标点后面允许跟右引号 / 右括号（`?"`、`.)`），否则英文对白类文本
 *     永远切不开句，反而把下一句粘进来。
 *
 * 纯函数、无 DOM / pdfjs 依赖，便于 vitest 单测。
 */

/** 邻句模式的字符预算：装得下整句才追加，绝不为了凑长度切半句。 */
export const CONTEXT_BUDGET = 400;

/** 硬上限：目标句自身超过它就说明分句失败（多半是整段无标点），退化为居中窗口。 */
export const CONTEXT_HARD_MAX = 800;

/** 旧接口默认上限，仅 `extractContextSentence()` 兼容用。 */
export const CONTEXT_MAX_LEN = 200;

/** 拉丁句末标点（含省略号）。 */
const LATIN_END_RE = /[.!?…]/;
/** 中日韩句末标点。 */
const CJK_END_RE = /[。！？]/;
/** 可以跟在句末标点后面的闭合符号。 */
const CLOSER_RE = /["'”’)\]】」』]/;
/** 常见缩写（数学 / 学术文本高频），其后的句点不是句子结束。 */
const ABBREV_RE =
  /(?:e\.g|i\.e|etc|cf|vs|Fig|fig|Thm|thm|Prop|prop|Def|def|Cor|cor|Lem|lem|Eq|eq|Ref|ref|Sec|sec|Ch|ch|No|vol|Vol|approx|resp|w\.r\.t|Dr|Mr|Mrs|Ms|Prof|St|al)\.$/u;

function isSpace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

/** 从 from 起第一个非空白字符（不复制子串，避免长文本 O(n²)）。 */
function nextNonSpace(text: string, from: number): string | undefined {
  for (let i = from; i < text.length; i++) {
    if (!isSpace(text[i])) return text[i];
  }
  return undefined;
}

/** 从 from 起第一个非空白字符的下标。 */
function indexOfNonSpace(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (!isSpace(text[i])) return i;
  }
  return -1;
}

/**
 * 判断 text[i] 起的句末标点是否构成真正的句子边界。
 * @returns 句子结束位置（不含）；不是边界返回 -1
 */
function sentenceEndAt(text: string, i: number): number {
  const ch = text[i];
  if (!ch) return -1;

  const isCjk = CJK_END_RE.test(ch);
  const isLatin = LATIN_END_RE.test(ch);
  if (!isCjk && !isLatin) return -1;

  // 吞掉紧跟句末标点的右引号 / 右括号："...?" / "...)."
  let end = i + 1;
  while (end < text.length && CLOSER_RE.test(text[end])) end++;

  if (isCjk) return end;

  // 后面必须是空白或文本结束，否则是 3.14 / x.y / U.S.A / f(x).g 之类
  if (end < text.length && !isSpace(text[end])) return -1;

  const after = nextNonSpace(text, end);

  if (ch === '…') {
    // 省略号：只有后面接大写字母 / 引号 / 结尾时才当句末（"…and so on…" 是句中）
    return !after || /[\p{Lu}"'“‘(\[]/u.test(after) ? end : -1;
  }

  if (ch !== '.') return end;

  const prev = text[i - 1];

  // 小数点：前后都是数字
  if (prev && /\d/.test(prev) && after && /\d/.test(after)) return -1;

  const head = text.slice(Math.max(0, i - 14), i + 1);
  // 缩写词尾的句点
  if (ABBREV_RE.test(head)) return -1;
  // 人名首字母（J. R. R. Tolkien）：
  //  · 后面紧跟另一个「大写字母 + 句点」（J. R. …）→ 是首字母串，不切；
  //  · 自己已经处在一串首字母中间（… R. R. Tolkien 的最后一个 R.）→ 也不切。
  // ⚠️ 不能简单用「单个大写字母 + 句点」判据 —— 数学书里 "for a set K. Then…" 极常见，
  // 那样会把真正的句末吞掉，导致两句粘连。
  const p = indexOfNonSpace(text, end);
  if (prev && /\p{Lu}/u.test(prev) && p >= 0 && /\p{Lu}/u.test(text[p]) && text[p + 1] === '.') {
    return -1;
  }
  const headRun = text.slice(Math.max(0, i - 8), i + 1);
  if (/\p{Lu}\.\s+\p{Lu}\.$/u.test(headRun)) return -1;
  // 句点后跟小写字母（含数学变量名）时保守地不切，避免把公式 / 从句切断
  if (after && /\p{Ll}/u.test(after)) return -1;

  return end;
}

/** 是否为空行（段落边界）：`\n` + 可选空白 + `\n`。 */
function isBlankLine(text: string, i: number): boolean {
  if (text[i] !== '\n') return false;
  let j = i + 1;
  while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) j++;
  return j < text.length && text[j] === '\n';
}

export interface SentenceSpan {
  /** 原始片段（可能带首尾空白） */
  text: string;
  /** 在原文中的起始偏移 */
  start: number;
  /** 在原文中的结束偏移（不含） */
  end: number;
}

/**
 * 把文本切成句子，保留每句在原文中的偏移。
 *
 * ⚠️ 单个换行只当空白，绝不当作句界 —— 这是 4.4.34「句子被切碎」的根源。
 */
export function splitSentences(text: string): SentenceSpan[] {
  const out: SentenceSpan[] = [];
  if (!text) return out;

  const push = (s: number, e: number) => {
    const seg = text.slice(s, e);
    if (seg.trim()) out.push({ text: seg, start: s, end: e });
  };

  let start = 0;
  let i = 0;
  while (i < text.length) {
    if (isBlankLine(text, i)) {
      push(start, i);
      let j = i;
      while (j < text.length && isSpace(text[j])) j++;
      start = j;
      i = j;
      continue;
    }
    const e = sentenceEndAt(text, i);
    if (e > 0) {
      push(start, e);
      start = e;
      i = e;
      continue;
    }
    i++;
  }
  push(start, text.length);
  return out;
}

/** 折叠连续空白（保留符号与标点本身）。 */
function tidy(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export interface ContextResult {
  /** 语境正文（可能带 `…` 表示邻句被省略） */
  text: string;
  /** 目标词所在句（用于 UI 加粗）；无法确定时为空串 */
  target: string;
}

export interface ContextOptions {
  /** 字符预算，默认 CONTEXT_BUDGET */
  budget?: number;
  /** 硬上限，默认 CONTEXT_HARD_MAX */
  hardMax?: number;
  /** 前后各取几句，默认 1；0 = 只取目标句（旧行为） */
  neighbors?: number;
}

/**
 * 取「目标词所在句 + 前后各 N 句」，整句为单位，绝不切半句。
 *
 * @param fullText    原始文本（PDF 侧由 textContent item 重建，含数学符号）
 * @param targetStart 目标词在 fullText 中的起始偏移
 * @param targetLen   目标词长度
 */
export function extractContextWithNeighbors(
  fullText: string,
  targetStart: number,
  targetLen: number,
  opts: ContextOptions = {},
): ContextResult {
  const budget = opts.budget ?? CONTEXT_BUDGET;
  const hardMax = opts.hardMax ?? CONTEXT_HARD_MAX;
  const maxNeighbors = Math.max(0, opts.neighbors ?? 1);

  if (!fullText) return { text: '', target: '' };
  const s = Math.max(0, Math.min(targetStart, fullText.length));

  const spans = splitSentences(fullText);
  if (!spans.length) return { text: '', target: '' };

  // 定位目标句：优先「包含 targetStart 的句子」，其次「起点在 targetStart 之后的最近句子」
  let ti = spans.findIndex(sp => s >= sp.start && s < sp.end);
  if (ti < 0) ti = spans.findIndex(sp => sp.start >= s);
  if (ti < 0) ti = spans.length - 1;

  const target = tidy(spans[ti].text);
  if (!target) return { text: '', target: '' };

  // 目标句自己就超过硬上限 → 分句失败，退化为以目标词为中心的窗口（唯一允许切的地方）
  if (target.length > hardMax) {
    return { text: shrinkToWindow(fullText, spans[ti], s, targetLen, hardMax), target: '' };
  }

  const parts: string[] = [target];
  let total = target.length;

  // 向前扩（优先级高于向后：指代 / 铺垫多半在前一句）
  const prevAvailable = Math.min(maxNeighbors, ti);
  let prevAdded = 0;
  for (let k = 1; k <= prevAvailable; k++) {
    const seg = tidy(spans[ti - k].text);
    if (!seg) continue;
    if (total + 1 + seg.length > budget) break;
    parts.unshift(seg);
    total += 1 + seg.length;
    prevAdded++;
  }

  // 向后扩
  const nextAvailable = Math.min(maxNeighbors, spans.length - 1 - ti);
  let nextAdded = 0;
  for (let k = 1; k <= nextAvailable; k++) {
    const seg = tidy(spans[ti + k].text);
    if (!seg) continue;
    if (total + 1 + seg.length > budget) break;
    parts.push(seg);
    total += 1 + seg.length;
    nextAdded++;
  }

  let text = parts.join(' ');
  if (prevAdded < prevAvailable) text = `… ${text}`;
  if (nextAdded < nextAvailable) text = `${text} …`;

  return { text, target };
}

/**
 * 目标句自身超长时的兜底：以目标词为中心取窗口，向词边界收缩，并用 `…` 标出被切的一侧。
 * 这是全模块**唯一**允许切断句子的地方，且只在「分句失败」时才会走到。
 */
function shrinkToWindow(
  fullText: string,
  span: SentenceSpan,
  targetStart: number,
  targetLen: number,
  maxLen: number,
): string {
  const seg = tidy(fullText.slice(span.start, span.end));
  if (seg.length <= maxLen) return seg;

  const needle = tidy(fullText.slice(targetStart, targetStart + Math.max(1, targetLen)));
  let t = needle ? seg.indexOf(needle) : -1;
  if (t < 0) t = Math.max(0, Math.min(seg.length, targetStart - span.start));

  const half = Math.floor(maxLen / 2);
  let ws = Math.max(0, t - half);
  let we = Math.min(seg.length, t + half);

  // 向完整词边界收缩，避免把单词腰斩
  if (ws > 0) {
    const sp = seg.indexOf(' ', ws);
    if (sp !== -1 && sp < t) ws = sp + 1;
  }
  if (we < seg.length) {
    const sp = seg.lastIndexOf(' ', we);
    if (sp > t) we = sp;
  }

  const head = ws > 0 ? '… ' : '';
  const tail = we < seg.length ? ' …' : '';
  return (head + seg.slice(ws, we).trim() + tail).trim();
}

/**
 * 旧接口（4.4.34）：只返回目标词所在的单句。
 * 保留是为了不破坏可能的外部调用；内部已改为走 `extractContextWithNeighbors`。
 */
export function extractContextSentence(
  fullText: string,
  targetStart: number,
  targetLen: number,
  maxLen: number = CONTEXT_MAX_LEN,
): string {
  return extractContextWithNeighbors(fullText, targetStart, targetLen, {
    budget: maxLen,
    hardMax: maxLen,
    neighbors: 0,
  }).text;
}

/**
 * 在已存的语境串里定位「目标词所在句」的区间，供单词本加粗该句。
 * 旧记录（4.4.35 及以前存的）同样适用，无需迁移。
 */
export function findTargetSentenceSpan(
  text: string,
  word: string,
): { start: number; end: number } | null {
  if (!text || !word) return null;
  const w = word.toLowerCase().trim();
  if (!w) return null;

  const idx = text.toLowerCase().indexOf(w);
  if (idx < 0) return null;

  for (const sp of splitSentences(text)) {
    if (idx >= sp.start && idx < sp.end) return { start: sp.start, end: sp.end };
  }
  return null;
}
