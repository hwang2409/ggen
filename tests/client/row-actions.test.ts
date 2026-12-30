// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('never hides the beat and shot row actions on desktop: "Add after" and "Remove" are visible at rest', () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(readFileSync('src/client/styles/components.css', 'utf8'));
  const rules = (list: CSSRuleList): CSSStyleRule[] => [...list].flatMap((rule) => (rule instanceof CSSStyleRule ? [rule] : 'cssRules' in rule ? rules((rule as CSSGroupingRule).cssRules) : []));
  const hiding = rules(sheet.cssRules).filter((rule) => rule.selectorText.includes('.row-act') && ['0', '0.0'].includes(rule.style.getPropertyValue('opacity').trim()));
  expect(hiding.map((rule) => rule.selectorText), 'no rule hides the row actions until hover').toEqual([]);
});
