import { describe, expect, it } from 'vitest';
import { loglineTitle, projectTitle } from '../src/shared/progress';

const logline = 'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father — and on the wedding night she finds her father’s ledger in his safe.';
const project = { title: loglineTitle(logline), logline };

describe('projectTitle', () => {
  it('ends an older free-preview script title, cut mid-word from the logline, at a whole word with an ellipsis', () => {
    expect(projectTitle(project, 'A Broke Pastry Chef Signs a 90-day Marriage Contract with the Heir Whose Family Ruined Her Father — and on the Wedding N'))
      .toBe('A Broke Pastry Chef Signs a 90-day Marriage Contract with the Heir Whose Family Ruined Her Father — and on the Wedding…');
    expect(projectTitle(project, 'A Broke Pastry Chef Signs a 90-day Marriage Contract with the Heir Whose Family Ruined Her Father —'), 'never ends on a dash')
      .toBe('A Broke Pastry Chef Signs a 90-day Marriage Contract with the Heir Whose Family Ruined Her Father…');
  });

  it('keeps a whole script title, a first-clause title, and a title the user gave', () => {
    expect(projectTitle(project, 'The Night-shift Nurse')).toBe('The Night-shift Nurse');
    const clause = 'In a small town, a florist sees every death coming.';
    expect(projectTitle({ title: loglineTitle(clause), logline: clause }, 'In a Small Town')).toBe('In a Small Town');
    expect(projectTitle({ title: 'Ninety Days', logline }, 'The Ledger')).toBe('Ninety Days');
    expect(projectTitle(project, undefined)).toBe(loglineTitle(logline));
  });
});
