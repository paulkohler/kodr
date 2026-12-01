import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  attachTuiInput,
  cleanPaste,
  createKeyDecoder,
  createMouseDecoder,
  DEFAULT_MAX_PASTE_CHARS,
  legacyKey,
  maxPasteChars,
  NEWLINE_KEY,
} from '../src/tui-input.mjs';

function capture(maxLength) {
  const text = [];
  const wheels = [];
  const decoder = createMouseDecoder(
    (value) => text.push(value),
    (value) => wheels.push(value),
    maxLength,
  );
  return { decoder, wheels, text: () => text.join('') };
}

describe('TUI mouse input', () => {
  it('consumes SGR reports at every chunk boundary and preserves adjacent keys', () => {
    const report = '\x1b[<64;10;5M';
    for (let split = 0; split <= report.length; split += 1) {
      const io = capture();
      io.decoder.write(`a${report.slice(0, split)}`);
      io.decoder.write(`${report.slice(split)}b\x1b[<65;10;5Mc`);
      assert.deepEqual(io.wheels, [-1, 1]);
      assert.equal(io.text(), 'abc');
    }
  });

  it('consumes legacy reports split byte by byte', () => {
    const io = capture();
    const up = `\x1b[M${String.fromCharCode(96, 42, 37)}`;
    const down = `\x1b[M${String.fromCharCode(97, 42, 37)}`;
    for (const ch of up + down) {
      io.decoder.write(ch);
    }
    assert.deepEqual(io.wheels, [-1, 1]);
    assert.equal(io.text(), '');
  });

  it('ignores clicks, release, motion, and horizontal wheels, accepts modified vertical wheels', () => {
    const io = capture();
    io.decoder.write(
      '\x1b[<0;1;1M\x1b[<64;1;1m\x1b[<96;1;1M\x1b[<66;1;1M\x1b[<67;1;1M\x1b[<72;1;1M',
    );
    assert.deepEqual(io.wheels, [-1]);
    assert.equal(io.text(), '');
  });

  it('discards malformed, invalid-coordinate, oversized, and expired reports', () => {
    const io = capture(20);
    io.decoder.write('\x1b[<oopsM\x1b[<64;0;1M\x1b[<64;1;1;2M');
    io.decoder.write(`\x1b[<64;${'9'.repeat(200)};1Mok`);
    io.decoder.write('\x1b[<64;');
    io.decoder.flush();
    io.decoder.write('yes');
    assert.deepEqual(io.wheels, []);
    assert.equal(io.text(), 'okyes');
  });

  it('preserves normal escapes and recovers control keys from incomplete reports', () => {
    const io = capture();
    io.decoder.write('\x1b[A\x1b[1;5F\x1b[<64;\x03');
    io.decoder.write('\x1b');
    io.decoder.flush();
    assert.equal(io.text(), '\x1b[A\x1b[1;5F\x03\x1b');
  });

  it('decodes split UTF-8 input and removes its listener and expiry timer on cleanup', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stdin = new PassThrough();
    const keys = [];
    const wheels = [];
    const detach = attachTuiInput(
      stdin,
      (text, key) => keys.push(text || key.sequence),
      (delta) => wheels.push(delta),
      { mouseEscapeTimeoutMs: 20 },
    );
    const unicode = Buffer.from('猫');
    stdin.write(unicode.subarray(0, 1));
    stdin.write(unicode.subarray(1));
    stdin.write('\x1b[<64;');
    t.mock.timers.tick(20);
    stdin.write('x');
    assert.deepEqual(keys, ['猫', 'x']);
    stdin.write('\x1b[<65;');
    detach();
    detach();
    assert.equal(stdin.listenerCount('data'), 0);
    t.mock.timers.tick(1000);
    stdin.write('1;1My');
    assert.deepEqual(keys, ['猫', 'x']);
    assert.deepEqual(wheels, []);
  });
});

function keyCapture(maxPaste = 1000) {
  const text = [];
  const pastes = [];
  const decoder = createKeyDecoder(
    (value) => text.push(value),
    (paste) => pastes.push(paste),
    maxPaste,
  );
  return { decoder, pastes, text: () => text.join('') };
}

describe('TUI paste and modified-key input', () => {
  it('the input filter delivers a bracketed paste as one paste, not keypresses', () => {
    const stdin = new PassThrough();
    const keys = [];
    const pastes = [];
    const detach = attachTuiInput(
      stdin,
      (text, key) => keys.push(key.name || text),
      () => {},
      { onPaste: (paste) => pastes.push(paste) },
    );
    stdin.write('a\x1b[200~line one\r\n\tline two\x1b[201~b');
    detach();
    assert.deepEqual(pastes, [{ text: 'line one\n\tline two' }]);
    assert.deepEqual(keys, ['a', 'b'], 'no return or tab key from the paste');
  });

  it('a paste split across input chunks, including inside its markers, arrives whole', () => {
    const input = 'x\x1b[200~one\ntwo\x1b[201~y';
    for (let split = 0; split <= input.length; split += 1) {
      const io = keyCapture();
      io.decoder.write(input.slice(0, split));
      io.decoder.write(input.slice(split));
      assert.deepEqual(io.pastes, [{ text: 'one\ntwo' }], `split at ${split}`);
      assert.equal(io.text(), 'xy');
    }
  });

  it('a paste normalises CRLF and CR to LF and drops control characters other than tab and newline', () => {
    assert.equal(cleanPaste('a\r\nb\rc\nd'), 'a\nb\nc\nd');
    assert.equal(cleanPaste('tab\there\x1b[31m\x07\x00\x7f'), 'tab\there[31m');
  });

  it('a paste over maxPasteChars is discarded with its size reported, and stops buffering', () => {
    const io = keyCapture(10);
    io.decoder.write(`\x1b[200~${'x'.repeat(5000)}`);
    io.decoder.write('\x1b[201~after');
    assert.deepEqual(io.pastes, [{ tooLarge: 5000 }]);
    assert.equal(io.text(), 'after', 'typing resumes after the end marker');
  });

  it('kitty Shift+Enter and modifyOtherKeys Shift+Enter arrive as one newline key, with nothing typed', () => {
    const io = keyCapture();
    io.decoder.write('a\x1b[13;2ub\x1b[27;2;13~c');
    assert.equal(io.text(), `a${NEWLINE_KEY}b${NEWLINE_KEY}c`);

    const stdin = new PassThrough();
    const keys = [];
    const detach = attachTuiInput(
      stdin,
      (_text, key) => keys.push(key),
      () => {},
    );
    stdin.write('\x1b[13;2u\x1b[27;2;13~');
    detach();
    assert.equal(keys.length, 2);
    for (const key of keys) {
      assert.equal(key.name, 'return');
      assert.equal(key.meta, true);
    }
  });

  it('CSI-u Ctrl+C, Ctrl+P, and Escape are translated to their legacy bytes', () => {
    const io = keyCapture();
    io.decoder.write('\x1b[99;5u\x1b[112;5u\x1b[27u\x1b[97;3u\x1b[13u\x1b[97u');
    assert.equal(io.text(), '\x03\x10\x1b\x1ba\ra');
    assert.equal(legacyKey(9, 1), '\t');
    assert.equal(legacyKey(127, 1), '\x7f');
  });

  it('kitty Super+Backspace, Ctrl+Backspace, and Alt+Backspace translate to Ctrl+U, Ctrl+W, and ESC DEL', () => {
    const io = keyCapture();
    io.decoder.write('\x1b[127;9u\x1b[127;5u\x1b[127;3u\x1b[127;17u');
    assert.equal(io.text(), '\x15\x17\x1b\x7f', 'hyper+Backspace is dropped');
    assert.equal(legacyKey(127, 10), '\x15', 'Shift+Cmd+Backspace too');
  });

  it('the key decoder turns a kitty or modifyOtherKeys Shift+Tab into CSI Z', () => {
    const io = keyCapture();
    io.decoder.write('\x1b[9;2u\x1b[27;2;9~\x1b[9u');
    assert.equal(io.text(), '\x1b[Z\x1b[Z\t', 'plain Tab stays Tab');
  });

  it('the key decoder reports a kitty or modifyOtherKeys Esc at once, and a lone legacy ESC on flush', () => {
    const text = [];
    let escapes = 0;
    const decoder = createKeyDecoder(
      (value) => text.push(value),
      () => {},
      1000,
      128,
      () => {
        escapes += 1;
      },
    );
    decoder.write('\x1b[27u\x1b[27;1;27~');
    assert.equal(escapes, 2);
    decoder.write('\x1b');
    assert.equal(escapes, 2, 'a lone ESC waits');
    assert.equal(decoder.hasLoneEscape(), true);
    decoder.flush();
    assert.equal(escapes, 3);
    decoder.write('\x1b\x1b');
    decoder.flush();
    assert.equal(escapes, 5, 'two presses in one read are two');
    decoder.write('\x1b[27;3u'); // Alt+Esc stays a meta key
    assert.equal(escapes, 5);
    assert.deepEqual(text, ['\x1b\x1b']);
  });

  it('the key decoder reports focus in and out and passes nothing on for them', () => {
    const text = [];
    const focus = [];
    const decoder = createKeyDecoder(
      (value) => text.push(value),
      () => {},
      1000,
      128,
      () => {},
      (focused) => focus.push(focused),
    );
    decoder.write('a\x1b[Ob\x1b');
    decoder.write('[Ic');
    assert.deepEqual(focus, [false, true]);
    assert.deepEqual(text, ['a', 'b', 'c']);
    const stdin = new PassThrough();
    const keys = [];
    const seen = [];
    const detach = attachTuiInput(
      stdin,
      (str, key) => keys.push(key.name || str),
      () => {},
      { onFocus: (focused) => seen.push(focused) },
    );
    stdin.write('\x1b[Ox\x1b[I');
    detach();
    assert.deepEqual(seen, [false, true]);
    assert.deepEqual(keys, ['x']);
  });

  it('an ESC followed by more input stays a sequence or Alt+key, not an Esc press', () => {
    const text = [];
    let escapes = 0;
    const decoder = createKeyDecoder(
      (value) => text.push(value),
      () => {},
      1000,
      128,
      () => {
        escapes += 1;
      },
    );
    decoder.write('\x1b\x7f'); // Option+Delete
    decoder.write('\x1bb\x1b[A');
    decoder.write('\x1b');
    decoder.write('[B'); // split across reads before the timeout
    assert.equal(escapes, 0);
    assert.equal(decoder.hasLoneEscape(), false);
    assert.deepEqual(text, ['\x1b\x7f', '\x1bb', '\x1b[A', '\x1b[B']);
  });

  it('the input filter delivers a lone ESC as the escape key after escapeKeyTimeoutMs, not mouseEscapeTimeoutMs', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stdin = new PassThrough();
    const keys = [];
    const detach = attachTuiInput(
      stdin,
      (text, key) => keys.push(key.name || text),
      () => {},
      { escapeKeyTimeoutMs: 30, mouseEscapeTimeoutMs: 500 },
    );
    stdin.write('\x1b');
    t.mock.timers.tick(29);
    assert.deepEqual(keys, []);
    t.mock.timers.tick(1);
    assert.deepEqual(keys, ['escape']);
    stdin.write('\x1b[27u');
    assert.deepEqual(keys, ['escape', 'escape'], 'kitty Esc needs no wait');
    stdin.write('\x1b[');
    t.mock.timers.tick(30);
    assert.deepEqual(keys.length, 2, 'an incomplete CSI keeps the long wait');
    detach();
  });

  it('an unknown CSI-u key is dropped rather than typed', () => {
    const io = keyCapture();
    // A kitty private-use key (keypad), a super-modified key, and a control
    // codepoint: none has a legacy equivalent.
    io.decoder.write('a\x1b[57399u\x1b[97;9u\x1b[5;5ub');
    assert.equal(io.text(), 'ab');
  });

  it('maxPasteChars takes the option, then KODR_MAX_PASTE_CHARS, then the default', (t) => {
    const saved = process.env.KODR_MAX_PASTE_CHARS;
    t.after(() => {
      if (saved === undefined) {
        delete process.env.KODR_MAX_PASTE_CHARS;
      } else {
        process.env.KODR_MAX_PASTE_CHARS = saved;
      }
    });
    delete process.env.KODR_MAX_PASTE_CHARS;
    assert.equal(maxPasteChars(undefined), DEFAULT_MAX_PASTE_CHARS);
    process.env.KODR_MAX_PASTE_CHARS = '500';
    assert.equal(maxPasteChars(undefined), 500);
    assert.equal(maxPasteChars(50), 50);
  });

  it('other escape sequences pass through untouched, and a runaway one is dropped', () => {
    const io = keyCapture();
    io.decoder.write('\x1b[A\x1b[1;5H\x1b[<64;1;1M');
    assert.equal(io.text(), '\x1b[A\x1b[1;5H\x1b[<64;1;1M');

    const runaway = keyCapture();
    runaway.decoder.write(`\x1b[${'1;'.repeat(500)}uok`);
    assert.equal(runaway.text(), 'ok');
  });
});
