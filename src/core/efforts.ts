import type * as C from '../contracts';

/**
 * The list of models does not tell which efforts they take. These come from the answer to `--effort nope` in 2026-12,
 * which names them. A model that is not here is used with its own default. "off" means that the model does not think first.
 */
const EFFORTS: [RegExp, C.Effort[]][] = [
  [/^deepseek\/deepseek-v4\.1-flash(-fast|-ultrafast)?$/i, ['off', 'low', 'high', 'max']],
  [/^deepseek\/deepseek-v4-flash-fast$/i, ['low', 'high', 'max']],
  [/^deepseek\/deepseek-v4-(pro|flash)$/i, ['off', 'high', 'max']],
  [/^moonshotai\/kimi-k3(\.1-pro)?$/i, ['low', 'high', 'max']],
  [/^zai-org\/glm-5\.3$/i, ['low', 'high', 'max']],
  [/^qwen\/qwen3\.8-max$/i, ['low', 'medium', 'xhigh']],
  [/^gpt-6-luna$/i, ['low', 'medium', 'high', 'xhigh', 'max']],
];

export function commandCodeEfforts(modelId: string): C.Effort[] | undefined {
  const efforts = EFFORTS.find(([name]) => name.test(modelId))?.[1];
  return efforts && [...efforts];
}
