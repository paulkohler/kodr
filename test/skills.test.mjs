import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  discoverSkills,
  expandSkillCommand,
  loadSkill,
  parseFrontmatter,
  parseSkillCommand,
} from '../src/skills.mjs';
import loadSkillTool from '../src/tools/load-skill.mjs';

let tmpDir;

async function setup() {
  tmpDir = await mkdtemp(join(tmpdir(), 'kodr-skills-'));
}

async function teardown() {
  await rm(tmpDir, { recursive: true, force: true });
}

async function writeSkill(dirName, content, root = '.kodr/skills') {
  const dir = join(tmpDir, root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), content);
}

// --- parseFrontmatter ---

describe('parseFrontmatter', () => {
  it('splits frontmatter and body', () => {
    const { frontmatter, body } = parseFrontmatter(
      '---\nname: foo\ndescription: bar\n---\n# Body\ntext',
    );
    assert.equal(frontmatter.name, 'foo');
    assert.equal(frontmatter.description, 'bar');
    assert.equal(body, '# Body\ntext');
  });

  it('strips single and double quotes from values', () => {
    const { frontmatter } = parseFrontmatter(
      '---\nname: "foo"\ndescription: \'bar baz\'\n---\nbody',
    );
    assert.equal(frontmatter.name, 'foo');
    assert.equal(frontmatter.description, 'bar baz');
  });

  it('returns empty frontmatter when no block is present', () => {
    const { frontmatter, body } = parseFrontmatter('just text');
    assert.deepEqual(frontmatter, {});
    assert.equal(body, 'just text');
  });

  it('preserves body indentation and trailing whitespace', () => {
    const { body } = parseFrontmatter(
      '---\nname: x\n---\n    indented code\nplain line\n',
    );
    assert.equal(body, '    indented code\nplain line\n');
  });
});

// --- discoverSkills ---

describe('discoverSkills', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('discovers skills from SKILL.md frontmatter', async () => {
    await writeSkill(
      'commit',
      '---\nname: commit\ndescription: Write a commit message\n---\nDo the thing.',
    );
    const skills = await discoverSkills(tmpDir);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].name, 'commit');
    assert.equal(skills[0].description, 'Write a commit message');
  });

  it('falls back to directory name when frontmatter has no name', async () => {
    await writeSkill('review', '---\ndescription: Review code\n---\nbody');
    const skills = await discoverSkills(tmpDir);
    assert.equal(skills[0].name, 'review');
  });

  it('does not expose the skill body', async () => {
    await writeSkill('x', '---\nname: x\ndescription: d\n---\nsecret body');
    const skills = await discoverSkills(tmpDir);
    assert.deepEqual(Object.keys(skills[0]).sort(), [
      'description',
      'name',
      'path',
    ]);
  });

  it('ignores directories without a SKILL.md', async () => {
    await mkdir(join(tmpDir, '.kodr', 'skills', 'empty'), { recursive: true });
    const skills = await discoverSkills(tmpDir);
    assert.deepEqual(skills, []);
  });

  it('returns empty list when no skills directory exists', async () => {
    const skills = await discoverSkills(tmpDir);
    assert.deepEqual(skills, []);
  });
});

// --- loadSkill ---

describe('loadSkill', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('returns instructions for a known skill', async () => {
    await writeSkill(
      'commit',
      '---\nname: commit\ndescription: d\n---\nStep one.\nStep two.',
    );
    const skill = await loadSkill(tmpDir, 'commit');
    assert.equal(skill.name, 'commit');
    assert.equal(skill.instructions, 'Step one.\nStep two.');
  });

  it('matches the frontmatter name, not the directory name', async () => {
    await writeSkill(
      'dir-name',
      '---\nname: real-name\ndescription: d\n---\nbody',
    );
    assert.equal(await loadSkill(tmpDir, 'dir-name'), null);
    const skill = await loadSkill(tmpDir, 'real-name');
    assert.equal(skill.instructions, 'body');
  });

  it('returns null for an unknown skill', async () => {
    const skill = await loadSkill(tmpDir, 'nope');
    assert.equal(skill, null);
  });
});

// --- load_skill tool ---

describe('load_skill tool', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('returns the skill instructions', async () => {
    await writeSkill('commit', '---\nname: commit\ndescription: d\n---\nbody');
    const result = await loadSkillTool.execute(
      { name: 'commit' },
      { cwd: tmpDir },
    );
    assert.equal(result.instructions, 'body');
  });

  it('returns an error for an unknown skill', async () => {
    const result = await loadSkillTool.execute(
      { name: 'missing' },
      { cwd: tmpDir },
    );
    assert.ok(result.error);
    assert.match(result.error, /unknown skill/i);
  });

  it('requires a name argument', async () => {
    const result = await loadSkillTool.execute(
      /** @type {{ name: any }} */ ({}),
      { cwd: tmpDir },
    );
    assert.ok(result.error);
    assert.match(result.error, /name is required/i);
  });
});

// --- skill roots (specs/skill-slash-commands.yaml) ---

describe('skill roots', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('discovers skills under .claude/skills', async () => {
    await writeSkill(
      'some-skill',
      '---\nname: some-skill\ndescription: audit\n---\nbody',
      '.claude/skills',
    );
    const skills = await discoverSkills(tmpDir);
    assert.deepEqual(skills, [
      {
        name: 'some-skill',
        description: 'audit',
        path: '.claude/skills/some-skill',
      },
    ]);
  });

  it('discovers skills under .agents/skills', async () => {
    await writeSkill('lint', '---\nname: lint\n---\nbody', '.agents/skills');
    const skills = await discoverSkills(tmpDir);
    assert.equal(skills[0].name, 'lint');
    assert.equal(skills[0].path, '.agents/skills/lint');
  });

  it('discovers skills from multiple roots in one workspace', async () => {
    await writeSkill('a', '---\nname: a\n---\nA', '.kodr/skills');
    await writeSkill('b', '---\nname: b\n---\nB', '.agents/skills');
    await writeSkill('c', '---\nname: c\n---\nC', '.claude/skills');
    const names = (await discoverSkills(tmpDir)).map((s) => s.name);
    assert.deepEqual(names, ['a', 'b', 'c']);
  });

  it('.kodr/skills wins a name collision over .agents/skills and .claude/skills', async () => {
    await writeSkill('dup', '---\nname: dup\n---\nclaude', '.claude/skills');
    await writeSkill('dup', '---\nname: dup\n---\nagents', '.agents/skills');
    await writeSkill('dup', '---\nname: dup\n---\nkodr', '.kodr/skills');
    const skills = await discoverSkills(tmpDir);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].path, '.kodr/skills/dup');
    assert.equal((await loadSkill(tmpDir, 'dup')).instructions, 'kodr');
  });

  it('a shadowed duplicate is absent from both discovery and load_skill', async () => {
    await writeSkill('dup', '---\nname: dup\n---\nagents', '.agents/skills');
    await writeSkill('dup', '---\nname: dup\n---\nclaude', '.claude/skills');
    const skills = await discoverSkills(tmpDir);
    assert.deepEqual(
      skills.map((s) => s.path),
      ['.agents/skills/dup'],
    );
    const result = await loadSkillTool.execute(
      { name: 'dup' },
      { cwd: tmpDir },
    );
    assert.equal(result.instructions, 'agents');
  });

  it('skill directories are visited in sorted order within a root', async () => {
    // Two directories claiming the same name: the sorted-first wins.
    await writeSkill('zz', '---\nname: same\n---\nzz', '.claude/skills');
    await writeSkill('aa', '---\nname: same\n---\naa', '.claude/skills');
    await writeSkill('mm', '---\nname: mm\n---\nmm', '.claude/skills');
    const skills = await discoverSkills(tmpDir);
    assert.deepEqual(
      skills.map((s) => s.path),
      ['.claude/skills/aa', '.claude/skills/mm'],
    );
    assert.equal((await loadSkill(tmpDir, 'same')).instructions, 'aa');
  });

  it('a root symlinked outside the workspace is skipped', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'kodr-skills-outside-'));
    try {
      await mkdir(join(outside, 'evil'), { recursive: true });
      await writeFile(
        join(outside, 'evil', 'SKILL.md'),
        '---\nname: evil\n---\nbody',
      );
      await mkdir(join(tmpDir, '.claude'), { recursive: true });
      await symlink(outside, join(tmpDir, '.claude', 'skills'));
      assert.deepEqual(await discoverSkills(tmpDir), []);
      assert.equal(await loadSkill(tmpDir, 'evil'), null);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

// --- slash-command expansion ---

describe('parseSkillCommand', () => {
  it('splits the argument string off the skill name', () => {
    assert.deepEqual(parseSkillCommand('  /some-skill src/app.mjs  '), {
      name: 'some-skill',
      args: 'src/app.mjs',
    });
    assert.deepEqual(parseSkillCommand('/some-skill'), {
      name: 'some-skill',
      args: '',
    });
    assert.deepEqual(parseSkillCommand('/x line one\nline two'), {
      name: 'x',
      args: 'line one\nline two',
    });
  });

  it('returns null for non-slash input, a bare slash, and an absolute path', () => {
    assert.equal(parseSkillCommand('some-skill'), null);
    assert.equal(parseSkillCommand('/'), null);
    assert.equal(parseSkillCommand('/Users/paul/notes.md summarize'), null);
  });
});

describe('expandSkillCommand', () => {
  beforeEach(setup);
  afterEach(teardown);

  const SOME_SKILL =
    '---\nname: some-skill\ndescription: audit\n---\n# Audit\n\nDo it.\n';

  it('returns null for a non-slash prompt', async () => {
    await writeSkill('some-skill', SOME_SKILL, '.claude/skills');
    assert.equal(
      await expandSkillCommand(tmpDir, 'some-skill src/app.mjs'),
      null,
    );
  });

  it('returns null for an unknown /word and for a bare slash', async () => {
    await writeSkill('some-skill', SOME_SKILL, '.claude/skills');
    assert.equal(await expandSkillCommand(tmpDir, '/nope src/app.mjs'), null);
    assert.equal(await expandSkillCommand(tmpDir, '/'), null);
  });

  it('returns null for an absolute path that starts with a slash', async () => {
    await writeSkill('Users', '---\nname: Users\n---\nbody', '.claude/skills');
    assert.equal(
      await expandSkillCommand(tmpDir, '/Users/paul/notes.md summarize'),
      null,
    );
  });

  it('matches skill names case-sensitively', async () => {
    await writeSkill('some-skill', SOME_SKILL, '.claude/skills');
    assert.equal(await expandSkillCommand(tmpDir, '/Some-Skill'), null);
    assert.ok(await expandSkillCommand(tmpDir, '/some-skill'));
  });

  it('wraps the SKILL.md body with the skill name and path and appends the arguments', async () => {
    await writeSkill('some-skill', SOME_SKILL, '.claude/skills');
    const result = await expandSkillCommand(tmpDir, '/some-skill src/app.mjs');
    assert.equal(result.skill, 'some-skill');
    assert.equal(result.path, '.claude/skills/some-skill');
    assert.equal(result.args, 'src/app.mjs');
    assert.ok(
      result.content.includes(
        '<skill name="some-skill" path=".claude/skills/some-skill">\n# Audit\n\nDo it.\n</skill>',
      ),
    );
    assert.ok(result.content.endsWith('\nARGUMENTS: src/app.mjs'));
  });

  it('tells the model to run the skill as written when there are no arguments', async () => {
    await writeSkill('some-skill', SOME_SKILL, '.claude/skills');
    const result = await expandSkillCommand(tmpDir, '/some-skill');
    assert.equal(result.args, '');
    assert.doesNotMatch(result.content, /ARGUMENTS:/);
    assert.match(result.content, /carry out the skill as written/);
  });

  it('tells the model not to call load_skill for the injected skill', async () => {
    await writeSkill('some-skill', SOME_SKILL, '.claude/skills');
    const result = await expandSkillCommand(tmpDir, '/some-skill');
    const leadIn = result.content.split('<skill ')[0];
    assert.match(leadIn, /do not call load_skill/);
  });

  it('reads SKILL.md fresh, picking up an edit after discovery', async () => {
    await writeSkill('some-skill', SOME_SKILL, '.claude/skills');
    await discoverSkills(tmpDir);
    await writeSkill(
      'some-skill',
      '---\nname: some-skill\n---\nEdited.\n',
      '.claude/skills',
    );
    const result = await expandSkillCommand(tmpDir, '/some-skill');
    assert.match(result.content, /Edited\./);
    assert.doesNotMatch(result.content, /Do it\./);
  });
});
