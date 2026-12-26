import { expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { withEffort, withoutThinking } from '../../src/ui/model-picker';

it('takes a model that can do without thinking so, unless the user chose an effort', () => {
  const settings = { subscriptions: [{ id: 's', models: [{ id: 'flash', label: 'Flash', efforts: ['off', 'low'] }, { id: 'luna', label: 'Luna', efforts: ['low'] }], manualModels: [] }] } as unknown as C.PluginSettings;
  const ref = (modelId: string, effort?: C.Effort): C.ModelRef => ({ subscriptionId: 's', modelId, ...(effort && { effort }) });
  expect(withoutThinking(settings, ref('flash'))).toEqual(ref('flash', 'off'));
  expect(withoutThinking(settings, ref('flash', 'low'))).toEqual(ref('flash', 'low'));
  expect(withoutThinking(settings, ref('luna'))).toEqual(ref('luna'));
  expect(withoutThinking(settings, ref('gone'))).toEqual(ref('gone'));
});

it('starts a model that writes long answers without thinking, whatever the last one did', () => {
  const settings = { subscriptions: [{ id: 's', models: [{ id: 'flash', label: 'Flash', efforts: ['off', 'high'], defaultEffort: 'high' }, { id: 'opus', label: 'Opus', efforts: ['low', 'high'], defaultEffort: 'low' }], manualModels: [] }] } as unknown as C.PluginSettings;
  const effortOf = (modelId: string, current: C.Effort | undefined, writes: boolean, own?: C.Effort): C.Effort | undefined => withEffort(settings, { subscriptionId: 's', modelId, ...(own && { effort: own }) }, current, writes).effort;
  expect(effortOf('flash', 'high', true)).toBe('off');
  expect(effortOf('flash', 'high', true, 'high')).toBe('high');          // stored with a favorite
  expect(effortOf('flash', 'high', false)).toBe('high');
  expect(effortOf('opus', 'high', true)).toBe('high');
  expect(effortOf('opus', 'off', true)).toBe('low');
});
