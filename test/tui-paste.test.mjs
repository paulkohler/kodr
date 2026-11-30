import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  collapsePaste,
  createPasteRegistry,
  expandPastes,
  pastesIn,
  placeholderBefore,
} from '../src/tui-paste.mjs';

const lines = (n) =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

describe('tui paste', () => {
  it('collapsePaste returns a placeholder for a paste over either threshold and nothing for a small one', () => {
    const registry = createPasteRegistry();
    assert.equal(collapsePaste(registry, lines(10)), '');
    assert.equal(collapsePaste(registry, 'x'.repeat(1000)), '');
    assert.equal(collapsePaste(registry, lines(11)), '[paste #1 · 11 lines]');
    assert.equal(
      collapsePaste(registry, 'x'.repeat(1001)),
      '[paste #2 · 1001 characters]',
    );
    assert.equal(
      collapsePaste(registry, lines(3), { maxLines: 2 }),
      '[paste #3 · 3 lines]',
    );
    assert.equal(
      registry.byPlaceholder.get('[paste #1 · 11 lines]'),
      lines(11),
    );
  });

  it('expandPastes replaces each known placeholder and leaves edited or unknown ones alone', () => {
    const registry = createPasteRegistry();
    const a = collapsePaste(registry, lines(12));
    const b = collapsePaste(registry, lines(15));
    const text = `fix ${a} and ${b}, not [paste #1 · 99 lines] or [paste #9 · 12 lines]`;
    assert.equal(
      expandPastes(text, registry),
      `fix ${lines(12)} and ${lines(15)}, not [paste #1 · 99 lines] or [paste #9 · 12 lines]`,
    );
    assert.deepEqual(pastesIn(text, registry), [lines(12), lines(15)]);
    assert.equal(expandPastes('plain', createPasteRegistry()), 'plain');
  });

  it('placeholderBefore finds a whole placeholder ending at the cursor', () => {
    const registry = createPasteRegistry();
    const a = collapsePaste(registry, lines(12));
    const input = `see ${a} now`;
    const end = 4 + a.length;
    assert.equal(placeholderBefore(input, end, registry), 4);
    assert.equal(placeholderBefore(input, end - 1, registry), -1);
    assert.equal(placeholderBefore(input, input.length, registry), -1);
  });
});
