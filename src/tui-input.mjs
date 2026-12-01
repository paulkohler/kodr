/**
 * Filter terminal input before readline: pastes, modified keys (kitty CSI-u
 * and xterm modifyOtherKeys), and mouse reports, none of which readline can
 * decode safely (specs/tui-multiline-input.yaml, specs/tui.yaml).
 */
import { emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

const ESC = '\x1b';
export const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
export const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l';
// Alternate-scroll: in the alternate screen, with mouse reporting off, the
// terminal sends the wheel as Up/Down arrow keys (specs/tui.yaml).
export const ALT_SCROLL_ON = '\x1b[?1007h';
export const ALT_SCROLL_OFF = '\x1b[?1007l';
// Bracketed paste: the terminal wraps a paste in ESC[200~ ... ESC[201~.
export const PASTE_ON = '\x1b[?2004h';
export const PASTE_OFF = '\x1b[?2004l';
// Ask for Shift+Enter to be distinguishable from Enter: the kitty keyboard
// protocol's disambiguate flag, and xterm's modifyOtherKeys level 1. A
// terminal that supports neither ignores both.
export const KEYS_ON = '\x1b[>1u\x1b[>4;1m';
export const KEYS_OFF = '\x1b[<u\x1b[>4;0m';
// Focus reporting: the terminal sends CSI I / CSI O as its window gains or
// loses focus (specs/tui-notify.yaml).
export const FOCUS_ON = '\x1b[?1004h';
export const FOCUS_OFF = '\x1b[?1004l';
const FOCUS_IN = `${ESC}[I`;
const FOCUS_OUT = `${ESC}[O`;

/** Default cap on one paste's size, in characters. */
// How long a lone ESC waits for more input before it is the Esc key
// (specs/tui-esc-interrupt.yaml). Overridable via options.escapeKeyTimeoutMs.
export const DEFAULT_ESCAPE_KEY_TIMEOUT_MS = 100;

export const DEFAULT_MAX_PASTE_CHARS = 200000;

const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
// What a newline key (Shift/Alt+Enter) becomes for readline: Alt+Enter, which
// readline decodes as { name: 'return', meta: true }.
export const NEWLINE_KEY = `${ESC}\r`;
// Modifier bits (the reported value minus one); lock keys are ignored.
const MOD_SHIFT = 1;
const MOD_ALT = 2;
const MOD_CTRL = 4;
const MOD_SUPER = 8;
const MOD_OTHER = MOD_SUPER | 16 | 32; // super, hyper, meta: no legacy equivalent
// What Cmd+Backspace and Ctrl+Backspace become (specs/tui-line-editing.yaml):
// Ctrl+U, delete to line start; Ctrl+W, delete word back.
const CTRL_U = '\x15';
const BACK_TAB = `${ESC}[Z`;
const CTRL_W = '\x17';

/**
 * Paste-size cap: option, then KODR_MAX_PASTE_CHARS, then the default.
 * @param {number} [option]
 * @returns {number}
 */
export function maxPasteChars(option) {
  if (Number.isInteger(option) && option > 0) {
    return option;
  }
  const fromEnv = Number.parseInt(process.env.KODR_MAX_PASTE_CHARS, 10);
  if (Number.isInteger(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return DEFAULT_MAX_PASTE_CHARS;
}

/**
 * Normalise pasted text: CRLF and CR become LF; control characters other
 * than newline and tab are dropped.
 * @param {string} text
 * @returns {string}
 */
export function cleanPaste(text) {
  return (
    text
      .replace(/\r\n?/g, '\n')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: dropping control characters is the point
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
  );
}

/**
 * Legacy bytes for a modified key reported as (codepoint, modifiers), or ''
 * to drop it. Shift/Alt+Enter become NEWLINE_KEY; Cmd/Ctrl+Backspace become
 * Ctrl+U/Ctrl+W; Shift+Tab becomes CSI Z, the legacy back-tab readline
 * decodes (specs/tui-plan-mode.yaml).
 * @param {number} code
 * @param {number} reported - The modifier field (1 + bitmask), 1 when absent
 * @returns {string}
 */
export function legacyKey(code, reported) {
  const mods = (reported - 1) & 0x3f;
  if (code === 127) {
    return backspaceKey(mods);
  }
  if (mods & MOD_OTHER) {
    return '';
  }
  if (code === 13) {
    return enterKey(mods);
  }
  if (code === 9 && mods & MOD_SHIFT) {
    return BACK_TAB;
  }
  if (code === 27 || code === 9) {
    return withAlt(String.fromCharCode(code), mods);
  }
  if (code < 32 || (code >= 0xe000 && code <= 0xf8ff) || code > 0x10ffff) {
    return '';
  }
  return withAlt(printableKey(code, mods), mods);
}

// Cmd(Super)+Backspace deletes to line start, Ctrl+Backspace a word; Alt
// keeps its ESC prefix (Option+Delete, a word too).
function backspaceKey(mods) {
  if (mods & (MOD_OTHER & ~MOD_SUPER)) {
    return '';
  }
  if (mods & MOD_SUPER) {
    return CTRL_U;
  }
  if (mods & MOD_CTRL) {
    return CTRL_W;
  }
  return withAlt('\x7f', mods);
}

function enterKey(mods) {
  if (mods & (MOD_SHIFT | MOD_ALT)) {
    return NEWLINE_KEY;
  }
  return '\r';
}

function printableKey(code, mods) {
  const ch = String.fromCodePoint(code);
  if (mods & MOD_CTRL) {
    return ctrlChar(ch);
  }
  if (mods & MOD_SHIFT) {
    return ch.toUpperCase();
  }
  return ch;
}

function ctrlChar(ch) {
  const upper = ch.toUpperCase().charCodeAt(0);
  if (upper >= 64 && upper <= 95) {
    return String.fromCharCode(upper & 0x1f);
  }
  if (ch === ' ') {
    return '\x00';
  }
  return '';
}

function withAlt(text, mods) {
  if (text && mods & MOD_ALT) {
    return `${ESC}${text}`;
  }
  return text;
}

// After the ESC: [<code>(:alts)(;<mods>(:event))u -- kitty;
// [27;<mods>;<code>~ -- modifyOtherKeys. Anything else passes untouched.
const KITTY_KEY = /^\[(\d+)(?::[\d:]*)?(?:;(\d+)(?::\d+)?)?u$/;
const OTHER_KEYS = /^\[27;(\d+);(\d+)~$/;

/**
 * Translate one complete CSI sequence: a modified key to its legacy bytes,
 * anything else unchanged.
 * @param {string} seq
 * @returns {string}
 */
function translateCsi(seq) {
  const kitty = KITTY_KEY.exec(seq.slice(1));
  if (kitty) {
    return legacyKey(Number(kitty[1]), Number(kitty[2] || 1));
  }
  const other = OTHER_KEYS.exec(seq.slice(1));
  if (other) {
    return legacyKey(Number(other[2]), Number(other[1]));
  }
  return seq;
}

/**
 * Stateful, chunk-independent key decoder ahead of the mouse decoder. Pastes
 * go to onPaste whole; modified keys are translated; everything else passes
 * to onText unchanged. flush() expires an incomplete escape (never a paste).
 * With onEscape, the Esc key -- a kitty/modifyOtherKeys Esc, or a lone ESC
 * still pending at flush() -- goes there instead of onText
 * (specs/tui-esc-interrupt.yaml). With onFocus, focus reports go there
 * (true for in) and nowhere else (specs/tui-notify.yaml).
 * @param {(text: string) => void} onText
 * @param {(paste: { text: string } | { tooLarge: number }) => void} onPaste
 * @param {number} maxPaste
 * @param {number} [maxSequence] - Longer escape sequences are dropped
 * @param {() => void} [onEscape]
 * @param {(focused: boolean) => void} [onFocus]
 */
export function createKeyDecoder(
  onText,
  onPaste,
  maxPaste,
  maxSequence = 128,
  onEscape = undefined,
  onFocus = undefined,
) {
  let pending = '';
  let oversized = false;
  let paste = null; // { text, size, tail } while inside a paste

  function pasteChar(ch) {
    paste.size += 1;
    paste.tail = (paste.tail + ch).slice(-PASTE_END.length);
    if (paste.size <= maxPaste + PASTE_END.length) {
      paste.text += ch;
    }
    if (paste.tail !== PASTE_END) {
      return;
    }
    const size = paste.size - PASTE_END.length;
    const text = paste.text.slice(0, -PASTE_END.length);
    paste = null;
    if (size > maxPaste) {
      onPaste({ tooLarge: size });
    } else {
      onPaste({ text: cleanPaste(text) });
    }
  }

  function character(ch) {
    if (paste) {
      pasteChar(ch);
    } else if (ch === ESC) {
      flush();
      pending = ESC;
    } else if (pending === ESC && ch === '[') {
      pending += ch;
    } else if (pending.startsWith(`${ESC}[`)) {
      csiChar(ch);
    } else {
      const text = pending + ch;
      pending = '';
      onText(text);
    }
  }

  function csiChar(ch) {
    pending += ch;
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      // A control character can't be inside a CSI: give up on it, keeping
      // the control key itself.
      let text = pending;
      if (oversized) {
        text = ch;
      }
      pending = '';
      oversized = false;
      onText(text);
      return;
    }
    if (code < 0x40 || code > 0x7e) {
      // Parameter or intermediate byte; a runaway sequence stops buffering.
      if (pending.length > maxSequence) {
        oversized = true;
        pending = `${ESC}[`;
      }
      return;
    }
    const seq = pending;
    pending = '';
    if (oversized) {
      oversized = false;
      return;
    }
    if (seq === PASTE_START) {
      paste = { text: '', size: 0, tail: '' };
      return;
    }
    if (onFocus && (seq === FOCUS_IN || seq === FOCUS_OUT)) {
      onFocus(seq === FOCUS_IN);
      return;
    }
    const out = translateCsi(seq);
    if (out === ESC && onEscape) {
      onEscape();
    } else if (out) {
      onText(out);
    }
  }

  function flush() {
    const text = pending;
    const skip = oversized;
    pending = '';
    oversized = false;
    if (text === ESC && onEscape) {
      onEscape();
    } else if (text && !skip) {
      onText(text);
    }
  }

  return {
    write(text) {
      for (const ch of text) {
        character(ch);
      }
    },
    flush,
    hasPending: () => pending !== '',
    hasLoneEscape: () => pending === ESC,
  };
}

/** Positive wheel deltas move down; all other mouse events are consumed. */
function wheel(button, onWheel) {
  if (!(button & 64) || button & 32 || (button & 3) > 1) {
    return;
  }
  if (button & 1) {
    onWheel(1);
  } else {
    onWheel(-1);
  }
}

/** Stateful, chunk-independent decoder; flush expires incomplete escapes. */
export function createMouseDecoder(onText, onWheel, maxLength = 128) {
  let pending = '';
  let discard = false;

  function sgr(ch) {
    if (ch === 'M' || ch === 'm') {
      const match = new RegExp(`^${ESC}\\[<(\\d+);(\\d+);(\\d+)$`).exec(
        pending,
      );
      if (
        !discard &&
        match &&
        ch === 'M' &&
        match.slice(1).every((value) => Number.isSafeInteger(Number(value))) &&
        Number(match[2]) > 0 &&
        Number(match[3]) > 0
      ) {
        wheel(Number(match[1]), onWheel);
      }
      pending = '';
      discard = false;
    } else if (pending.length < maxLength && !discard) {
      pending += ch;
    } else {
      discard = true;
    }
  }

  function character(ch) {
    if (pending.startsWith(`${ESC}[M`)) {
      pending += ch;
      if (pending.length === 6) {
        wheel(pending.charCodeAt(3) - 32, onWheel);
        pending = '';
      }
    } else if (ch === ESC) {
      flush();
      pending = ESC;
    } else if (pending.startsWith(`${ESC}[<`)) {
      if (ch < ' ') {
        pending = '';
        discard = false;
        onText(ch);
      } else {
        sgr(ch);
      }
    } else if (pending === ESC && ch === '[') {
      pending += ch;
    } else if (pending === `${ESC}[` && (ch === '<' || ch === 'M')) {
      pending += ch;
    } else {
      const text = pending + ch;
      pending = '';
      onText(text);
    }
  }

  function flush() {
    if (pending === ESC || pending === `${ESC}[`) {
      onText(pending);
    }
    pending = '';
    discard = false;
  }

  return {
    write(text) {
      for (const ch of text) {
        character(ch);
      }
    },
    flush,
    hasPending: () => pending !== '',
  };
}

/**
 * Wire the decoders to an input stream; return an idempotent cleanup
 * function. options.onPaste receives each bracketed paste.
 */
export function attachTuiInput(stdin, onKey, onWheel, options = {}) {
  const keys = new PassThrough();
  const unicode = new StringDecoder('utf8');
  const timeoutMs = options.mouseEscapeTimeoutMs ?? 500;
  const escapeMs = options.escapeKeyTimeoutMs ?? DEFAULT_ESCAPE_KEY_TIMEOUT_MS;
  let timer;
  let closed = false;
  const mouse = createMouseDecoder(
    (text) => {
      if (!closed) {
        keys.write(text);
      }
    },
    (direction) => {
      if (!closed) {
        onWheel(direction);
      }
    },
    options.maxMouseSequenceLength ?? 128,
  );
  const decoder = createKeyDecoder(
    (text) => mouse.write(text),
    (paste) => {
      if (!closed && options.onPaste) {
        options.onPaste(paste);
      }
    },
    maxPasteChars(options.maxPasteChars),
    options.maxMouseSequenceLength ?? 128,
    () => {
      // Straight to the handler: readline would hold a lone ESC another
      // 500ms waiting for a sequence.
      if (!closed) {
        onKey(ESC, { name: 'escape', sequence: ESC });
      }
    },
    (focused) => {
      if (!closed && options.onFocus) {
        options.onFocus(focused);
      }
    },
  );
  function expire() {
    decoder.flush();
    mouse.flush();
  }
  emitKeypressEvents(keys);
  keys.on('keypress', onKey);

  function onData(chunk) {
    if (closed) {
      return;
    }
    clearTimeout(timer);
    let text = chunk;
    if (Buffer.isBuffer(chunk)) {
      text = unicode.write(chunk);
    }
    decoder.write(text);
    if (closed) {
      return;
    }
    if (decoder.hasLoneEscape()) {
      timer = setTimeout(expire, escapeMs);
    } else if (decoder.hasPending() || mouse.hasPending()) {
      timer = setTimeout(expire, timeoutMs);
    }
  }

  stdin.on('data', onData);
  return () => {
    closed = true;
    clearTimeout(timer);
    stdin.removeListener('data', onData);
    keys.removeListener('keypress', onKey);
    keys.destroy();
  };
}
