import { describe, it, expect } from 'vitest';
import { extractContextSentence, CONTEXT_MAX_LEN } from './contextExtract';

describe('extractContextSentence — 句级收紧', () => {
  it('只返回目标词所在的那一句，不带上前后句', () => {
    const t = 'First sentence here. The target word appears in this sentence. Third one follows.';
    const s = t.indexOf('target');
    expect(extractContextSentence(t, s, 6)).toBe('The target word appears in this sentence.');
  });

  it('目标词在句首时不会把上一句带进来', () => {
    const t = 'Analysis is the study of limits. Topology comes later.';
    const s = t.indexOf('Topology');
    expect(extractContextSentence(t, s, 8)).toBe('Topology comes later.');
  });

  it('无句点的长数学段落退化为紧凑窗口，绝不返回整段', () => {
    const t = 'let a b c d e f g h i j k l m n o p q r s t u v w x y z '.repeat(20)
      + 'quantitative behavior of these objects with ∀ ε > 0 ∃ δ > 0 such that |f(x) − f(y)| < ε whenever |x − y| < δ and all variables belong to ℝ or ℂ '
      + 'let a b c d e f g h i j k l m n o p q r s t u v w x y z '.repeat(20);
    const s = t.indexOf('quantitative');
    const r = extractContextSentence(t, s, 12);
    expect(r.length).toBeLessThanOrEqual(CONTEXT_MAX_LEN);
    expect(r).toContain('quantitative');
    expect(r.length).toBeLessThan(400);
  });
});

describe('extractContextSentence — 保留数学符号', () => {
  it('数学符号 / 公式字符原样保留，且不含下一句', () => {
    const t = 'We know that for all x ∈ ℝ, ∑_{n=1}^{∞} a_n converges. Hence the sequence is bounded.';
    const s = t.indexOf('converges');
    const r = extractContextSentence(t, s, 9);
    expect(r).toContain('∈');
    expect(r).toContain('∑');
    expect(r).toContain('∞');
    expect(r).toContain('ℝ');
    expect(r).not.toContain('bounded');
  });

  it('小数点不误判为句末', () => {
    const t = 'The value of π is approximately 3.14159, so we may assume x > 0. Then f is continuous.';
    const s = t.indexOf('approximately');
    const r = extractContextSentence(t, s, 13);
    expect(r).toContain('3.14159');
    expect(r).toContain('approximately');
  });

  it('常见缩写后的句点不误判为句末', () => {
    const t = 'Use e.g. a compact set K. Then the result follows.';
    const s = t.indexOf('result');
    expect(extractContextSentence(t, s, 6)).toBe('Then the result follows.');
  });
});
