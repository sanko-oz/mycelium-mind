import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { emitEvent, toVaultPath } from '../core/hooks.js';
import { openForgePullRequest, parseRemoteUrl, resolvePrProvider } from './forge.js';

let commitsEnabled = false;

/**
 * Executes a git command with parameterized arguments to avoid shell escaping issues.
 */
function runGit(args: string[], cwd: string, stdio: any = 'ignore'): string {
  if (typeof childProcess.execFileSync === 'function') {
    try {
      const res = childProcess.execFileSync('git', args, { cwd, stdio });
      return res ? res.toString() : '';
    } catch (err) {
      throw err;
    }
  }
  // Fallback for test runners where only execSync was mocked
  const quotedArgs = args.map(a => `"${a.replace(/"/g, '\\"')}"`).join(' ');
  const res = childProcess.execSync(`git ${quotedArgs}`, { cwd, stdio });
  return res ? res.toString() : '';
}

/**
 * Emits git.committed for the commit just created in `cwd`.
 */
function emitCommitted(cwd: string, message: string, files: string[]): void {
  try {
    const sha = runGit(['rev-parse', 'HEAD'], cwd, 'pipe').trim();
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 'pipe').trim();
    emitEvent('git.committed', { sha, message, files, branch });
  } catch {
    // Hook metadata is best-effort; the commit itself already succeeded
  }
}

/**
 * Lists staged files as vault-relative paths.
 */
function stagedFiles(cwd: string): string[] {
  const root = runGit(['rev-parse', '--show-toplevel'], cwd, 'pipe').trim();
  return runGit(['diff', '--cached', '--name-only', '-z'], cwd, 'pipe')
    .split('\0')
    .filter(Boolean)
    .map((f) => toVaultPath(path.join(root, f)));
}

/**
 * Enable or disable git commits and tags globally.
 */
export function enableGitCommits(enabled = true): void {
  commitsEnabled = enabled;
}

/**
 * Returns whether git commits and tags are currently enabled.
 */
export function isGitCommitsEnabled(): boolean {
  return commitsEnabled;
}

/**
 * Creates a git commit for the specified file with the given message.
 * Safe to call even if there are no changes, or if running in a test environment.
 */
export function gitCommit(filePath: string, message: string): void {
  if (!commitsEnabled) {
    return;
  }
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return;
  }
  try {
    const absolutePath = path.resolve(filePath);
    const fileDir = path.dirname(absolutePath);
    runGit(['add', absolutePath], fileDir, 'ignore');
    const status = runGit(['status', '--porcelain', absolutePath], fileDir, 'pipe').trim();
    if (status) {
      runGit(['commit', '-m', message], fileDir, 'ignore');
      console.log(`Git Commit: "${message}"`);
      emitCommitted(fileDir, message, [toVaultPath(absolutePath)]);
    }
  } catch (e: any) {
    console.error(`Failed to create git commit for ${filePath}:`, e.message);
  }
}

const engineWrites = new Set<string>();

/**
 * Records a file written (or deleted) by the engine, so gitCommitTracked can stage exactly
 * the engine's output and leave concurrent manual edits untouched.
 */
export function trackEngineWrite(filePath: string): void {
  engineWrites.add(path.resolve(filePath));
}

/**
 * Forgets previously tracked writes; call at the start of a run so a later
 * gitCommitTracked only covers that run's output.
 */
export function clearEngineWrites(): void {
  engineWrites.clear();
}

/**
 * Commits all tracked engine writes plus every change under `extraPathspecs`
 * (for directories only the engine writes to), then clears the tracked set.
 */
export function gitCommitTracked(wikiPath: string, extraPathspecs: string[], message: string): void {
  const tracked = [...engineWrites];
  engineWrites.clear();
  if (!commitsEnabled) {
    return;
  }
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return;
  }
  try {
    const absolutePath = path.resolve(wikiPath);
    for (const spec of extraPathspecs) {
      if (fs.existsSync(path.join(absolutePath, spec))) {
        runGit(['add', '-A', '--', spec], absolutePath, 'ignore');
      }
    }
    const existing = tracked.filter((f) => fs.existsSync(f));
    for (let i = 0; i < existing.length; i += 100) {
      runGit(['add', '--', ...existing.slice(i, i + 100)], absolutePath, 'ignore');
    }
    // Files the engine deleted: stage the removal (no-op if never committed)
    const removed = tracked.filter((f) => !fs.existsSync(f));
    for (let i = 0; i < removed.length; i += 100) {
      runGit(['rm', '--cached', '--ignore-unmatch', '-q', '--', ...removed.slice(i, i + 100)], absolutePath, 'ignore');
    }
    const staged = stagedFiles(absolutePath);
    if (staged.length > 0) {
      runGit(['commit', '-m', message], absolutePath, 'ignore');
      console.log(`Git Commit: "${message}"`);
      emitCommitted(absolutePath, message, staged);
    }
  } catch (e: any) {
    console.error(`Failed to create git commit for tracked engine writes:`, e.message);
  }
}

/**
 * Runs a read-only git command without a shell and returns its stdout.
 */
export function gitRead(repoPath: string, args: string[]): string {
  return runGit(args, repoPath, ['ignore', 'pipe', 'ignore']);
}

/**
 * Lists repo-relative paths of markdown files under `pathspec` that differ from HEAD.
 * Uses NUL-delimited output so non-ASCII names are never quoted or escaped.
 */
export function gitListModifiedMarkdown(repoPath: string, pathspec: string): string[] {
  return runGit(['diff', 'HEAD', '--name-only', '-z', '--', pathspec], repoPath, 'pipe')
    .split('\0')
    .filter((name) => name.endsWith('.md'));
}

/**
 * Stages every change (including deletions) under the given pathspec and commits it.
 * Catches files removed by folder wipes or written while per-file commits were disabled.
 */
export function gitCommitAll(wikiPath: string, pathspec: string, message: string): void {
  if (!commitsEnabled) {
    return;
  }
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return;
  }
  try {
    const absolutePath = path.resolve(wikiPath);
    runGit(['add', '-A', '--', pathspec], absolutePath, 'ignore');
    const staged = stagedFiles(absolutePath);
    if (staged.length > 0) {
      runGit(['commit', '-m', message], absolutePath, 'ignore');
      console.log(`Git Commit: "${message}"`);
      emitCommitted(absolutePath, message, staged);
    }
  } catch (e: any) {
    console.error(`Failed to create git commit for ${pathspec}:`, e.message);
  }
}

/**
 * Creates and checkouts a new git branch in the wiki repository.
 */
export function gitCreateBranch(wikiPath: string, branchName: string): void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return;
  }
  try {
    const absolutePath = path.resolve(wikiPath);
    const baseBranch = gitGetCurrentBranch(absolutePath);
    runGit(['checkout', '-b', branchName], absolutePath, 'ignore');
    console.log(`Git Branch Created and checked out: "${branchName}"`);
    emitEvent('git.branch.created', { branch: branchName, base_branch: baseBranch });
  } catch (e: any) {
    console.error(`Failed to create/checkout git branch ${branchName} in ${wikiPath}:`, e.message);
  }
}

/**
 * Pushes the branch and opens a pull request.
 *
 * The forge is resolved from the `origin` remote (see utils/forge.ts): GitHub remotes use the
 * GitHub CLI (`gh`) as before; Forgejo/Gitea remotes use their REST API with FORGEJO_TOKEN /
 * GITEA_TOKEN; `MM_PR_PROVIDER=none` pushes without opening a PR.
 */
export async function gitCreatePR(wikiPath: string, branchName: string): Promise<void> {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return;
  }
  try {
    const absolutePath = path.resolve(wikiPath);
    console.log(`Pushing branch ${branchName} to origin...`);
    try {
      runGit(['push', '-u', 'origin', branchName], absolutePath, 'inherit');
    } catch (e: any) {
      console.warn(`Failed to push branch to origin (is a remote configured?):`, e.message);
      emitEvent('git.pr.failed', { branch: branchName, stage: 'push', error: e.message });
      return;
    }

    const title = `Ingestion: ${branchName}`;
    const body = 'Automated compilation of summaries and collections.';
    let remoteUrl = '';
    try {
      remoteUrl = runGit(['remote', 'get-url', 'origin'], absolutePath, 'pipe').trim();
    } catch {
      // No resolvable origin URL: fall through to provider resolution with remote = null.
    }
    const provider = resolvePrProvider(parseRemoteUrl(remoteUrl));

    if (provider === 'none') {
      console.log(`Pull request creation disabled (MM_PR_PROVIDER=none); branch ${branchName} was pushed.`);
      return;
    }

    if (provider === 'forgejo') {
      console.log(`Creating pull request via Forgejo/Gitea API...`);
      try {
        const result = await openForgePullRequest({ remoteUrl, branchName, title, body });
        if (result.url) console.log(result.url);
        console.log(
          result.existing
            ? `Pull Request for branch ${branchName} already exists; reusing it`
            : `Successfully created Pull Request for branch ${branchName}`
        );
        emitEvent('git.pr.created', { branch: branchName, url: result.url, title });
      } catch (e: any) {
        console.error(`Failed to automatically create Pull Request:`, e.message);
        emitEvent('git.pr.failed', { branch: branchName, stage: 'forgejo', error: e.message });
      }
      return;
    }

    console.log(`Creating pull request via GitHub CLI...`);
    // stdout is captured (not inherited) so the PR URL gh prints can be reported to hooks
    const stdio: childProcess.StdioOptions = ['ignore', 'pipe', 'inherit'];
    let output: Buffer | string;
    if (typeof childProcess.execFileSync === 'function') {
      output = childProcess.execFileSync(
        'gh',
        ['pr', 'create', '--title', title, '--body', 'Automated compilation of summaries and collections.'],
        { stdio, cwd: absolutePath }
      );
    } else {
      output = childProcess.execSync(
        `gh pr create --title "${title}" --body "Automated compilation of summaries and collections."`,
        { stdio, cwd: absolutePath }
      );
    }
    const text = output ? output.toString().trim() : '';
    if (text) console.log(text);
    const url = text.match(/https?:\/\/\S+/g)?.pop() ?? null;
    console.log(`Successfully created Pull Request for branch ${branchName}`);
    emitEvent('git.pr.created', { branch: branchName, url, title });
  } catch (e: any) {
    console.error(`Failed to automatically create Pull Request:`, e.message);
    emitEvent('git.pr.failed', { branch: branchName, stage: 'gh', error: e.message });
  }
}

export interface GitCommitQueue {
  queuedGitCommit: (filePath: string, message: string) => Promise<void>;
  awaitGitCommits: () => Promise<void>;
}

/**
 * Creates a sequential FIFO promise queue for git commits.
 */
export function createGitCommitQueue(): GitCommitQueue {
  let gitCommitQueue = Promise.resolve();
  const queuedGitCommit = (filePath: string, message: string) => {
    gitCommitQueue = gitCommitQueue.then(() => {
      gitCommit(filePath, message);
    });
    return gitCommitQueue;
  };

  const awaitGitCommits = () => gitCommitQueue;

  return { queuedGitCommit, awaitGitCommits };
}

/**
 * Returns the current checked out git branch in the wiki repository.
 */
export function gitGetCurrentBranch(wikiPath: string): string {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return 'main';
  }
  try {
    const absolutePath = path.resolve(wikiPath);
    return runGit(['rev-parse', '--abbrev-ref', 'HEAD'], absolutePath, 'pipe').trim() || 'main';
  } catch {
    return 'main';
  }
}

/** Directory (relative to the vault) the engine generates; rollback never touches anything outside it. */
const ENGINE_DIR = 'wiki';

function gitSkippedInTests(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
}

/**
 * Lists every modified, deleted or untracked file under the vault's `wiki/` folder
 * as absolute paths (untracked directories expanded to their files).
 */
function listDirtyEngineFiles(absolutePath: string): string[] {
  const root = runGit(['rev-parse', '--show-toplevel'], absolutePath, 'pipe').trim();
  const out = runGit(['status', '--porcelain=v1', '-z', '-uall', '--', ENGINE_DIR], absolutePath, 'pipe');
  const fields = out.split('\0');
  const files: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    files.push(path.join(root, entry.slice(3)));
    // Renames/copies carry the original path as an extra NUL-separated field.
    if (code[0] === 'R' || code[0] === 'C') i++;
  }
  return files;
}

/**
 * Snapshot of what is already uncommitted under `wiki/` before a run starts.
 * Pass it to gitRollbackBranch so a failed run never discards changes it did not make.
 */
export function gitSnapshotDirtyFiles(wikiPath: string): Set<string> {
  if (gitSkippedInTests()) {
    return new Set();
  }
  try {
    return new Set(listDirtyEngineFiles(path.resolve(wikiPath)));
  } catch {
    return new Set();
  }
}

export interface RollbackOptions {
  /** Files that were already uncommitted before the run (from gitSnapshotDirtyFiles); always kept. */
  preRunDirty?: Set<string>;
  /**
   * Vault-relative path prefixes (under `wiki/`) that only the engine writes, so any change there
   * belongs to the failed run. Outside these, only files recorded via trackEngineWrite are discarded.
   */
  ownedPrefixes?: string[];
}

/**
 * Undoes a failed run and returns to targetBranch, deleting the aborted branch if specified.
 *
 * Only discards what the run itself produced: files under `wiki/` that the engine wrote
 * (trackEngineWrite or an owned prefix) and that were not already uncommitted before the run.
 * Everything else stays: inbox notes, files outside `wiki/`, and edits made while the run was going.
 * If those block the branch switch, the aborted branch is kept instead of forcing anything.
 */
export function gitRollbackBranch(wikiPath: string, targetBranch?: string, branchToDelete?: string, options: RollbackOptions = {}): void {
  const recorded = [...engineWrites];
  engineWrites.clear();
  if (gitSkippedInTests()) {
    return;
  }
  const absolutePath = realPath(path.resolve(wikiPath));
  const tracked = new Set(recorded.map(realPath));
  const preRunDirty = new Set([...(options.preRunDirty ?? [])].map(realPath));
  const ownedAbs = (options.ownedPrefixes ?? []).map((p) => path.join(absolutePath, p));
  const isOwned = (f: string) => ownedAbs.some((p) => f === p || f.startsWith(p.endsWith(path.sep) ? p : p + path.sep));
  const discarded: string[] = [];
  const kept: string[] = [];
  try {
    const root = runGit(['rev-parse', '--show-toplevel'], absolutePath, 'pipe').trim();
    const inHead = new Set(
      runGit(['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ENGINE_DIR], absolutePath, 'pipe')
        .split('\0').filter(Boolean).map((f) => path.join(root, f))
    );
    const restore: string[] = [];
    for (const file of listDirtyEngineFiles(absolutePath)) {
      if (preRunDirty.has(file) || !(tracked.has(file) || isOwned(file))) {
        kept.push(file);
        continue;
      }
      if (inHead.has(file)) {
        restore.push(path.relative(root, file));
      } else {
        runGit(['rm', '-q', '--cached', '--ignore-unmatch', '--', path.relative(root, file)], absolutePath, 'ignore');
        fs.rmSync(file, { force: true });
        removeEmptyParents(path.dirname(file), path.join(absolutePath, ENGINE_DIR));
      }
      discarded.push(file);
    }
    for (let i = 0; i < restore.length; i += 100) {
      runGit(['checkout', 'HEAD', '--', ...restore.slice(i, i + 100)], root, 'ignore');
    }
    if (targetBranch) {
      try {
        runGit(['checkout', targetBranch], absolutePath, 'pipe');
      } catch (e: any) {
        console.error(`Rollback could not switch back to '${targetBranch}' without overwriting uncommitted changes; ` +
          `kept branch '${branchToDelete ?? '(current)'}' and left all files as they are. Resolve manually.`);
        emitEvent('git.rollback_incomplete', { branch: branchToDelete ?? null, target_branch: targetBranch, error: String(e?.message ?? e) });
        return;
      }
    }
    const deleteBranch = !!branchToDelete && branchToDelete !== targetBranch;
    if (deleteBranch) {
      runGit(['branch', '-D', branchToDelete!], absolutePath, 'ignore');
      console.log(`Rolled back to branch '${targetBranch}' and deleted aborted branch '${branchToDelete}'.`);
    }
    if (kept.length > 0) {
      console.log(`Rollback kept ${kept.length} uncommitted file(s) it did not create (e.g. manual edits).`);
    }
    emitEvent('git.rolled_back', {
      restored_branch: targetBranch ?? null,
      branch_deleted: deleteBranch ? branchToDelete : null,
      discarded: discarded.map((f) => toVaultPath(f)),
      kept: kept.map((f) => toVaultPath(f)),
    });
  } catch (e: any) {
    console.error(`Failed during git rollback:`, e.message);
  }
}

/**
 * Resolves symlinks so paths from git (always real) and from the engine compare equal.
 * Works for files that no longer exist by resolving the nearest existing parent.
 */
function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realPath(parent), path.basename(p));
  }
}

function removeEmptyParents(dir: string, stopAt: string): void {
  let current = dir;
  while (current.startsWith(stopAt + path.sep)) {
    try {
      if (fs.readdirSync(current).length > 0) return;
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}


