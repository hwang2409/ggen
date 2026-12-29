// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('leaves non-header focus rings overridable by component shadows', () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(readFileSync('src/client/styles/components.css', 'utf8'));
  const base = [...sheet.cssRules].find((rule): rule is CSSLayerBlockRule => rule instanceof CSSLayerBlockRule && rule.name === 'base');
  const focus = [...(base?.cssRules ?? [])].find((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText === ':focus-visible');

  expect(focus?.style.getPropertyValue('outline'), 'the global focus rule must not add a second ring').toBe('none');
  expect(focus?.style.getPropertyValue('box-shadow')).toBe('var(--focus)');
});
