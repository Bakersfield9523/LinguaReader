import { describe, it, expect } from 'vitest';
import {
  extractContextWithNeighbors,
  extractContextSentence,
  splitSentences,
  findTargetSentenceSpan,
  CONTEXT_BUDGET,
} from './contextExtract';

describe('extractContextWithNeighbors — 整句不截断（4.4.36 核心）', () => {
  it('超过 200 字的长句必须整句保留，绝不从中间切断', () => {
    const LONG =
      'Let X be a compact subset of a metric space and suppose that for every epsilon greater than zero there exists a delta greater than zero such that the distance between any two points stays bounded by these constants throughout the whole argument as stated here at the very end.';
    const t = `Short one. ${LONG} And another one.`;
    expect(LONG.length).toBeGreaterThan(200);

    const r = extractContextWithNeighbors(t, t.indexOf('compact'), 7);
    expect(r.text).toContain(LONG);
    expect(r.target).toBe(LONG);
    expect(r.text.length).toBeGreaterThan(200);
    expect(r.text).not.toContain('…');
    expect(r.text.startsWith('Short one.')).toBe(true);
    expect(r.text.endsWith('And another one.')).toBe(true);
  });

  it('默认带上前一句与后一句', () => {
    const t = 'First sentence here. The target word appears in this sentence. Third one follows.';
    const r = extractContextWithNeighbors(t, t.indexOf('target'), 6);
    expect(r.target).toBe('The target word appears in this sentence.');
    expect(r.text).toBe(
      'First sentence here. The target word appears in this sentence. Third one follows.',
    );
  });

  it('预算不够时整句省略并标 …，仍然不切半句', () => {
    const t = 'Alpha beta gamma delta. The target word sits right here. Omega psi chi.';
    const r = extractContextWithNeighbors(t, t.indexOf('target'), 6, { budget: 60 });
    expect(r.target).toBe('The target word sits right here.');
    expect(r.text).toContain('Alpha beta gamma delta.');
    expect(r.text.endsWith('…')).toBe(true);
    expect(r.text).not.toContain('Omega');
  });

  it('目标句在文末时不会凭空产生后缀省略号', () => {
    const t = 'Alpha beta. The target word ends the text.';
    const r = extractContextWithNeighbors(t, t.indexOf('target'), 6);
    expect(r.text).toBe('Alpha beta. The target word ends the text.');
    expect(r.text).not.toContain('…');
  });

  it('neighbors: 0 时退化为只取单句（旧行为）', () => {
    const t = 'First sentence here. The target word appears in this sentence. Third one follows.';
    const r = extractContextWithNeighbors(t, t.indexOf('target'), 6, { neighbors: 0 });
    expect(r.text).toBe('The target word appears in this sentence.');
    expect(r.target).toBe(r.text);
  });

  it('预算默认值足够放下「长句 + 两侧短句」', () => {
    expect(CONTEXT_BUDGET).toBeGreaterThanOrEqual(400);
  });
});

describe('splitSentences — 分句器', () => {
  it('TXT / EPUB 硬换行不切句（单个 \\n 只当空格）', () => {
    const t = 'This is a long sentence that wraps\nacross two lines and continues here. Second one.';
    const r = extractContextWithNeighbors(t, t.indexOf('continues'), 9);
    expect(r.target).toBe(
      'This is a long sentence that wraps across two lines and continues here.',
    );
  });

  it('空行才是段落边界', () => {
    const t = 'Heading line\n\nBody sentence with target inside it. Next body one.';
    const r = extractContextWithNeighbors(t, t.indexOf('target'), 6, { neighbors: 0 });
    expect(r.text).toBe('Body sentence with target inside it.');
    expect(r.text).not.toContain('Heading');
  });

  it('右引号 / 右括号紧跟句末标点也能正确断句', () => {
    const t = 'He asked, "Is this true?" Then he left.';
    const r = extractContextWithNeighbors(t, t.indexOf('true'), 4, { neighbors: 0 });
    expect(r.text).toBe('He asked, "Is this true?"');
  });

  it('缩写后的句点不切句', () => {
    const t = 'Use e.g. a compact set K. Then the result follows.';
    const r = extractContextWithNeighbors(t, t.indexOf('result'), 6, { neighbors: 0 });
    expect(r.text).toBe('Then the result follows.');
  });

  it('小数点不切句', () => {
    const t = 'The value of π is approximately 3.14159, so we may assume x > 0. Then f is continuous.';
    const r = extractContextWithNeighbors(t, t.indexOf('approximately'), 13, { neighbors: 0 });
    expect(r.text).toContain('3.14159');
    expect(r.text).toContain('assume x > 0.');
  });

  it('以单个大写字母结尾的真句子仍然断句（数学书 "for a set K."）', () => {
    const spans = splitSentences('Take any open cover of a set K. Then it has a finite subcover.');
    expect(spans).toHaveLength(2);
    expect(spans[0].text.trim()).toBe('Take any open cover of a set K.');
  });

  it('人名首字母（J. R. R. Tolkien）不切句', () => {
    const spans = splitSentences('The book by J. R. R. Tolkien is here. Another sentence follows.');
    expect(spans).toHaveLength(2);
    expect(spans[0].text.trim()).toBe('The book by J. R. R. Tolkien is here.');
  });
});

describe('数学符号保留', () => {
  it('∈ ∑ ∞ ℝ ≤ ≥ 等符号原样进入语境', () => {
    const t =
      'We know that for all x ∈ ℝ, ∑_{n=1}^{∞} a_n converges. Hence the sequence is bounded.';
    const r = extractContextWithNeighbors(t, t.indexOf('converges'), 9);
    expect(r.target).toContain('∈');
    expect(r.target).toContain('∑');
    expect(r.target).toContain('∞');
    expect(r.target).toContain('ℝ');
    // 目标句本身不含下一句（下一句只作为邻句出现）
    expect(r.target).not.toContain('bounded');
  });
});

describe('extractContextSentence — 旧接口兼容', () => {
  it('仍然返回目标词所在的单句', () => {
    const t = 'First sentence here. The target word appears in this sentence. Third one follows.';
    expect(extractContextSentence(t, t.indexOf('target'), 6)).toBe(
      'The target word appears in this sentence.',
    );
  });

  it('无句点的超长段落仍有上限，不会返回整段', () => {
    const t =
      'let a b c d e f g h i j k l m n o p q r s t u v w x y z '.repeat(20) +
      'quantitative behavior of these objects with ∀ ε > 0 ∃ δ > 0 such that |f(x) − f(y)| < ε ' +
      'let a b c d e f g h i j k l m n o p q r s t u v w x y z '.repeat(20);
    const r = extractContextSentence(t, t.indexOf('quantitative'), 12);
    expect(r).toContain('quantitative');
    expect(r.length).toBeLessThan(260);
  });
});

describe('findTargetSentenceSpan — 单词本加粗定位', () => {
  it('定位到包含目标词的那一句', () => {
    const ctx = 'Alpha beta. The target word here. Gamma delta.';
    const span = findTargetSentenceSpan(ctx, 'target');
    expect(span).not.toBeNull();
    expect(ctx.slice(span!.start, span!.end).trim()).toBe('The target word here.');
  });

  it('词不在语境里时返回 null（UI 退化为整段普通显示）', () => {
    expect(findTargetSentenceSpan('Alpha beta. Gamma delta.', 'nothing')).toBeNull();
  });
});
