'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, foreign } = require('../src/lib/subpick');
const best = (tracks, lang = 'en') => { const i = describe(tracks, lang).findIndex((t) => t.best); return i; };

test('captions: the whole dialogue is chosen, not the signs, whatever comes first or is marked as the default', () => {
  assert.equal(best([{ lang: 'eng', title: 'Signs & Songs', default: true }, { lang: 'eng', title: 'Full Subtitles' }]), 1);
  assert.equal(best([{ lang: 'eng', title: 'Signs/Songs [Group]', default: true, forced: true }, { lang: 'eng', title: 'Dialogue' }]), 1);
  assert.equal(best([{ lang: 'eng', title: 'S&S' }, { lang: 'eng', title: 'English' }]), 1);
  assert.equal(best([{ lang: 'eng', title: 'Full + Signs & Songs' }, { lang: 'eng', title: 'Signs' }]), 0);
  assert.equal(best([{ lang: 'eng', title: '', lines: 38, default: true }, { lang: 'eng', title: '', lines: 402 }]), 1);   // nothing said: the number of lines tells
  assert.equal(best([{ lang: 'eng', title: 'Signs & Songs' }]), -1);                                                 // only signs: nothing to show by itself
});
test('captions: language by tag, by name, or by being the only one', () => {
  assert.equal(best([{ lang: 'spa', title: '' }, { lang: 'eng', title: '' }]), 1);
  assert.equal(best([{ lang: 'spa', title: '' }, { lang: 'pt-BR', title: '' }]), -1);
  assert.equal(best([{ lang: '', title: '' }]), 0);                                  // no label at all: taken for the viewer's
  assert.equal(best([{ lang: 'und', title: 'Español' }, { lang: 'und', title: 'English subs' }]), 1);
  assert.equal(best([{ lang: '', title: '' }, { lang: 'eng', title: '' }]), 1);
  assert.equal(best([{ lang: 'en-US', title: '' }]), 0);
  assert.equal(best([{ lang: 'eng', title: 'SDH', default: true }, { lang: 'eng', title: '' }]), 1);     // plain before the one with sounds
  assert.equal(best([{ lang: 'eng', title: 'SDH' }]), 0);
  assert.equal(best([{ lang: 'eng', title: 'Commentary by the director' }]), -1);
});
test('captions: names a person can tell apart', () => {
  assert.deepEqual(describe([{ lang: 'eng', title: 'Signs & Songs' }, { lang: 'eng', title: 'English' }, { lang: 'eng', title: '', forced: true }, { lang: 'eng', title: '' }, { lang: '', title: '' }], 'en').map((t) => t.label),
    ['English · Signs & Songs', 'English', 'English · signs and foreign parts only', 'English 2', 'Captions']);
  assert.deepEqual([foreign('jpn', 'en'), foreign('eng', 'en'), foreign('', 'en'), foreign('und', 'en')], [true, false, false, false]);
});
