import { describe, it, expect } from 'vitest';
import {
  splitStem,
  isSameSplitFamily,
  extractHtmlTitle,
  hasOwnHeading,
  looksLikeContinuationByContent,
  pickSectionHtml,
} from './epubContinuation';

describe('isSameSplitFamily — 拆卷命名', () => {
  it('calibre 的 _split_000 / _split_001 视为同组', () => {
    expect(
      isSameSplitFamily(
        'OEBPS/Text/9781848870987_06_ch01_split_001.html',
        'OEBPS/Text/9781848870987_06_ch01_split_000.html',
      ),
    ).toBe(true);
  });

  it('相邻两章（ch01 vs ch02）不是同组', () => {
    expect(
      isSameSplitFamily(
        'OEBPS/Text/9781848870987_07_ch02_split_000.html',
        'OEBPS/Text/9781848870987_06_ch01_split_000.html',
      ),
    ).toBe(false);
  });

  it('part1 / part2 也识别为同组', () => {
    expect(isSameSplitFamily('Text/book-part2.xhtml', 'Text/book-part1.xhtml')).toBe(true);
    expect(isSameSplitFamily('Text/book_part3.xhtml', 'Text/book_part2.xhtml')).toBe(true);
  });

  it('普通章节文件不会被误判', () => {
    expect(isSameSplitFamily('Text/chapter2.xhtml', 'Text/chapter1.xhtml')).toBe(false);
    expect(isSameSplitFamily('Text/notes.xhtml', 'Text/notes.xhtml')).toBe(false);
  });

  it('splitStem 去掉扩展名与编号后缀', () => {
    expect(splitStem('OEBPS/Text/9781848870987_06_ch01_split_001.html')).toBe(
      'oebps/text/9781848870987_06_ch01',
    );
  });
});

describe('extractHtmlTitle / hasOwnHeading', () => {
  it('取 <title> 文本并小写折叠', () => {
    expect(
      extractHtmlTitle('<html><head><title>The White Tiger</title></head><body>…'),
    ).toBe('the white tiger');
  });

  it('有 h1~h4 视为自带标题', () => {
    expect(hasOwnHeading('<body><h2 class="half-title">The First Night</h2></body>')).toBe(true);
    expect(hasOwnHeading('<body><p>正文段落</p></body>')).toBe(false);
  });
});

describe('looksLikeContinuationByContent — 内容判据', () => {
  const SPLIT0 = `<html><head><title>The White Tiger</title></head>
<body class="calibre"><h2 class="half-title">The First Night</h2></body></html>`;
  const SPLIT1 = `<html><head><title>The White Tiger</title></head>
<body class="calibre"><p class="fpage"> </p><p class="noindent">For the Desk of…</p></body></html>`;

  it('split_001（无标题、<title>=书名）视为续篇', () => {
    expect(looksLikeContinuationByContent(SPLIT1, SPLIT0, 'The White Tiger')).toBe(true);
  });

  it('split_000 自带 h2 标题 → 不是续篇', () => {
    expect(looksLikeContinuationByContent(SPLIT0, null, 'The White Tiger')).toBe(false);
  });

  it('有自己的 <title>（如 Chapter Five）→ 独立章节，不是续篇', () => {
    const doc = `<html><head><title>Chapter Five</title></head><body><p>text</p></body></html>`;
    expect(looksLikeContinuationByContent(doc, SPLIT1, 'The White Tiger')).toBe(false);
  });

  it('与上一文档 <title> 相同 → 视为续篇', () => {
    const book = 'some other title';
    expect(looksLikeContinuationByContent(SPLIT1, SPLIT0, book)).toBe(true);
  });

  it('无标题的页码页（cover/blank）也可并入前一文档', () => {
    const blank = `<html><head><title>The White Tiger</title></head><body><p>&nbsp;</p></body></html>`;
    expect(looksLikeContinuationByContent(blank, null, 'The White Tiger')).toBe(true);
  });
});

describe('整本书模拟：The White Tiger（calibre 拆卷 EPUB）', () => {
  // 真实 spine 顺序（22 个文档）与 toc.ncx 覆盖的 13 个文档
  const spine = [
    'titlepage.xhtml',
    'OEBPS/Text/9781848870987_01_hlf.html',
    'OEBPS/Text/9781848870987_02_tit.html',
    'OEBPS/Text/9781848870987_03_toc.html',
    'OEBPS/Text/9781848870987_04_cpy.html',
    'OEBPS/Text/9781848870987_05_ded.html',
    ...['06_ch01', '07_ch02', '08_ch03', '09_ch04', '10_ch05', '11_ch06', '12_ch07', '13_ch08'].flatMap(
      f => [`OEBPS/Text/9781848870987_${f}_split_000.html`, `OEBPS/Text/9781848870987_${f}_split_001.html`],
    ),
  ];
  const tocHrefs = new Set([
    'titlepage.xhtml',
    'OEBPS/Text/9781848870987_02_tit.html',
    'OEBPS/Text/9781848870987_03_toc.html',
    'OEBPS/Text/9781848870987_04_cpy.html',
    'OEBPS/Text/9781848870987_05_ded.html',
    ...['06_ch01', '07_ch02', '08_ch03', '09_ch04', '10_ch05', '11_ch06', '12_ch07', '13_ch08'].map(
      f => `OEBPS/Text/9781848870987_${f}_split_000.html`,
    ),
  ]);
  const BOOK_TITLE = 'The White Tiger';
  const split001 = `<html><head><title>The White Tiger</title></head><body><p>body</p></body></html>`;
  const hlf = `<html><head><title>The White Tiger</title></head><body><p class="half-title">The White Tiger</p><p>bio…</p></body></html>`;

  it('9 个缺失文档全部判为续篇 → 不会产生 The White Tiger (2)…(9)', () => {
    const continuations: string[] = [];
    for (let i = 0; i < spine.length; i++) {
      const h = spine[i];
      if (tocHrefs.has(h)) continue;
      const prev = spine[i - 1];
      const isCont =
        isSameSplitFamily(h, prev) ||
        looksLikeContinuationByContent(h.endsWith('_hlf.html') ? hlf : split001, null, BOOK_TITLE);
      if (isCont) continuations.push(h);
      else expect.unreachable(`意外判为独立章节: ${h}`);
    }
    expect(continuations).toHaveLength(9);
    expect(continuations.filter(h => h.endsWith('_split_001.html'))).toHaveLength(8);
    expect(continuations.some(h => h.endsWith('_hlf.html'))).toBe(true);
  });
});

describe('pickSectionHtml — epubjs Section.output 形态兼容（4.4.37 回归）', () => {
  it('output 为字符串（0.3.93 实际形态）直接返回', () => {
    expect(pickSectionHtml({ output: '<p>正文</p>' }, () => 'fallback')).toBe('<p>正文</p>');
  });

  it('output 为函数时调用它', () => {
    expect(pickSectionHtml({ output: () => '<p>正文</p>' }, () => 'fallback')).toBe('<p>正文</p>');
  });

  it('output 未赋值（undefined）时回退序列化 contents', () => {
    const item: { output?: unknown; contents?: unknown } = { contents: {} };
    expect(pickSectionHtml(item, () => '<html><body>正文</body></html>')).toBe(
      '<html><body>正文</body></html>',
    );
  });

  it('output 是空串 / 抛错时也回退', () => {
    expect(pickSectionHtml({ output: '' }, () => 'fb')).toBe('fb');
    expect(
      pickSectionHtml(
        { output: () => { throw new Error('boom'); } },
        () => 'fb',
      ),
    ).toBe('fb');
    expect(pickSectionHtml(null, () => 'x')).toBe('');
  });

  it('字符串 output 能避免旧写法 typeof===function 恒落空', () => {
    const item = { output: '<p>内容</p>' };
    // 旧写法 typeof item.output === 'function' ? item.output() : '' → ''
    expect(typeof item.output === 'function' ? (item.output as any)() : '').toBe('');
    expect(pickSectionHtml(item)).toBe('<p>内容</p>');
  });
});
