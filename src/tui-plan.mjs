/**
 * The notes a TUI prompt carries in and out of plan mode
 * (specs/tui-plan-mode.yaml) -- pure.
 */

/** Where the plan-mode note begins, for typedPrompt (src/tui-resume.mjs). */
export const PLAN_NOTE_START = '\n\nPlan mode is on for this message:';

/** Where the note after leaving plan mode begins. */
export const PLAN_OFF_NOTE_START = '\n\nPlan mode is off:';

/**
 * The note on a prompt sent in plan mode.
 * @returns {string}
 */
export function planNote() {
  return `${PLAN_NOTE_START} investigate with the read tools, but do not change any files -- write_file and edit_file are refused, and every command needs the user's approval. Reply with a plan: a short numbered list of the changes, each naming the files and what changes in them, then how to check the result. Use the fewest steps that do the job; a small change is one step. The user will review the plan and switch plan mode off before asking you to carry it out.`;
}

/**
 * The note on the first prompt after leaving plan mode.
 * @returns {string}
 */
export function planOffNote() {
  return `${PLAN_OFF_NOTE_START} you can change files again.`;
}
