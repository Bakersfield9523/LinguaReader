/**
 * AI 调用错误分类（纯函数，便于单测）。
 *
 * 背景：AI 厂商会定期下线旧模型（Moonshot 已于 2026-08-31 下线 moonshot-v1 全系），
 * 一旦代码里硬编码单一模型，整个 AI 功能就会整体不可用。本模块把「模型下线 / 不存在」
 * 从其他错误里区分出来：
 *   - 只有这类错误才值得换下一个候选模型重试（fallback）；
 *   - Key 无效、额度不足、网络故障换模型也没用，应当直接报错。
 *
 * 这一层是「模型下线不再导致功能全废」的判定基础。
 */

const MODEL_UNAVAILABLE_RES: RegExp[] = [
  /model[\s_-]*not[\s_-]*found/i,
  /model[^\n]{0,40}(?:does not exist|not exist|unavailable|unsupported|invalid|retired|decommission|deprecat)/i,
  /(?:invalid|unknown|unsupported)[\s_-]*model/i,
  /no such model/i,
  /模型[^\n]{0,20}(?:已下线|下线|不存在|不可用|已废弃|已停用)/,
  /(?:已下线|下线|已停用)[^\n]{0,20}模型/,
];

const AUTH_RES: RegExp[] = [
  /invalid[\s_-]*(?:api[\s_-]*)?key/i,
  /incorrect[\s_-]*api[\s_-]*key/i,
  /unauthori[sz]ed/i,
  /authentication/i,
  /\b401\b/,
];

const QUOTA_RES: RegExp[] = [
  /insufficient[\s_-]*(?:quota|balance|funds)/i,
  /exceeded[\s_-]*your[\s_-]*current[\s_-]*quota/i,
  /rate[\s_-]*limit/i,
  /\b(?:402|429)\b/,
  /(?:余额|额度)[^\n]{0,10}(?:不足|用完|耗尽)/,
];

/** 是否为「模型已下线 / 不存在 / 不支持」——可以安全换下一个候选模型。 */
export function isModelUnavailableError(message?: string | null): boolean {
  if (!message) return false;
  return MODEL_UNAVAILABLE_RES.some(re => re.test(message));
}

/** 是否为鉴权失败（Key 无效 / 过期 / 未授权）。 */
export function isAuthError(message?: string | null): boolean {
  if (!message) return false;
  return AUTH_RES.some(re => re.test(message));
}

/** 是否为额度 / 限流问题。 */
export function isQuotaError(message?: string | null): boolean {
  if (!message) return false;
  return QUOTA_RES.some(re => re.test(message));
}

/** 是否值得换下一个候选模型重试。 */
export function shouldTryNextModel(message?: string | null): boolean {
  return isModelUnavailableError(message);
}

/**
 * 把上游错误转成可操作的中文提示；无法识别时原样返回（保留原始信息便于排查）。
 */
export function describeAIError(message?: string | null): string {
  const raw = (message || '').trim();
  if (!raw) return 'AI 请求失败，请稍后重试';
  if (isModelUnavailableError(raw)) {
    return `当前 AI 模型已下线或不可用（${raw}）。请到「AI 设置」把模型改成平台在售的新模型。`;
  }
  if (isAuthError(raw)) {
    return `API Key 无效或已过期（${raw}）。请到「AI 设置」重新填写 Key。`;
  }
  if (isQuotaError(raw)) {
    return `API 额度不足或请求过于频繁（${raw}）。请检查账户余额或稍后再试。`;
  }
  return raw;
}
