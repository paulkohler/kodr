/**
 * Output-loop detection for streamed model text (specs/output-loop-guard.yaml).
 * A thinking model can lock into repeating one passage until the request
 * times out; this spots the repetition in a bounded trailing window so the
 * client can cut the stream off early.
 */

export const DEFAULT_MAX_OUTPUT_REPEATS = 8;
export const DEFAULT_OUTPUT_LOOP_PROBE_CHARS = 200;
export const DEFAULT_OUTPUT_LOOP_WINDOW_CHARS = 32768;
/** Appended characters between checks; keeps the scan cost flat. */
export const OUTPUT_LOOP_CHECK_EVERY_CHARS = 256;

/**
 * The repeats threshold: option, then KODR_MAX_OUTPUT_REPEATS, then the
 * default. 0 disables the guard.
 * @param {number} [option]
 * @returns {number}
 */
export function maxOutputRepeats(option) {
  if (Number.isSafeInteger(option) && option >= 0) {
    return option;
  }
  const fromEnv = Number.parseInt(process.env.KODR_MAX_OUTPUT_REPEATS, 10);
  if (Number.isSafeInteger(fromEnv) && fromEnv >= 0) {
    return fromEnv;
  }
  return DEFAULT_MAX_OUTPUT_REPEATS;
}

/**
 * Build the chat() outputLoop parameter from tool-loop options.
 * @param {{ maxOutputRepeats?: number, outputLoopProbeChars?: number, outputLoopWindowChars?: number }} [options]
 * @returns {{ repeats: number, probeChars: number, windowChars: number }}
 */
export function outputLoopConfig(options = {}) {
  return {
    repeats: maxOutputRepeats(options.maxOutputRepeats),
    probeChars: positiveOr(
      options.outputLoopProbeChars,
      DEFAULT_OUTPUT_LOOP_PROBE_CHARS,
    ),
    windowChars: positiveOr(
      options.outputLoopWindowChars,
      DEFAULT_OUTPUT_LOOP_WINDOW_CHARS,
    ),
  };
}

function positiveOr(value, fallback) {
  if (Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  return fallback;
}

/**
 * @typedef {object} LoopHit
 * @property {number} repeats - Copies found (at least the threshold)
 * @property {number} period - Distance between the last two copies
 * @property {string} passage - One copy of the repeated text
 * @property {number} loopStart - Offset in the fed text where the loop begins
 */

/**
 * Create a detector fed one stream field's text as it arrives. feed() returns
 * a LoopHit the first time the tail has repeated `repeats` times, else null.
 * A null config or repeats of 0 yields a detector that never fires.
 * @param {{ repeats?: number, probeChars?: number, windowChars?: number, checkEvery?: number }|null} [config]
 * @returns {{ feed: (text: string) => LoopHit|null }}
 */
export function createLoopDetector(config) {
  const repeats = config?.repeats || 0;
  const probeChars = config?.probeChars || DEFAULT_OUTPUT_LOOP_PROBE_CHARS;
  const windowChars = config?.windowChars || DEFAULT_OUTPUT_LOOP_WINDOW_CHARS;
  const checkEvery = config?.checkEvery || OUTPUT_LOOP_CHECK_EVERY_CHARS;
  let buf = '';
  let total = 0;
  let sinceCheck = 0;

  function feed(text) {
    if (repeats <= 0 || !text) {
      return null;
    }
    buf += text;
    total += text.length;
    // Trim lazily (at twice the window) so slicing stays amortized.
    if (buf.length > windowChars * 2) {
      buf = buf.slice(-windowChars);
    }
    sinceCheck += text.length;
    if (sinceCheck < checkEvery) {
      return null;
    }
    sinceCheck = 0;
    const win = buf.slice(-windowChars);
    return findLoop(win, total - win.length, repeats, probeChars);
  }

  return { feed };
}

/**
 * Look for `repeats` non-overlapping copies of the window's last probeChars
 * characters, scanning back from the tail.
 * @param {string} win - Trailing window of the field's text
 * @param {number} base - Offset of win[0] within the whole field
 * @param {number} repeats
 * @param {number} probeChars
 * @returns {LoopHit|null}
 */
export function findLoop(win, base, repeats, probeChars) {
  if (win.length < probeChars * repeats) {
    return null;
  }
  const probe = win.slice(-probeChars);
  if (!probe.trim()) {
    return null;
  }
  const positions = copyPositions(win, probe);
  if (positions.length < repeats) {
    return null;
  }
  // The nearest earlier copy, overlaps allowed: a passage shorter than the
  // probe would otherwise report a multiple of its true period.
  const period = positions[0] - win.lastIndexOf(probe, positions[0] - 1);
  const start = periodicStart(win, positions[positions.length - 1], period);
  return {
    repeats: positions.length,
    period,
    passage: win.slice(start, start + period),
    loopStart: base + start,
  };
}

/**
 * Walk back from the earliest copy while each character matches the one a
 * period later -- the first character of the repeating region, so the text
 * kept from before the loop is neither clipped nor carries a partial copy.
 */
function periodicStart(win, earliest, period) {
  let start = earliest;
  while (start > 0 && win[start - 1] === win[start - 1 + period]) {
    start -= 1;
  }
  return start;
}

/** Start offsets of every non-overlapping copy of probe, newest first. */
function copyPositions(win, probe) {
  const positions = [win.length - probe.length];
  for (;;) {
    const from = positions[positions.length - 1] - probe.length;
    if (from < 0) {
      return positions;
    }
    const idx = win.lastIndexOf(probe, from);
    if (idx === -1) {
      return positions;
    }
    positions.push(idx);
  }
}
