/**
 * /copy in the TUI (specs/tui-copy.yaml): the last answer or one of its code
 * blocks, sent to the terminal's clipboard as OSC 52 and piped to a local
 * clipboard command. Pure except pipeToCommand.
 */

import { spawn } from 'node:child_process';

export const DEFAULT_CLIPBOARD_TIMEOUT_MS = 2000;

const FENCE = /^( {0,3})(`{3,}|~{3,})/;

/**
 * The clipboard command for this machine, or '' for none.
 * @param {string} platform - process.platform
 * @param {Record<string, string|undefined>} env
 * @returns {string}
 */
export function defaultClipboardCommand(platform, env) {
  if (platform === 'darwin') {
    return 'pbcopy';
  }
  if (env.WAYLAND_DISPLAY) {
    return 'wl-copy';
  }
  if (env.DISPLAY) {
    return 'xclip -selection clipboard';
  }
  return '';
}

/**
 * The newest assistant text in the conversation, or ''.
 * @param {any[]} messages
 * @returns {string}
 */
export function lastAnswer(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'assistant') {
      continue;
    }
    const text = contentText(message.content).trim();
    if (text) {
      return text;
    }
  }
  return '';
}

function contentText(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      if (part?.type === 'text') {
        return part.text || '';
      }
      return '';
    })
    .join('');
}

/**
 * The fenced code blocks in Markdown text, each without its fence lines.
 * @param {string} text
 * @returns {string[]}
 */
export function codeBlocks(text) {
  const blocks = [];
  let open = null;
  let lines = [];
  for (const line of text.split('\n')) {
    const fence = FENCE.exec(line);
    if (!open) {
      if (fence) {
        open = { indent: fence[1].length, marker: fence[2] };
        lines = [];
      }
      continue;
    }
    if (closes(line, open.marker)) {
      blocks.push(lines.join('\n'));
      open = null;
      continue;
    }
    lines.push(unindent(line, open.indent));
  }
  if (open) {
    blocks.push(lines.join('\n'));
  }
  return blocks;
}

function closes(line, marker) {
  const fence = FENCE.exec(line);
  if (!fence || fence[2][0] !== marker[0] || fence[2].length < marker.length) {
    return false;
  }
  return line.slice(fence[0].length).trim() === '';
}

// A fence indented n spaces takes up to n spaces off each line (CommonMark).
function unindent(line, indent) {
  let cut = 0;
  while (cut < indent && line[cut] === ' ') {
    cut += 1;
  }
  return line.slice(cut);
}

/**
 * What `/copy <arg>` copies, or why it can't.
 * @param {any[]} messages
 * @param {string} arg - '' for the answer, or a block number
 * @returns {{ text: string, label: string, blocks: number } | { error: string }}
 */
export function copyChoice(messages, arg) {
  const answer = lastAnswer(messages);
  if (!answer) {
    return { error: 'nothing to copy yet: no answer in this conversation' };
  }
  const blocks = codeBlocks(answer);
  if (!arg) {
    return { text: answer, label: 'the last answer', blocks: blocks.length };
  }
  const n = Number(arg);
  if (!/^\d+$/.test(arg) || n < 1 || n > blocks.length) {
    return { error: `usage: /copy · /copy <n> (${blockCount(blocks.length)})` };
  }
  return { text: blocks[n - 1], label: `code block ${n}`, blocks: 0 };
}

/**
 * How many code blocks, as the usage and notice put it.
 * @param {number} count
 * @returns {string}
 */
export function blockCount(count) {
  if (count === 0) {
    return 'the last answer has no code blocks';
  }
  if (count === 1) {
    return 'the last answer has 1 code block';
  }
  return `the last answer has ${count} code blocks`;
}

/**
 * OSC 52: set the terminal's clipboard to the text.
 * @param {string} text
 * @returns {string}
 */
export function copySequence(text) {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}

/**
 * Pipe the text to a shell command. Resolves when the command exits, not
 * when its output closes: xclip and wl-copy leave a child serving the
 * selection, which holds inherited pipes open.
 * @param {string} command
 * @param {string} text
 * @param {{ cwd?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: true } | { error: string }>}
 */
export function pipeToCommand(command, text, options = {}) {
  const limit = options.timeoutMs || DEFAULT_CLIPBOARD_TIMEOUT_MS;
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: options.cwd,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ error: `timed out after ${limit}ms` });
    }, limit);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ error: err.message });
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      child.stdin.destroy();
      if (code === 0) {
        resolve({ ok: true });
      } else {
        resolve({ error: `exited ${code ?? signal}` });
      }
    });
    child.stdin.on('error', () => {}); // a command that exits early
    child.stdin.end(text);
  });
}
