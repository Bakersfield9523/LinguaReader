// 多 AI API 提供商服务
// Tauri 环境：通过 invoke() 调用 Rust 命令（reqwest 发请求，完全绕过 CORS）
// 浏览器环境：通过后端代理 /api/ai/* 转发
import { SettingsDB } from './db';
import { LANGUAGE_NAMES } from '@/types';
import type { Language } from '@/types';
import { getBackendPort } from './backend';
import { describeAIError, shouldTryNextModel } from './aiErrorClassify';

// ============ 类型定义 ============

export type AIProvider = 'kimi' | 'deepseek' | 'openai' | 'gemini';

export interface AIProviderConfig {
  id: AIProvider;
  name: string;
  logo: string;
  apiBase: string;
  /**
   * 候选模型，按优先级排列。官方下线某个模型时逐个降级尝试，避免「一个模型下线
   * 整个 AI 功能不可用」（Moonshot 2026-08-31 下线 moonshot-v1 全系即为此案）。
   * 用户在设置里填的自定义模型会插到队首（见 getModelCandidates）。
   */
  models: string[];
  description: string;
  docsUrl: string;
}

export interface AIContextResponse {
  meaning: string;
  contextExplanation: string;
  usage: string;
  synonyms?: string[];
  examples?: string[];
}

export interface AIProviderState {
  provider: AIProvider;
  apiKey: string;
}

export interface ApiKeyTestResult {
  success: boolean;
  error?: string;
}

// 追问用的历史对话轮次（不含 system，system 每次请求单独构造）
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

// ============ 提供商配置 ============

export const AI_PROVIDERS: Record<AIProvider, AIProviderConfig> = {
  kimi: {
    id: 'kimi',
    name: 'Kimi AI',
    logo: '🌙',
    apiBase: 'https://api.moonshot.cn/v1',
    // 2026-12 现状：moonshot-v1 全系与 kimi-k2 系列已于 2026-08-31 下线，在售
    // kimi-k3 / kimi-k3.1-pro；kimi-k2.6 将于 2026-12 底全面下线，仅作末位兜底。
    models: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k2.6'],
    description: '月之暗面 Kimi AI，国内可用，中文理解优秀',
    docsUrl: 'https://platform.moonshot.cn/'
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    logo: '🐋',
    apiBase: 'https://api.deepseek.com/v1',
    // 只保留 deepseek-chat：deepseek-reasoner 不接受 temperature，降级过去会 400。
    models: ['deepseek-chat'],
    description: 'DeepSeek V3，推理能力强，性价比高',
    docsUrl: 'https://platform.deepseek.com/'
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    logo: '🤖',
    apiBase: 'https://api.openai.com/v1',
    // gpt-3.5-turbo 已下线，改用 4o 系列。
    models: ['gpt-4o-mini', 'gpt-4o'],
    description: 'GPT-4o mini，需要海外网络环境',
    docsUrl: 'https://platform.openai.com/'
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    logo: '💎',
    apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-2.0-flash'],
    description: 'Google Gemini，速度快，免费额度 generous',
    docsUrl: 'https://aistudio.google.com/app/apikey'
  }
};

// ============ 环境检测 ============

// Tauri v2 注入 __TAURI_INTERNALS__；v1 或 withGlobalTauri 注入 __TAURI__
const isTauri = typeof window !== 'undefined'
  && (!!(window as any).__TAURI_INTERNALS__ || !!(window as any).__TAURI__);
const isDev = import.meta.env.DEV;

// 浏览器开发模式用相对路径（同源），生产模式用 localhost + 动态端口（由 Rust 分配，避免 3000 冲突）
function aiProxyBase(): string {
  return isDev ? '' : `http://localhost:${getBackendPort()}`;
}

// ============ Tauri invoke 封装 ============

// 直接传参，Tauri v2 自动将 JS camelCase 映射到 Rust snake_case
async function tauriInvoke<T>(cmd: string, args: Record<string, any>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

// ============ 存储管理 ============

const STORAGE_KEY_PROVIDER = 'ai_selected_provider';
const STORAGE_KEY_PREFIX = 'ai_api_key_';
// 用户手动覆盖的模型：官方再次下线模型时，用户填个新模型名即可恢复，无需等发版。
const STORAGE_KEY_MODEL_OVERRIDE = 'ai_model_override_';
// 上一次调用成功的模型：下次优先命中，少一次失败探测。
const STORAGE_KEY_ACTIVE_MODEL = 'ai_active_model_';

export async function getAllSavedApiKeys(): Promise<Record<AIProvider, string>> {
  const result: Record<string, string> = {};
  for (const provider of Object.keys(AI_PROVIDERS) as AIProvider[]) {
    const key = await SettingsDB.get(STORAGE_KEY_PREFIX + provider) || '';
    result[provider] = key;
  }
  return result as Record<AIProvider, string>;
}

export async function saveApiKey(provider: AIProvider, apiKey: string): Promise<void> {
  await SettingsDB.set(STORAGE_KEY_PREFIX + provider, apiKey);
}

export async function getApiKey(provider: AIProvider): Promise<string | null> {
  return await SettingsDB.get(STORAGE_KEY_PREFIX + provider);
}

export async function getSelectedProvider(): Promise<AIProvider> {
  const saved = await SettingsDB.get(STORAGE_KEY_PROVIDER);
  return (saved as AIProvider) || 'kimi';
}

export async function saveSelectedProvider(provider: AIProvider): Promise<void> {
  await SettingsDB.set(STORAGE_KEY_PROVIDER, provider);
}

export async function hasApiKey(provider?: AIProvider): Promise<boolean> {
  const p = provider || await getSelectedProvider();
  const key = await getApiKey(p);
  return !!key && key.length > 0;
}

export async function getAvailableProviders(): Promise<AIProvider[]> {
  const allKeys = await getAllSavedApiKeys();
  return (Object.keys(allKeys) as AIProvider[]).filter(p => allKeys[p]?.length > 0);
}

// ============ 模型选择（候选链 / 用户覆盖） ============

/** 内置候选里的首选模型，用于设置界面 placeholder。 */
export function defaultModelOf(provider: AIProvider): string {
  return AI_PROVIDERS[provider].models[0] || '';
}

/** 读取用户自定义模型（空串表示使用内置候选）。 */
export async function getModelOverride(provider: AIProvider): Promise<string> {
  const v = await SettingsDB.get(STORAGE_KEY_MODEL_OVERRIDE + provider);
  return typeof v === 'string' ? v.trim() : '';
}

/** 保存用户自定义模型；传空串恢复默认候选链。 */
export async function saveModelOverride(provider: AIProvider, model: string): Promise<void> {
  await SettingsDB.set(STORAGE_KEY_MODEL_OVERRIDE + provider, (model || '').trim());
}

/**
 * 计算模型尝试顺序：用户自定义 → 上次成功模型 → 内置候选，去重保序。
 * 官方下线旧模型时自动滑到下一个可用项；用户填的自定义模型永远优先。
 */
export async function getModelCandidates(provider: AIProvider): Promise<string[]> {
  const [overrideRaw, activeRaw] = await Promise.all([
    SettingsDB.get(STORAGE_KEY_MODEL_OVERRIDE + provider),
    SettingsDB.get(STORAGE_KEY_ACTIVE_MODEL + provider),
  ]);
  const override = typeof overrideRaw === 'string' ? overrideRaw.trim() : '';
  const active = typeof activeRaw === 'string' ? activeRaw.trim() : '';
  const list = [override, active, ...AI_PROVIDERS[provider].models].filter(Boolean);
  return [...new Set(list)];
}

/** 记住最近成功的模型，下次优先命中。失败不影响主流程。 */
async function rememberActiveModel(provider: AIProvider, model: string): Promise<void> {
  try {
    await SettingsDB.set(STORAGE_KEY_ACTIVE_MODEL + provider, model);
  } catch {
    /* 记住失败不影响本次调用 */
  }
}

// ============ 统一的 fetch 封装（浏览器后端代理用） ============

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = 30000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ============ 核心 AI 调用 ============

// Kimi K3 系列常驻思考，输出预算是「思考 + 正文」总量，给小了正文会为空。
const KIMI_MIN_OUTPUT_TOKENS = 2048;

// Kimi K3 系列参数硬限制（官方 models-overview）：temperature 固定 1.0，传其他值直接 400。
function isKimiProvider(provider: AIProvider): boolean {
  return provider === 'kimi';
}

// 用「指定模型」发一次请求，不做重试（重试/降级由 callAICompletion 统一处理）。
async function requestCompletion(
  provider: AIProvider,
  apiKey: string,
  messages: Array<{ role: string; content: string }>,
  model: string,
  temperature: number,
  maxTokens: number
): Promise<string> {
  const kimi = isKimiProvider(provider);
  // Kimi：不传 temperature（固定1.0）、输出预算抬高（覆盖思考 token）、降低推理强度省时省钱。
  const outTokens = kimi ? Math.max(maxTokens, KIMI_MIN_OUTPUT_TOKENS) : maxTokens;

  if (isTauri) {
    // Tauri 环境：通过 Rust 命令发请求（绕过 CORS）
    const result = await tauriInvoke<{ content: string | null; error: string | null }>('ai_chat', {
      provider,
      apiKey,
      messages,
      model,
      temperature: kimi ? null : temperature,
      maxTokens: outTokens,
      reasoningEffort: kimi ? 'low' : null,
    });
    if (result.error) {
      throw new Error(result.error);
    }
    return result.content || '';
  }

  // 浏览器环境：通过后端代理
  const response = await fetchWithTimeout(`${aiProxyBase()}/api/ai/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider,
      apiKey,
      messages,
      model,
      temperature: kimi ? null : temperature,
      maxTokens: outTokens,
      reasoningEffort: kimi ? 'low' : null,
    })
  }, 60000);

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({} as { error?: string }));
    throw new Error(errorData?.error || `API 请求失败: ${response.status}`);
  }

  const data = await response.json();
  return data.content || '';
}

// 统一的 AI 补全调用：按候选链逐个尝试，只有「模型下线/不存在」才降级下一个。
async function callAICompletion(
  provider: AIProvider,
  apiKey: string,
  systemPrompt: string,
  userPrompt: string,
  temperature: number = 0.3,
  maxTokens: number = 800,
  history: ChatTurn[] = []
): Promise<string> {
  // system 每次单独构造；history 为之前的多轮对话（追问上下文）；userPrompt 为当前这一句。
  // 三者拼成完整 messages 一次发给 AI，Rust ai_chat / 后端代理均原样转发整个数组。
  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.map(t => ({ role: t.role, content: t.content })),
    { role: 'user', content: userPrompt }
  ];

  const candidates = await getModelCandidates(provider);
  let lastModelError: string | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    try {
      const content = await requestCompletion(provider, apiKey, messages, model, temperature, maxTokens);
      if (!content) {
        throw new Error('API 返回内容为空');
      }
      void rememberActiveModel(provider, model);
      return content;
    } catch (e: any) {
      const msg = e?.message || String(e);
      // 关键：只有模型下线/不存在才换下一个候选。Key 无效、额度不足、网络故障换模型也没用。
      if (i < candidates.length - 1 && shouldTryNextModel(msg)) {
        console.warn(`[AI] 模型 ${model} 不可用，自动降级到下一个候选：${msg}`);
        lastModelError = msg;
        continue;
      }
      throw new Error(describeAIError(msg));
    }
  }

  throw new Error(describeAIError(lastModelError || 'AI 请求失败'));
}

// 解析 AI 响应
function parseAIResponse(content: string): AIContextResponse {
  try {
    const jsonMatch = content.match(/```json\s*([\s\S]*?)\s*```/) ||
                      content.match(/```\s*([\s\S]*?)\s*```/) ||
                      [null, content];
    const jsonStr = jsonMatch[1] || content;
    const parsed = JSON.parse(jsonStr.trim());

    return {
      meaning: parsed.meaning || parsed.释义 || '',
      contextExplanation: parsed.contextExplanation || parsed.context || parsed.上下文解释 || '',
      usage: parsed.usage || parsed.用法 || '',
      synonyms: parsed.synonyms || parsed.同义词 || [],
      examples: parsed.examples || parsed.例句 || []
    };
  } catch {
    return {
      meaning: content,
      contextExplanation: '',
      usage: '',
      synonyms: [],
      examples: []
    };
  }
}

// 使用 AI 分析单词上下文
export async function analyzeWordWithAI(
  word: string,
  context: string,
  language: Language
): Promise<AIContextResponse | null> {
  const provider = await getSelectedProvider();
  const apiKey = await getApiKey(provider);

  if (!apiKey) {
    throw new Error(`${AI_PROVIDERS[provider].name} API Key 未配置`);
  }

  const langInfo = LANGUAGE_NAMES[language];
  const langName = langInfo.zh;
  const targetLang = langInfo.label;

  const isPhrase = word.includes(' ') || word.includes('\'') || word.includes('-');

  const systemPrompt = `你是一个专业的${langName}语言学习助手。请根据提供的上下文，详细解释${isPhrase ? '短语/词组' : '单词'}的含义和用法。
请以 JSON 格式返回以下结构：
{
  "meaning": "${isPhrase ? '短语' : '单词'}的中文释义（简洁）",
  "contextExplanation": "结合上下文的具体解释",
  "usage": "${isPhrase ? '短语' : '单词'}的用法说明",
  "synonyms": ["同义表达1", "同义表达2"],
  "examples": ["例句1", "例句2"]
}`;

  const userPrompt = `${isPhrase ? '短语' : '单词'}: "${word}"
上下文: "${context}"
语言: ${targetLang}

请分析这个${isPhrase ? '短语在给定上下文' : '单词在给定上下文'}中的含义和用法。`;

  try {
    const content = await callAICompletion(
      provider, apiKey, systemPrompt, userPrompt, 0.3, 800
    );

    if (!content) {
      throw new Error('API 返回内容为空');
    }

    return parseAIResponse(content);
  } catch (error: any) {
    console.error('AI API error:', error);
    throw error;
  }
}

// 使用 AI 翻译
export async function translateWithAI(
  text: string,
  sourceLang: Language
): Promise<string> {
  const provider = await getSelectedProvider();
  const apiKey = await getApiKey(provider);

  if (!apiKey) {
    throw new Error(`${AI_PROVIDERS[provider].name} API Key 未配置`);
  }

  const langName = LANGUAGE_NAMES[sourceLang].zh;

  const content = await callAICompletion(
    provider, apiKey,
    `你是一个${langName}到中文的翻译助手。请直接提供翻译结果，不要添加额外解释。`,
    `请将以下内容翻译成中文：\n\n${text}`,
    0.3, 500
  );

  return content.trim();
}

// 通用 AI 对话函数（用于追问）
// history：之前的多轮对话（首次 AI 解析 + 已追问的问答），让 AI 能读取上下文连贯作答。
export async function chatWithAI(
  systemPrompt: string,
  userMessage: string,
  history: ChatTurn[] = []
): Promise<string> {
  const provider = await getSelectedProvider();
  const apiKey = await getApiKey(provider);

  if (!apiKey) {
    throw new Error(`${AI_PROVIDERS[provider].name} API Key 未配置`);
  }

  const content = await callAICompletion(
    provider, apiKey, systemPrompt, userMessage, 0.5, 1000, history
  );

  return content.trim();
}

// 测试 API Key 是否有效
export async function testApiKey(provider: AIProvider, apiKey: string): Promise<ApiKeyTestResult> {
  console.log(`[AI] testApiKey: provider=${provider}, isTauri=${isTauri}, isDev=${isDev}`);

  // 用首个候选模型测试：与真实调用保持一致，避免"测的模型和实际用的模型不同"。
  const testModel = (await getModelCandidates(provider))[0];

  if (isTauri) {
    // Tauri 环境：通过 Rust 命令测试 Key（绕过 CORS）
    try {
      const result = await tauriInvoke<{ success: boolean; error: string | null }>('ai_test_key', {
        provider,
        apiKey,
        model: testModel,
      });
      console.log('[AI] testApiKey result:', result);
      return {
        success: result.success,
        error: result.error ? describeAIError(result.error) : undefined,
      };
    } catch (error: any) {
      console.error('[AI] testApiKey invoke error:', error);
      return { success: false, error: describeAIError(error?.message || 'Tauri 命令调用失败') };
    }
  } else {
    // 浏览器环境：通过后端代理
    const url = `${aiProxyBase()}/api/ai/test`;
    console.log(`[AI] testApiKey (proxy): ${url}`);
    try {
      const response = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, apiKey, model: testModel }),
      }, 20000);

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return { success: false, error: errorData.error || `后端请求失败: ${response.status}` };
      }

      return await response.json();
    } catch (error: any) {
      const msg = error?.name === 'AbortError'
        ? '请求超时（后端服务可能未启动）'
        : (error?.message || '网络请求失败');
      return { success: false, error: msg };
    }
  }
}
