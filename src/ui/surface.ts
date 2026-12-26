import type * as C from '../contracts';

/**
 * Gives an element the colours of Side-Ask. The panel is not the only one: menus and popovers live
 * on <body>, because glass inside other glass has nothing to blur.
 */
export function dress(el: HTMLElement, settings: Pick<C.PluginSettings, 'glass'>): void {
  el.addClass('side-ask-ui');
  el.toggleClass('is-solid', !settings.glass);
}
