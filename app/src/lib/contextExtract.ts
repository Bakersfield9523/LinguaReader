/**
 * 原文语境（单词本 context / AI 上下文）的句级提取。
 *
 * 背景：旧实现把「目标词所在段落」整段抓进单词本（PDF 兜底甚至整段 300 字符），
 * 且 PDF 侧从 WordBox.text 拼文本时把 \p{S}（∈ ∀ ∑ ∫ ≤ ≥ ≠ → ∞ 等数学符号）
 * 全部排除，导致数学书语境支离破碎、句点稀少又反过来让切句失败 → 抓整段。
 *
 * 本模块只负责「给定完整原始文本 + 目标词偏移 → 返回紧凑的单句」：
 *  1. 按句子边界切，排除小数点 / 常见缩写 / 句点后小写 等误判；
 *  2. 结果超长时退化为以目标词为中心的紧凑窗口，绝不返回整段；
 *  3. 只折叠连续空白，绝不删除标点或符号（数学符号原样保留）。
 *
 * 纯函数、无 DOM / pdfjs 依赖，便于 vitest 单测。
 */

/** 语境最大长度。超过则以目标词为中心收紧窗口，不再向外扩句。 */
export const CONTEXT_MAX_LEN = 200;

const SENTENCE_END_RE = /[.!?。！？]/;

/**
 * 常见缩写（数学 / 学术文本高频）。这些词后的句点不是句子结束，
 * 否则 "e.g. ..." / "Thm. 2.3 ..." / "et al. ..." 会把句子切碎。
 */
const ABBREV_RE = /(?:e\.g|i\.e|etc|cf|vs|Fig|Thm|Prop|Def|Cor|Lem|Eq|Ref|Sec|Ch|No|vol|pp?|approx|resp|w\.r\.t|Dr|Mr|Mrs|Ms|Prof|St|et al)\.$/i;

/** 判断 text[i] 是否为真正的句子边界。 */
function isSentenceBreak(text: string, i: number): boolean {
  const ch = text[i];
  if (ch === '\n') return true;
  if (!ch || !SENTENCE_END_RE.test(ch)) return false;

  // 句末标点后必须跟空白（或文本结束），否则是 "3.14" / "x.y" / "f(x).g" 之类。
  const next = text[i + 1];
  if (next !== undefined && !/\s/.test(next)) return false;

  if (ch !== '.') return true;

  // 小数点：前一个字符和下一个非空字符都是数字 → 不是句末。
  const after = text.slice(i + 1).replace(/^\s+/, '')[0];
  const prev = text[i - 1];
  if (prev && /\d/.test(prev) && after && /\d/.test(after)) return false;

  // 缩写词尾的句点。
  const head = text.slice(Math.max(0, i - 14), i + 1);
  if (ABBREV_RE.test(head)) return false;

  // 句点后跟小写字母（含数学变量名）时保守地不切，避免把公式 / 从句切断。
  if (after && /[a-z]/.test(after)) return false;

  return true;
}

/**
 * 从完整文本中截取包含目标词的单个句子，保留所有原始标点与数学符号。
 *
 * @param fullText   原始文本（PDF 侧由原始 textContent item 重建，含符号）
 * @param targetStart 目标词在 fullText 中的起始偏移
 * @param targetLen   目标词长度
 * @param maxLen      返回串上限，默认 CONTEXT_MAX_LEN
 */
export function extractContextSentence(
  fullText: string,
  targetStart: number,
  targetLen: number,
  maxLen: number = CONTEXT_MAX_LEN,
): string {
  if (!fullText) return '';
  const s = Math.max(0, Math.min(targetStart, fullText.length));
  const e = Math.min(fullText.length, s + Math.max(1, targetLen));

  // 1) 向前找最近句子边界
  let start = 0;
  for (let i = s - 1; i >= 0; i--) {
    if (isSentenceBreak(fullText, i)) {
      start = i + 1;
      while (start < s && /\s/.test(fullText[start])) start++;
      break;
    }
  }

  // 2) 向后找最近句子边界
  let end = fullText.length;
  for (let i = e; i < fullText.length; i++) {
    if (isSentenceBreak(fullText, i)) {
      end = i + 1;
      break;
    }
  }

  // 折叠连续空白（保留符号本身），符号 / 标点一律不动。
  const needle = fullText.slice(s, e).replace(/\s+/g, ' ').trim();
  let sentence = fullText.slice(start, end).replace(/\s+/g, ' ').trim();
  if (!sentence) return needle;

  const found = needle ? sentence.indexOf(needle) : -1;
  const targetInSentence = found >= 0 ? found : Math.max(0, s - start);

  // 3) 超长 → 以目标词为中心收紧到紧凑窗口，绝不返回整段。
  if (sentence.length > maxLen) {
    const half = Math.floor(maxLen / 2);
    let ws = Math.max(0, targetInSentence - half);
    let we = Math.min(sentence.length, targetInSentence + half);
    // 向完整词边界收缩，避免把单词腰斩。
    if (ws > 0) {
      const sp = sentence.indexOf(' ', ws);
      if (sp !== -1 && sp < targetInSentence) ws = sp + 1;
    }
    if (we < sentence.length) {
      const sp = sentence.lastIndexOf(' ', we);
      if (sp > targetInSentence) we = sp;
    }
    sentence = sentence.slice(ws, we).trim();
  }

  return sentence;
}
