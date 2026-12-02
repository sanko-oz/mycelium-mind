import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { gitRollbackBranch, gitSnapshotDirtyFiles, trackEngineWrite, clearEngineWrites } from '../utils/git.js';
import { createInboxConsumer } from '../core/inbox-consumer.js';
import { setHookSink, HookEvent } from '../core/hooks.js';

// Regression tests for a failed sync/resync rollback: it used to run `git checkout -- .` and
// `git clean -fd` on the whole vault, which deleted every not-yet-committed file, including new inbox
// notes, and undid manual edits.

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const write = (root: string, rel: string, content: string) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  return f;
};
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (root: string, rel: string) => fs.existsSync(path.join(root, rel));

describe('gitRollbackBranch only undoes what the failed run produced', () => {
  let vault: string;
  let savedEnv: { NODE_ENV?: string; VITEST?: string };
  let events: HookEvent[];

  beforeEach(() => {
    // The git helpers are no-ops under vitest; these tests need the real thing on a scratch repo.
    savedEnv = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };
    delete process.env.NODE_ENV;
    delete process.env.VITEST;
    events = [];
    setHookSink((e) => { events.push(e); });
    clearEngineWrites();

    vault = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-rollback-'));
    git(vault, 'init', '-q', '-b', 'main');
    git(vault, 'config', 'user.email', 'test@example.invalid');
    git(vault, 'config', 'user.name', 'test');
    write(vault, 'wiki/index.md', 'index v1\n');
    write(vault, 'wiki/collections/people/anna.md', 'anna v1\n');
    write(vault, 'wiki/summaries/old.md', 'old summary\n');
    write(vault, 'wiki/notes-by-hand.md', 'hand v1\n');
    write(vault, 'config/config.yml', 'x: 1\n');
    git(vault, 'add', '-A');
    git(vault, 'commit', '-q', '-m', 'init');
  });

  afterEach(() => {
    setHookSink(null);
    clearEngineWrites();
    if (savedEnv.NODE_ENV !== undefined) process.env.NODE_ENV = savedEnv.NODE_ENV;
    if (savedEnv.VITEST !== undefined) process.env.VITEST = savedEnv.VITEST;
    fs.rmSync(vault, { recursive: true, force: true });
  });

  it('sync on a branch: keeps inbox notes, user files and edits; drops the run\'s output and branch', () => {
    // State before the run (never committed, must all survive)
    write(vault, 'inbox/new-note.md', 'brand new note\n');
    write(vault, 'private/diary.md', 'outside wiki\n');
    write(vault, 'wiki/draft-by-hand.md', 'untracked draft\n');
    write(vault, 'wiki/notes-by-hand.md', 'hand v2 (uncommitted edit)\n');
    const preRunDirty = gitSnapshotDirtyFiles(vault);

    // The run: own branch, one committed summary, then uncommitted output, then it fails
    git(vault, 'checkout', '-q', '-b', 'sync-test');
    trackEngineWrite(write(vault, 'wiki/summaries/new.md', 'new summary\n'));
    git(vault, 'add', 'wiki/summaries/new.md');
    git(vault, 'commit', '-q', '-m', 'Added summary');
    trackEngineWrite(write(vault, 'wiki/collections/people/anna.md', 'anna v2 by engine\n'));
    trackEngineWrite(write(vault, 'wiki/collections/people/bert.md', 'bert by engine\n'));
    write(vault, 'wiki/assets/2026-12-02/sources/new-note.md', 'copy\n');
    write(vault, 'wiki/index.md', 'index edited by the user while the run was going\n');

    gitRollbackBranch(vault, 'main', 'sync-test', { preRunDirty, ownedPrefixes: ['wiki/assets'] });

    expect(git(vault, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(vault, 'branch', '--list', 'sync-test')).toBe('');
    // kept
    expect(read(vault, 'inbox/new-note.md')).toBe('brand new note\n');
    expect(read(vault, 'private/diary.md')).toBe('outside wiki\n');
    expect(read(vault, 'wiki/draft-by-hand.md')).toBe('untracked draft\n');
    expect(read(vault, 'wiki/notes-by-hand.md')).toBe('hand v2 (uncommitted edit)\n');
    expect(read(vault, 'wiki/index.md')).toBe('index edited by the user while the run was going\n');
    // undone
    expect(read(vault, 'wiki/collections/people/anna.md')).toBe('anna v1\n');
    expect(exists(vault, 'wiki/collections/people/bert.md')).toBe(false);
    expect(exists(vault, 'wiki/summaries/new.md')).toBe(false);
    expect(exists(vault, 'wiki/assets')).toBe(false);

    const ev = events.find((e) => e.type === 'git.rolled_back');
    expect(ev?.data.branch_deleted).toBe('sync-test');
    const kept: string[] = ev?.data.kept ?? [];
    for (const f of ['wiki/index.md', 'wiki/draft-by-hand.md', 'wiki/notes-by-hand.md']) {
      expect(kept.some((k) => k.endsWith(f))).toBe(true);
    }
  });

  it('resync without a branch: restores the wiped wiki but keeps everything outside it', () => {
    write(vault, 'inbox/waiting.md', 'not yet synced\n');
    write(vault, 'wiki/notes-by-hand.md', 'hand v2 (uncommitted edit)\n');
    const preRunDirty = gitSnapshotDirtyFiles(vault);

    fs.rmSync(path.join(vault, 'wiki/summaries'), { recursive: true });
    fs.rmSync(path.join(vault, 'wiki/collections'), { recursive: true });
    write(vault, 'wiki/summaries/half-done.md', 'partial\n');

    gitRollbackBranch(vault, 'main', undefined, {
      preRunDirty,
      ownedPrefixes: ['wiki/summaries', 'wiki/collections', 'wiki/overviews', 'wiki/assets'],
    });

    expect(read(vault, 'wiki/summaries/old.md')).toBe('old summary\n');
    expect(read(vault, 'wiki/collections/people/anna.md')).toBe('anna v1\n');
    expect(exists(vault, 'wiki/summaries/half-done.md')).toBe(false);
    expect(read(vault, 'inbox/waiting.md')).toBe('not yet synced\n');
    expect(read(vault, 'wiki/notes-by-hand.md')).toBe('hand v2 (uncommitted edit)\n');
  });

  it('keeps the aborted branch instead of forcing the switch when user edits would be overwritten', () => {
    const preRunDirty = gitSnapshotDirtyFiles(vault);
    git(vault, 'checkout', '-q', '-b', 'sync-conflict');
    trackEngineWrite(write(vault, 'wiki/index.md', 'index by engine\n'));
    git(vault, 'commit', '-q', '-am', 'engine index');
    // The user edits the very file the run committed on its branch
    write(vault, 'wiki/index.md', 'user edit on top\n');
    clearEngineWrites();

    gitRollbackBranch(vault, 'main', 'sync-conflict', { preRunDirty, ownedPrefixes: ['wiki/assets'] });

    expect(git(vault, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('sync-conflict');
    expect(read(vault, 'wiki/index.md')).toBe('user edit on top\n');
    expect(events.some((e) => e.type === 'git.rollback_incomplete')).toBe(true);
  });
});

describe('createInboxConsumer', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-inbox-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('deletes immediately when the run cannot be rolled back', () => {
    const a = write(dir, 'a.md', 'a');
    const inbox = createInboxConsumer({ deferUntilCommit: false });
    inbox.consume([a]);
    expect(fs.existsSync(a)).toBe(false);
  });

  it('defers deletion until commit, and keeps files when the run fails', () => {
    const a = write(dir, 'a.md', 'a');
    const b = write(dir, 'b.pdf', 'b');
    const inbox = createInboxConsumer({ deferUntilCommit: true });
    inbox.consume([a]);
    inbox.consume([b]);
    expect(fs.existsSync(a) && fs.existsSync(b)).toBe(true);
    expect(inbox.pending()).toEqual([a, b]);
    // failure path: commit() is never called -> both stay for the next run
    const failed = createInboxConsumer({ deferUntilCommit: true });
    failed.consume([a]);
    expect(fs.existsSync(a)).toBe(true);
    // success path
    inbox.commit();
    expect(fs.existsSync(a) || fs.existsSync(b)).toBe(false);
    expect(inbox.pending()).toEqual([]);
  });
});
