// AI API 后端代理 —— 绕过浏览器 CORS 限制
// 前端所有 AI 请求经此路由转发到各 AI 提供商
import { Hono } from "hono";

// ============ 提供商配置（与前端 aiService.ts 同步） ============

interface ProviderConfig {
  apiBase: string;
  /** 候选模型，首个为默认。前端也可通过请求体 model 指定（用于降级重试）。 */
  models: string[];
}

const AI_PROVIDERS: Record<string, ProviderConfig> = {
  kimi: {
    apiBase: "https://api.moonshot.cn/v1",
    // moonshot-v1 全系与 kimi-k2 系列已于 2026-08-31 下线；在售 kimi-k3 / k3.1-pro。
    models: ["kimi-k3", "kimi-k3.1-pro", "kimi-k2.6"],
  },
  deepseek: {
    apiBase: "https://api.deepseek.com/v1",
    models: ["deepseek-chat"],
  },
  openai: {
    apiBase: "https://api.openai.com/v1",
    models: ["gpt-4o-mini", "gpt-4o"],
  },
  gemini: {
    apiBase: "https://generativelanguage.googleapis.com/v1beta/openai",
    models: ["gemini-2.0-flash"],
  },
};

// Kimi K3 系列常驻思考，输出预算是「思考 + 正文」总量，给小了正文会为空。
const KIMI_MIN_OUTPUT_TOKENS = 2048;

/**
 * 构造请求体。Kimi K3 系列 temperature 固定 1.0（传其他值直接 400），输出上限改用
 * max_completion_tokens；其他 provider 仍用 temperature + max_tokens。
 * 分支放在后端做，保证即使前端传错也不会因参数不兼容整条链路失败。
 */
function buildRequestBody(
  provider: string,
  model: string,
  messages: Array<{ role: string; content: string }>,
  temperature: number,
  maxTokens: number,
  reasoningEffort?: string | null,
): Record<string, unknown> {
  if (provider === "kimi") {
    return {
      model,
      messages,
      max_completion_tokens: Math.max(maxTokens, KIMI_MIN_OUTPUT_TOKENS),
      reasoning_effort: reasoningEffort || "low",
    };
  }
  return { model, messages, temperature, max_tokens: maxTokens };
}

// ============ 路由 ============

const aiProxy = new Hono();

// POST /api/ai/test — 测试 API Key 是否有效
// Body: { provider, apiKey, model? }
// Response: { success: boolean, error?: string }
aiProxy.post("/test", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { provider, apiKey, model } = body as { provider: string; apiKey: string; model?: string };

  const config = provider ? AI_PROVIDERS[provider] : undefined;
  if (!config) {
    return c.json({ success: false, error: "未知的 AI 提供商" }, 400);
  }
  if (!apiKey || apiKey.length === 0) {
    return c.json({ success: false, error: "API Key 不能为空" }, 400);
  }

  const useModel = (model || config.models[0] || "").trim();

  try {
    // 探活请求：给足最低思考+正文预算，避免推理模型把 token 全花在思考上导致"假失败"。
    const response = await fetch(`${config.apiBase}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(
        buildRequestBody(provider, useModel, [{ role: "user", content: "Hi" }], 1, 256, "low"),
      ),
      signal: AbortSignal.timeout(45000),
    });

    if (response.ok) {
      return c.json({ success: true });
    }

    // 解析错误信息
    let errorMsg = `HTTP ${response.status}`;
    try {
      const errorData = await response.json() as { error?: { message?: string } };
      errorMsg = errorData?.error?.message || errorMsg;
    } catch {
      // JSON 解析失败，使用默认错误信息
    }

    return c.json({ success: false, error: errorMsg });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : "网络请求失败";
    return c.json({ success: false, error: msg });
  }
});

// POST /api/ai/chat — 代理 AI Chat Completion
// Body: { provider, apiKey, messages, model?, temperature?, maxTokens?, reasoningEffort? }
// Response: { content: string } 或 { error: string }
aiProxy.post("/chat", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const {
    provider,
    apiKey,
    messages,
    model,
    temperature = 0.3,
    maxTokens = 800,
    reasoningEffort,
  } = body as {
    provider: string;
    apiKey: string;
    messages: Array<{ role: string; content: string }>;
    model?: string;
    temperature?: number;
    maxTokens?: number;
    reasoningEffort?: string | null;
  };

  const config = provider ? AI_PROVIDERS[provider] : undefined;
  if (!config) {
    return c.json({ error: "未知的 AI 提供商" }, 400);
  }
  if (!apiKey) {
    return c.json({ error: "API Key 未配置" }, 400);
  }

  const useModel = (model || config.models[0] || "").trim();

  try {
    const response = await fetch(`${config.apiBase}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(
        buildRequestBody(provider, useModel, messages, temperature, maxTokens, reasoningEffort),
      ),
      // 推理模型常驻思考可能较慢，给足 90s（前端另有一层超时）。
      signal: AbortSignal.timeout(90000),
    });

    if (!response.ok) {
      let errorMsg = `API 请求失败: ${response.status}`;
      try {
        const errorData = await response.json() as { error?: { message?: string } };
        errorMsg = errorData?.error?.message || errorMsg;
      } catch {
        // JSON 解析失败
      }
      return c.json({ error: errorMsg }, response.status as 400);
    }

    const data = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const content = data?.choices?.[0]?.message?.content || "";
    return c.json({ content });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : "网络请求失败";
    return c.json({ error: msg }, 500);
  }
});

export default aiProxy;
