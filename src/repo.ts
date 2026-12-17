import * as fs from "fs";
import * as path from "path";
import { BRANCH_FORMAT, BranchRef, MergeStatus, isContentMerged, mergeStatus, parseBranches, unmovedSince, upstreamToCheck } from "./branches";
import { Git } from "./git";
import { nativePath, pathKey } from "./paths";
import { Worktree, parseWorktreeList } from "./porcelain";
import { protectedBy } from "./protect";

export interface RepoInfo {
  /** Normalized `--git-common-dir`; identifies the repository across its worktrees. */
  key: string;
  commonDir: string;
  /** Main worktree, or the repository directory if it is bare. */
  mainPath: string;
  bare: boolean;
  name: string;
}

export interface BaseBranch {
  /** Ref to compare against, for example `refs/remotes/origin/main`. */
  ref: string;
  /** Short name, for example `main`. */
  name: string;
  remote?: string;
}

export interface RepoSnapshot {
  repo: RepoInfo;
  worktrees: Worktree[];
  branches: BranchRef[];
  statuses: Map<string, MergeStatus>;
  /** Target branch other than the default branch that a merged branch was merged into. */
  mergedInto: Map<string, string>;
  base?: BaseBranch;
  remotes: string[];
  defaultRemote?: string;
  /** Remote-tracking branches, for example `origin/feature/x`. */
  remoteBranches: Set<string>;
}

/** Resolves the repository containing `dir`, also when `dir` is inside a linked worktree. */
export async function resolveRepo(git: Git, dir: string): Promise<RepoInfo | undefined> {
  const result = await git.run(dir, ["rev-parse", "--git-common-dir"], { quiet: true });
  if (result.code !== 0) {
    return undefined;
  }
  const commonDir = path.resolve(dir, result.stdout.trim());
  const worktrees = await listWorktrees(git, dir);
  const main = worktrees[0];
  const bare = !main || main.bare;
  const mainPath = main && !main.bare && fs.existsSync(nativePath(main.path)) ? nativePath(main.path) : commonDir;
  const name = path.basename(bare ? commonDir.replace(/[\\/]\.git$/i, "") : mainPath).replace(/\.git$/i, "");
  return { key: pathKey(commonDir), commonDir, mainPath, bare, name };
}

let zSupported: boolean | undefined;

export async function listWorktrees(git: Git, cwd: string): Promise<Worktree[]> {
  if (zSupported !== false) {
    const result = await git.run(cwd, ["worktree", "list", "--porcelain", "-z"], { quiet: true });
    if (result.code === 0) {
      zSupported = true;
      return parseWorktreeList(result.stdout, true);
    }
    if (zSupported === undefined && /usage|unknown switch/i.test(result.stderr)) {
      zSupported = false;
    } else {
      throw new Error(`git worktree list failed: ${result.stderr.trim()}`);
    }
  }
  // Git before 2.36 has no -z.
  return parseWorktreeList(await git.exec(cwd, ["worktree", "list", "--porcelain"], { quiet: true }), false);
}

export async function findBase(git: Git, cwd: string, remotes: readonly string[]): Promise<{ base?: BaseBranch; defaultRemote?: string }> {
  const defaultRemote = remotes.includes("origin") ? "origin" : remotes[0];
  if (defaultRemote) {
    const head = await git.run(cwd, ["symbolic-ref", "--quiet", `refs/remotes/${defaultRemote}/HEAD`], { quiet: true });
    const ref = head.stdout.trim();
    const prefix = `refs/remotes/${defaultRemote}/`;
    if (head.code === 0 && ref.startsWith(prefix)) {
      return { base: { ref, name: ref.slice(prefix.length), remote: defaultRemote }, defaultRemote };
    }
    for (const name of ["main", "master"]) {
      if (await refExists(git, cwd, `${prefix}${name}`)) {
        return { base: { ref: `${prefix}${name}`, name, remote: defaultRemote }, defaultRemote };
      }
    }
  }
  for (const name of ["main", "master"]) {
    if (await refExists(git, cwd, `refs/heads/${name}`)) {
      return { base: { ref: `refs/heads/${name}`, name }, defaultRemote };
    }
  }
  return { defaultRemote };
}

async function refExists(git: Git, cwd: string, ref: string): Promise<boolean> {
  return (await git.run(cwd, ["show-ref", "--verify", "--quiet", ref], { quiet: true })).code === 0;
}

/** Cache of squash-merge checks, keyed by target and branch commit. */
const contentMergedCache = new Map<string, boolean>();
let mergeTreeSupported = true;

/** Whether the branch's changes are already in the target (squash or cherry-pick merges). */
async function isContentMergedInto(git: Git, cwd: string, target: TargetBranch, sha: string): Promise<boolean> {
  const key = `${target.sha}:${sha}`;
  const cached = contentMergedCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  let merged = false;
  if (mergeTreeSupported) {
    merged = (await mergesInto(git, cwd, target.sha, target.tree, sha)) ?? false;
    if (!merged && mergeTreeSupported) {
      merged = await isSquashedInto(git, cwd, target, sha);
    }
  }
  if (!mergeTreeSupported) {
    merged = (await git.run(cwd, ["diff", "--quiet", target.sha, sha], { quiet: true })).code === 0;
  }
  contentMergedCache.set(key, merged);
  return merged;
}

/** Whether merging `sha` into `commit` leaves its tree unchanged; `undefined` before Git 2.38. */
async function mergesInto(git: Git, cwd: string, commit: string, tree: string, sha: string): Promise<boolean | undefined> {
  const r = await git.run(cwd, ["merge-tree", "--write-tree", "--no-messages", commit, sha], { quiet: true });
  if (r.code !== 0 && r.code !== 1) {
    // Git before 2.38: fall back to an empty tree diff.
    mergeTreeSupported = false;
    return undefined;
  }
  return isContentMerged(r.code, r.stdout, tree);
}

const MAX_SQUASH_CANDIDATES = 10;

/**
 * Whether one of the target's commits since the branch's last commit contains the branch: its
 * squash merge, when later commits changed the same lines and merging into the target's tip
 * would conflict. Candidates change every file the branch changes.
 */
async function isSquashedInto(git: Git, cwd: string, target: TargetBranch, sha: string): Promise<boolean> {
  const base = (await git.run(cwd, ["merge-base", target.sha, sha], { quiet: true })).stdout.trim();
  if (!base) {
    return false;
  }
  const files = (await git.run(cwd, ["diff", "-z", "--name-only", "--no-renames", base, sha], { quiet: true })).stdout.split("\0").filter(Boolean);
  if (files.length === 0) {
    return false;
  }
  const since = (await git.run(cwd, ["log", "-1", "--format=%ct", sha], { quiet: true })).stdout.trim();
  // Windows limits the command line, so many files are matched below instead of in a pathspec.
  const pathspec = files.length <= 100 ? ["--", ...files.map((f) => `:(literal)${f}`)] : [];
  const log = await git.run(
    cwd,
    ["-c", "core.quotePath=false", "log", "--format=%x01%H %T", "--name-only", "--no-renames", `--since=${since}`, `${base}..${target.sha}`, ...pathspec],
    { quiet: true },
  );
  if (log.code !== 0) {
    return false;
  }
  const candidates = log.stdout
    .split("\x01")
    .map((record) => {
      const [head, ...names] = record.split(/\r?\n/);
      const [commit, tree] = head.trim().split(" ");
      return { commit, tree, names: new Set(names.filter(Boolean)) };
    })
    .filter((c) => c.commit && c.tree && files.every((f) => c.names.has(f)))
    .slice(0, MAX_SQUASH_CANDIDATES);
  for (const candidate of candidates) {
    if (await mergesInto(git, cwd, candidate.commit, candidate.tree, sha)) {
      return true;
    }
  }
  return false;
}

/**
 * The branch has no commits of its own: its reflog shows it never moved since it was created.
 * Checking out someone else's remote branch (`git switch feature`) also creates an unmoved branch,
 * but that one carries the remote branch's commits, so it is not new.
 */
async function isNewBranch(repo: RepoInfo, branch: BranchRef, remotes: readonly string[], isTarget: (name: string) => boolean): Promise<boolean> {
  let reflog: string;
  try {
    reflog = await fs.promises.readFile(path.join(repo.commonDir, "logs", "refs", "heads", ...branch.name.split("/")), "utf8");
  } catch {
    return false;
  }
  const from = unmovedSince(reflog, branch.sha)?.replace(/^refs\/remotes\//, "");
  if (from === undefined) {
    return false;
  }
  const remote = remotes.find((r) => from.startsWith(`${r}/`));
  return !remote || isTarget(from.slice(remote.length + 1));
}

/** Runs `fn` for every item, at most `limit` at a time. */
async function forEachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        await fn(next);
      }
    }),
  );
}

/** A branch that pull requests merge into: the default branch, or one matching `targetBranches`. */
export interface TargetBranch {
  ref: string;
  /** Short name without the remote, for example `release/1.5`. */
  name: string;
  sha: string;
  tree: string;
  committerDate: number;
}

export interface LoadOptions {
  detectSquashMerged: boolean;
  /** Patterns of other branches that pull requests merge into, for example `release/**`. */
  targetBranches: readonly string[];
}

const TARGET_FORMAT = ["%(refname)", "%(objectname)", "%(tree)", "%(committerdate:unix)"].join("%00");

async function findTargets(git: Git, cwd: string, base: BaseBranch, patterns: readonly string[]): Promise<TargetBranch[]> {
  const prefix = base.remote ? `refs/remotes/${base.remote}/` : "refs/heads/";
  const output = await git.exec(cwd, ["for-each-ref", `--format=${TARGET_FORMAT}`, base.remote ? prefix : base.ref], { quiet: true });
  const targets: TargetBranch[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [ref, sha, tree, date] = line.split("\0");
    if (!ref || !tree || ref.endsWith("/HEAD")) {
      continue;
    }
    const name = ref.slice(prefix.length);
    if (ref === base.ref || protectedBy(name, patterns) !== undefined) {
      targets.push({ ref, name, sha, tree, committerDate: Number(date) || 0 });
    }
  }
  // The default branch first: it is the usual target and is reported without its name.
  return targets.sort((a, b) => Number(b.ref === base.ref) - Number(a.ref === base.ref));
}

export async function loadSnapshot(git: Git, repo: RepoInfo, options: LoadOptions): Promise<RepoSnapshot> {
  const cwd = repo.mainPath;
  const [worktrees, branchOutput, remoteOutput, remoteBranchOutput] = await Promise.all([
    listWorktrees(git, cwd),
    git.exec(cwd, ["for-each-ref", `--format=${BRANCH_FORMAT}`, "refs/heads"], { quiet: true }),
    git.exec(cwd, ["remote"], { quiet: true }),
    git.exec(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(committerdate:unix)", "refs/remotes"], { quiet: true }),
  ]);
  const branches = parseBranches(branchOutput).sort((a, b) => a.name.localeCompare(b.name));
  const remotes = remoteOutput.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
  const remoteTips = new Map<string, { sha: string; committerDate: number }>();
  for (const line of remoteBranchOutput.split(/\r?\n/)) {
    const [ref, sha, date] = line.trim().split("\0");
    if (ref?.startsWith("refs/remotes/") && !ref.endsWith("/HEAD") && sha) {
      remoteTips.set(ref, { sha, committerDate: Number(date) || 0 });
    }
  }
  const remoteBranches = new Set([...remoteTips.keys()].map((r) => r.slice("refs/remotes/".length)));
  // Tips that count as the branch: its own and, when it only lags behind, its upstream's.
  const tipsOf = (branch: BranchRef) => {
    const tips = [{ ref: `refs/heads/${branch.name}`, sha: branch.sha, committerDate: branch.committerDate }];
    const upstream = branch.upstream ? remoteTips.get(branch.upstream) : undefined;
    const upstreamSha = upstreamToCheck(branch, upstream?.sha);
    if (branch.upstream && upstream && upstreamSha) {
      tips.push({ ref: branch.upstream, sha: upstreamSha, committerDate: upstream.committerDate });
    }
    return tips;
  };
  const { base, defaultRemote } = await findBase(git, cwd, remotes);
  const merged = new Set<string>();
  const contentMerged = new Set<string>();
  const fresh = new Set<string>();
  const mergedInto = new Map<string, string>();
  if (base) {
    const targets = await findTargets(git, cwd, base, options.targetBranches);
    // A local copy of a target (same name, or tracking it without commits of its own) is not
    // compared with it, except the default branch: the local main is merged when origin/main
    // contains it. A branch created from a target (`git checkout -b x origin/release/1.5`) tracks
    // it, but once it has commits of its own it is a feature branch for that target.
    const comparable = (branch: BranchRef, target: TargetBranch) =>
      target.ref === base.ref ||
      ((target.ref !== branch.upstream || !!branch.ahead) && target.name.toLowerCase() !== branch.name.toLowerCase());
    const record = (branch: BranchRef, target: TargetBranch) => {
      if (target.ref !== base.ref && !mergedInto.has(branch.name)) {
        mergedInto.set(branch.name, target.name);
      }
    };
    const ancestors = new Map<string, Set<string>>();
    await forEachLimited(targets, 8, async (target) => {
      const output = await git.exec(cwd, ["for-each-ref", "--format=%(refname)", "--merged", target.sha, "refs/heads", "refs/remotes"], { quiet: true });
      ancestors.set(target.ref, new Set(output.split(/\r?\n/).map((r) => r.trim()).filter(Boolean)));
    });
    for (const branch of branches) {
      const tips = tipsOf(branch);
      const target = targets.find((t) => comparable(branch, t) && tips.some((tip) => ancestors.get(t.ref)?.has(tip.ref)));
      if (target) {
        merged.add(branch.name);
        record(branch, target);
      }
    }
    if (options.detectSquashMerged) {
      await forEachLimited(
        branches.filter((b) => !merged.has(b.name)),
        8,
        async (branch) => {
          for (const tip of tipsOf(branch)) {
            // Other targets can only contain the changes if they moved after the tip's last commit.
            const candidates = targets.filter((t) => comparable(branch, t) && (t.ref === base.ref || t.committerDate >= tip.committerDate));
            for (const target of candidates) {
              if (await isContentMergedInto(git, cwd, target, tip.sha)) {
                contentMerged.add(branch.name);
                record(branch, target);
                return;
              }
            }
          }
        },
      );
    }
    await forEachLimited(
      branches.filter((b) => merged.has(b.name) || contentMerged.has(b.name)),
      8,
      async (branch) => {
        if (await isNewBranch(repo, branch, remotes, (name) => name === base.name || protectedBy(name, options.targetBranches) !== undefined)) {
          fresh.add(branch.name);
        }
      },
    );
  }
  const statuses = new Map(branches.map((b) => [b.name, mergeStatus(b, merged, contentMerged, fresh)] as const));
  return { repo, worktrees, branches, statuses, mergedInto, base, remotes, defaultRemote, remoteBranches };
}