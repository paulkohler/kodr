import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { notifySequence } from '../src/tui-notify.mjs';

describe('tui notify', () => {
  it('notifySequence is BEL then OSC 9 with the message, control characters removed and the subject clipped', () => {
    assert.equal(
      notifySequence('finished', 'fix the\n\x1b[31mtests\x07'),
      '\x07\x1b]9;kodr: finished -- fix the [31mtests\x07',
    );
    const long = notifySequence('stopped', 'x'.repeat(100));
    assert.ok(long.includes(`-- ${'x'.repeat(59)}…\x07`));
    assert.equal(
      notifySequence('waiting for approval', ''),
      '\x07\x1b]9;kodr: waiting for approval\x07',
    );
  });
});
