import { expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { withoutThinking } from '../../src/ui/model-picker';

it('takes a model that can do without thinking so, unless the user chose an effort', () => {
  const settings = { subscriptions: [{ id: 's', models: [{ id: 'flash', label: 'Flash', efforts: ['off', 'low'] }, { id: 'luna', label: 'Luna', efforts: ['low'] }], manualModels: [] }] } as unknown as C.PluginSettings;
  const ref = (modelId: string, effort?: C.Effort): C.ModelRef => ({ subscriptionId: 's', modelId, ...(effort && { effort }) });
  expect(withoutThinking(settings, ref('flash'))).toEqual(ref('flash', 'off'));
  expect(withoutThinking(settings, ref('flash', 'low'))).toEqual(ref('flash', 'low'));
  expect(withoutThinking(settings, ref('luna'))).toEqual(ref('luna'));
  expect(withoutThinking(settings, ref('gone'))).toEqual(ref('gone'));
});
