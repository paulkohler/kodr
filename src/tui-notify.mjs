/**
 * The bell and desktop notification the TUI sends when a long turn ends or
 * asks for approval while you look elsewhere (specs/tui-notify.yaml) --
 * pure.
 */

/** Default: a job must have run this long before it notifies. */
export const DEFAULT_NOTIFY_AFTER_MS = 30000;

// Most characters of the prompt or command named in the message.
const SUBJECT_CHARS = 60;

/**
 * BEL, then OSC 9 with `kodr: <event> -- <subject>`. Control characters in
 * the subject (which would end or corrupt the OSC) become spaces.
 * @param {string} event - finished | stopped | failed | waiting for approval
 * @param {string} subject - The prompt or command
 * @returns {string}
 */
export function notifySequence(event, subject) {
  let message = `kodr: ${event}`;
  const clipped = clip(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
    subject.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
  );
  if (clipped) {
    message += ` -- ${clipped}`;
  }
  return `\x07\x1b]9;${message}\x07`;
}

function clip(text) {
  const chars = [...text];
  if (chars.length <= SUBJECT_CHARS) {
    return text;
  }
  return `${chars.slice(0, SUBJECT_CHARS - 1).join('')}…`;
}
