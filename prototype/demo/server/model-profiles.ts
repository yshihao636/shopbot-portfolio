export const MODEL_PROFILES = {
  qwen: {
    id: 'qwen', baseUrlEnv: 'LLM_BASE_URL', apiKeyEnv: 'LLM_API_KEY', modelEnv: 'LLM_MODEL',
    defaultModel: 'qwen3.8-flash', viaRelay: false,
    params: { temperature: 0.2, max_tokens: 1200, enable_thinking: false },
    timeouts: { request_ms: 15_000, backend_step_ms: 60_000, runner_step_ms: 75_000 },
  },
  // Thinking cannot be switched off on this relay (3a probe: three parameters tried), so it runs with its
  // default (thinking on, temperature likely ignored) and the plan's 8192 tokens for thinking mode.
  deepseek: {
    id: 'deepseek', baseUrlEnv: 'RELAY_BASE_URL', apiKeyEnv: 'RELAY_API_KEY', modelEnv: 'DEEPSEEK_MODEL',
    defaultModel: 'deepseek-v4.1-flash', viaRelay: true,
    params: { temperature: 0.2, max_tokens: 8192 },
    timeouts: { request_ms: 45_000, backend_step_ms: 180_000, runner_step_ms: 210_000 },
  },
  // Without the explicit thinking switch the relay timed out at 180 s (2026-11-24).
  glm: {
    id: 'glm', baseUrlEnv: 'GLM_BASE_URL', apiKeyEnv: 'GLM_API_KEY', modelEnv: 'GLM_MODEL',
    defaultModel: 'glm-5.3-flash', viaRelay: true,
    params: { temperature: 0.2, max_tokens: 4096, thinking: { type: 'disabled' } },
    timeouts: { request_ms: 60_000, backend_step_ms: 180_000, runner_step_ms: 210_000 },
  },
} as const;

export type ModelProfile = (typeof MODEL_PROFILES)[keyof typeof MODEL_PROFILES];

export function getModelProfile(id = 'qwen'): ModelProfile {
  if (!Object.hasOwn(MODEL_PROFILES, id)) throw new Error('UNKNOWN_MODEL_PROFILE');
  return MODEL_PROFILES[id as keyof typeof MODEL_PROFILES];
}
