/**
 * 4.4.37：EPUB 一章被拆成多个 spine 文档时的「续篇」判定（纯函数，便于 vitest 单测）。
 *
 * 背景：calibre 等工具会把一章切成 `xxx_split_000.html` / `xxx_split_001.html`
 * 两个（甚至多个）spine 文档，而 toc.ncx / nav.xhtml 只指向 split_000。
 * 旧逻辑把目录里没有的 spine 文档全部补成新章节 → split_001 的内容其实还是正文，
 * 但 deriveChapterTitle 只能取到文档 `<title>`（通常是书名），于是目录里冒出一串
 * "The White Tiger (2)…(9)"，真正的章节正文反而躺在这些编号条目下面。
 *
 * 判定规则（满足其一即视为上一文档的续篇，并入上一章，不再单独出现在目录里）：
 *  1. 文件名同源：`_split_000` / `_split_001`、`part1` / `part2` 这类拆卷命名；
 *  2. 内容没有自己的标题（没有 h1~h4），且 `<title>` 等于书名或与上一文档相同。
 */

/** 去掉扩展名与 `_split_NNN` / `_partN` 后缀后的同源词干 */
export function splitStem(href: string): string {
  return href
    .replace(/\\/g, '/')
    .split('#')[0]
    .split('?')[0]
    .replace(/\.[^./]+$/, '')
    .replace(/[_\-](?:split|part)[_\-]?\d+$/i, '')
    .toLowerCase();
}

/** 两个 href 是否属于同一组拆卷（`xxx_split_000` 与 `xxx_split_001`） */
export function isSameSplitFamily(href: string, prevHref: string): boolean {
  if (!href || !prevHref || href === prevHref) return false;
  return splitStem(href) === splitStem(prevHref);
}

/** 取 HTML `<title>` 的纯文本（小写、空白折叠）；没有则空串 */
export function extractHtmlTitle(head: string): string {
  const t = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!t) return '';
  return t[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 文档是否自带 h1~h4 小节标题（自带标题说明它是独立章节，不是续篇） */
export function hasOwnHeading(head: string): boolean {
  return /<h[1-4][\s>]/i.test(head);
}

/**
 * 仅凭文档内容判断 head 是否为 prevHead 的续篇。
 *
 * @param head     当前文档 HTML（头部若干字符即可）
 * @param prevHead 上一个 spine 文档 HTML；未知传 null
 * @param bookTitle 书名（OPF metadata title）
 */
export function looksLikeContinuationByContent(
  head: string,
  prevHead: string | null,
  bookTitle: string,
): boolean {
  if (hasOwnHeading(head)) return false;
  const docTitle = extractHtmlTitle(head);
  if (!docTitle) return false;

  const bt = (bookTitle || '').trim().toLowerCase();
  if (bt && docTitle === bt) return true;

  if (!prevHead) return false;
  const prevTitle = extractHtmlTitle(prevHead);
  return !!prevTitle && prevTitle === docTitle;
}
