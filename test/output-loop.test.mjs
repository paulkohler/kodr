import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createLoopDetector,
  DEFAULT_MAX_OUTPUT_REPEATS,
  maxOutputRepeats,
  outputLoopConfig,
} from '../src/output-loop.mjs';

const PASSAGE =
  'Actually, wait. Let me re-read the function more carefully: "if (!config.timeout) return DEFAULT_TIMEOUT;" Hmm, maybe a zero timeout is meant to fall through to the default as well. ';
const PREFIX =
  'Now I have the module and its callers. Let me note the issues I spotted:\n';

/** Feed text in small chunks, returning the first hit and how much was fed. */
function feedAll(detector, text, chunk = 37) {
  for (let i = 0; i < text.length; i += chunk) {
    const hit = detector.feed(text.slice(i, i + chunk));
    if (hit) {
      return { hit, fed: Math.min(i + chunk, text.length) };
    }
  }
  return { hit: null, fed: text.length };
}

describe('createLoopDetector', () => {
  it('the detector fires once a passage repeats the configured number of times and reports its period and start', () => {
    const detector = createLoopDetector({ repeats: 6, probeChars: 120 });
    const { hit, fed } = feedAll(detector, PREFIX + PASSAGE.repeat(40));
    assert.ok(hit, 'fired');
    assert.equal(hit.period, PASSAGE.length);
    assert.equal(
      hit.loopStart,
      PREFIX.length,
      'loop starts right after the prefix',
    );
    assert.equal(hit.passage, PASSAGE);
    assert.ok(hit.repeats >= 6);
    // Fires within about one check interval of the sixth copy, not at the end.
    assert.ok(fed < PREFIX.length + PASSAGE.length * 8, `fed ${fed}`);
  });

  it('the detector ignores text that never repeats and whitespace-only tails', () => {
    const prose = Array.from(
      { length: 400 },
      (_, i) => `Sentence ${i} says something new about module ${i % 7}. `,
    ).join('');
    assert.equal(feedAll(createLoopDetector({ repeats: 4 }), prose).hit, null);
    const indented = `code:\n${' '.repeat(5000)}`;
    assert.equal(
      feedAll(createLoopDetector({ repeats: 4 }), indented).hit,
      null,
    );
  });

  it('the detector stays silent when repeats is 0', () => {
    assert.equal(
      feedAll(createLoopDetector({ repeats: 0 }), PASSAGE.repeat(100)).hit,
      null,
    );
    assert.equal(
      feedAll(createLoopDetector(null), PASSAGE.repeat(100)).hit,
      null,
    );
  });

  it('copies are counted non-overlapping, so a short run of one character does not fire early', () => {
    const config = { repeats: 8, probeChars: 200 };
    // 1000 '=' hold 800 overlapping 200-char copies but only 5 non-overlapping.
    assert.equal(
      feedAll(createLoopDetector(config), `rule:${'='.repeat(1000)}`).hit,
      null,
    );
    assert.ok(
      feedAll(createLoopDetector(config), `rule:${'='.repeat(4000)}`).hit,
    );
  });

  it('only searches the trailing window, so a loop longer per copy than the window allows is not seen', () => {
    const copy = Array.from({ length: 60 }, (_, i) => `note ${i}; `).join('');
    const text = copy.repeat(6);
    const config = { repeats: 3, probeChars: 100 };
    assert.ok(
      feedAll(
        createLoopDetector({ ...config, windowChars: 4 * copy.length }),
        text,
      ).hit,
    );
    assert.equal(
      feedAll(
        createLoopDetector({ ...config, windowChars: 2 * copy.length }),
        text,
      ).hit,
      null,
    );
  });
});

describe('maxOutputRepeats', () => {
  it('maxOutputRepeats uses the option, then KODR_MAX_OUTPUT_REPEATS, then the default', () => {
    const original = process.env.KODR_MAX_OUTPUT_REPEATS;
    try {
      process.env.KODR_MAX_OUTPUT_REPEATS = '12';
      assert.equal(maxOutputRepeats(3), 3);
      assert.equal(maxOutputRepeats(0), 0);
      assert.equal(maxOutputRepeats(undefined), 12);
      delete process.env.KODR_MAX_OUTPUT_REPEATS;
      assert.equal(maxOutputRepeats(undefined), DEFAULT_MAX_OUTPUT_REPEATS);
    } finally {
      if (original === undefined) {
        delete process.env.KODR_MAX_OUTPUT_REPEATS;
      } else {
        process.env.KODR_MAX_OUTPUT_REPEATS = original;
      }
    }
  });

  it('outputLoopConfig fills probe and window defaults', () => {
    assert.deepEqual(outputLoopConfig({ maxOutputRepeats: 5 }), {
      repeats: 5,
      probeChars: 200,
      windowChars: 32768,
    });
  });
});
