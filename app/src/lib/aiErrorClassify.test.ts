import { describe, it, expect } from 'vitest';
import {
  isModelUnavailableError,
  isAuthError,
  isQuotaError,
  shouldTryNextModel,
  describeAIError,
} from './aiErrorClassify';

describe('isModelUnavailableError — 模型下线判定', () => {
  it('识别常见的英文模型不存在错误', () => {
    expect(isModelUnavailableError('model not found')).toBe(true);
    expect(isModelUnavailableError('Model Not Found: moonshot-v1-8k')).toBe(true);
    expect(isModelUnavailableError('Invalid model: moonshot-v1-8k')).toBe(true);
    expect(isModelUnavailableError('The model `kimi-k2` does not exist')).toBe(true);
    expect(isModelUnavailableError('model has been retired')).toBe(true);
  });

  it('识别中文下线提示', () => {
    expect(isModelUnavailableError('模型 moonshot-v1-8k 已下线')).toBe(true);
    expect(isModelUnavailableError('该模型已停用')).toBe(true);
  });

  it('不把参数错误误判为模型下线（否则会无谓重试）', () => {
    expect(isModelUnavailableError('`temperature` only 1 is allowed for this model')).toBe(false);
    expect(isModelUnavailableError('InvalidParameter: max_tokens too large')).toBe(false);
  });

  it('不把鉴权 / 额度错误误判为模型下线', () => {
    expect(isModelUnavailableError('Incorrect API key provided')).toBe(false);
    expect(isModelUnavailableError('insufficient_quota')).toBe(false);
    expect(isModelUnavailableError('网络请求失败: connection refused')).toBe(false);
  });

  it('空值安全', () => {
    expect(isModelUnavailableError(undefined)).toBe(false);
    expect(isModelUnavailableError(null)).toBe(false);
    expect(isModelUnavailableError('')).toBe(false);
  });
});

describe('鉴权与额度分类', () => {
  it('识别 Key 无效', () => {
    expect(isAuthError('Incorrect API key provided: sk-xxx')).toBe(true);
    expect(isAuthError('401 Unauthorized')).toBe(true);
    expect(isAuthError('model not found')).toBe(false);
  });

  it('识别额度不足', () => {
    expect(isQuotaError('insufficient_quota')).toBe(true);
    expect(isQuotaError('429 Too Many Requests')).toBe(true);
    expect(isQuotaError('账户余额不足')).toBe(true);
    expect(isQuotaError('model not found')).toBe(false);
  });
});

describe('shouldTryNextModel — fallback 判定', () => {
  it('只有模型下线才继续尝试下一个候选', () => {
    expect(shouldTryNextModel('Invalid model: moonshot-v1-8k')).toBe(true);
    expect(shouldTryNextModel('Incorrect API key provided')).toBe(false);
    expect(shouldTryNextModel('network timeout')).toBe(false);
  });
});

describe('describeAIError — 中文可操作提示', () => {
  it('模型下线时提示去设置换模型', () => {
    const msg = describeAIError('Invalid model: moonshot-v1-8k');
    expect(msg).toContain('已下线');
    expect(msg).toContain('AI 设置');
  });

  it('Key 无效时提示重新填写', () => {
    expect(describeAIError('Incorrect API key provided')).toContain('API Key 无效');
  });

  it('额度问题时提示检查余额', () => {
    expect(describeAIError('insufficient_quota')).toContain('额度不足');
  });

  it('无法识别时保留原始信息', () => {
    expect(describeAIError('some weird upstream error')).toBe('some weird upstream error');
  });

  it('空值给出兜底提示', () => {
    expect(describeAIError('')).toContain('AI 请求失败');
  });
});
