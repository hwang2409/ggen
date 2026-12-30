import { describe, expect, it } from 'vitest';
import { loglineTitle, projectTitle } from '../src/shared/progress';

const logline = 'A broke pastry chef signs a 90-day marriage contract with the heir whose family ruined her father — and on the wedding night she finds her father’s ledger in his safe.';
const project = { title: loglineTitle(logline), logline };

describe('projectTitle', () => {
  it('names the example project from its logline’s subject when its script title only repeats the logline (an older free-preview script)', () => {
    // the example project's shape: the title is still the logline, and its approved script v1 is titled with the logline cut mid-word
    expect(projectTitle(project, 'A Broke Pastry Chef Signs a 90-day Marriage Contract with the Heir Whose Family Ruined Her Father — and on the Wedding N')).toBe('The Broke Pastry Chef');
    expect(projectTitle(project, 'A Broke Pastry Chef Signs a 90-day Marriage Contract with the Heir Whose Family Ruined Her Father —')).toBe('The Broke Pastry Chef');
    for (const [line, title] of [['A street magician must expose her twin before midnight or lose the last memory of their mother.', 'The Street Magician'],
      ['A lighthouse keeper’s parrot is the only witness to a murder, and it repeats the killer’s last words.', 'The Lighthouse Keeper’s Parrot']]) {
      expect(projectTitle({ title: loglineTitle(line), logline: line }, line.slice(0, 60)), line).toBe(title);
    }
    const noSubject = 'Every night for ninety days she bakes the wedding cake for the family that ruined her father and burned down his bakery, then she finds the ledger.';
    expect(projectTitle({ title: loglineTitle(noSubject), logline: noSubject }, 'Every Night for Ninety Days She Bakes the Wedding Cake for the Fa'), 'no subject: the first clause, cut at a whole word')
      .toBe('Every Night for Ninety Days She Bakes the Wedding Cake for the Family That Ruined Her Father and Burned Down His Bakery');
  });

  it('keeps a whole script title, a first-clause title, and a title the user gave', () => {
    expect(projectTitle(project, 'The Night-shift Nurse')).toBe('The Night-shift Nurse');
    const clause = 'In a small town, a florist sees every death coming.';
    expect(projectTitle({ title: loglineTitle(clause), logline: clause }, 'In a Small Town')).toBe('In a Small Town');
    expect(projectTitle({ title: 'Ninety Days', logline }, 'The Ledger')).toBe('Ninety Days');
    expect(projectTitle(project, undefined)).toBe(loglineTitle(logline));
  });
});
