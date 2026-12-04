import { describe, it, expect, beforeEach } from 'vitest';
import { forgetPersonEdits, markPersonEditsSent, notePersonEdit, personEditsForMessage } from '../person-edits';

beforeEach(() => { forgetPersonEdits('p'); forgetPersonEdits('q'); });

describe('the line about the person\'s edits', () => {
  it('names the edits of one document on one line', () => {
    notePersonEdit('p', '/room.scene.json', 'modeller', 'moved armchair');
    notePersonEdit('p', '/room.scene.json', 'modeller', '  duplicated   chair as chair-2 ');
    expect(personEditsForMessage('p')).toBe('Since your last turn the user edited /room.scene.json in the modeller screen: moved armchair, duplicated chair as chair-2.');
  });

  it('counts edits without a label, and those past eight', () => {
    for (let i = 1; i <= 10; i++) notePersonEdit('p', '/a.scene.json', 'modeller', `e${i}`);
    notePersonEdit('p', '/a.scene.json', 'modeller');
    const line = personEditsForMessage('p')!;
    expect(line).toBe('Since your last turn the user edited /a.scene.json in the modeller screen: e1, e2, e3, e4, e5, e6, e7, e8, and 3 more edits.');
    markPersonEditsSent('p', line);
    notePersonEdit('p', '/a.scene.json', 'modeller');
    expect(personEditsForMessage('p')).toBe('Since your last turn the user edited /a.scene.json in the modeller screen: 1 edit.');
  });

  it('lists several documents, and keeps projects apart', () => {
    notePersonEdit('p', '/a.scene.json', 'modeller', 'moved a');
    notePersonEdit('p', '/b.table.csv', 'sheets', 'sorted by date');
    notePersonEdit('q', '/c.scene.json', 'modeller', 'x');
    const line = personEditsForMessage('p')!;
    expect(line).toBe('Since your last turn the user edited:\n- /a.scene.json in the modeller screen: moved a\n- /b.table.csv in the sheets screen: sorted by date');
    markPersonEditsSent('p', line);
    expect(personEditsForMessage('p')).toBeNull();
    expect(personEditsForMessage('q')).toBe('Since your last turn the user edited /c.scene.json in the modeller screen: x.');
  });

  it('keeps an edit saved after the line was made for the next message', () => {
    notePersonEdit('p', '/a.scene.json', 'modeller', 'moved a');
    const sent = personEditsForMessage('p')!;
    notePersonEdit('p', '/a.scene.json', 'modeller', 'turned a');
    markPersonEditsSent('p', sent);
    expect(personEditsForMessage('p')).toBe('Since your last turn the user edited /a.scene.json in the modeller screen: turned a.');
  });

  it('spends nothing for a line it did not make', () => {
    notePersonEdit('p', '/a.scene.json', 'modeller', 'moved a');
    markPersonEditsSent('p', 'Since your last turn the user edited something else.');
    expect(personEditsForMessage('p')).toBe('Since your last turn the user edited /a.scene.json in the modeller screen: moved a.');
  });
});
