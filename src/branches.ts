/** Fields requested from `git for-each-ref refs/heads`, separated by NUL, one branch per line. */
export const BRANCH_FORMAT = [
  "%(refname)",
  "%(objectname)",
  "%(upstream)",
  "%(upstream:track)",
  "%(upstream:remotename)",
  "%(upstream:remoteref)",
  "%(committerdate:unix)",
  "%(subject)",
].join("%00");

export interface BranchRef {
  /** Short name, for example `feature/x`. */
  name: string;
  sha: string;
  /** Remote-tracking ref of the upstream, for example `refs/remotes/origin/feature/x`. */
  upstream?: string;
  /** The upstream is configured but its remote-tracking ref no longer exists (`[gone]`). */
  upstreamGone: boolean;
  /** The branch has commits that its upstream does not have. */
  ahead?: boolean;
  /** Remote of the upstream, for example `origin`. */
  remote?: string;
  /** Branch on the remote, for example `refs/heads/feature/x`. */
  remoteRef?: string;
  committerDate: number;
  subject: string;
}

export function parseBranches(output: string): BranchRef[] {
  const result: BranchRef[] = [];
  for (const line of output.split("\n")) {
    const fields = line.replace(/\r$/, "").split("\0");
    if (fields.length < 8 || !fields[0].startsWith("refs/heads/")) {
      continue;
    }
    const [ref, sha, upstream, track, remote, remoteRef, date] = fields;
    result.push({
      name: ref.slice("refs/heads/".length),
      sha,
      upstream: upstream || undefined,
      upstreamGone: track.trim() === "[gone]",
      ahead: /\bahead\b/.test(track),
      remote: remote || undefined,
      remoteRef: remoteRef || undefined,
      committerDate: Number(date) || 0,
      subject: fields.slice(7).join("\0"),
    });
  }
  return result;
}

/**
 * The upstream tip to check in addition to the branch's own tip, when the branch only lags behind
 * a live upstream: every local commit is then in the upstream, and a pull request may have merged
 * the upstream's newer commits (pushed from another clone or edited in the browser).
 */
export function upstreamToCheck(branch: Pick<BranchRef, "upstream" | "upstreamGone" | "ahead" | "sha">, upstreamSha: string | undefined): string | undefined {
  if (!branch.upstream || branch.upstreamGone || branch.ahead || !upstreamSha || upstreamSha === branch.sha) {
    return undefined;
  }
  return upstreamSha;
}

/**
 * - `merged`: reachable from the default branch (`git branch --merged`).
 * - `squashMerged`: not an ancestor, but its changes are already in the default branch.
 * - `new`: would count as merged, but has no commits of its own yet (just created, for example
 *   by an agent session that has not committed yet).
 * - `gone`: the upstream branch was deleted on the remote (typically after a merge), but its
 *   changes were not found in the default branch, so it needs a closer look.
 * - `unmerged`: anything else.
 */
export type MergeStatus = "merged" | "gone" | "squashMerged" | "new" | "unmerged";

export function mergeStatus(
  branch: Pick<BranchRef, "name" | "upstreamGone">,
  merged: ReadonlySet<string>,
  contentMerged: ReadonlySet<string>,
  fresh: ReadonlySet<string> = new Set(),
): MergeStatus {
  if (fresh.has(branch.name) && (merged.has(branch.name) || contentMerged.has(branch.name))) {
    return "new";
  }
  if (merged.has(branch.name)) {
    return "merged";
  }
  if (contentMerged.has(branch.name)) {
    return "squashMerged";
  }
  if (branch.upstreamGone) {
    return "gone";
  }
  return "unmerged";
}

/**
 * The ref a branch was created from, when its reflog shows that it never moved since: still at
 * the commit it was created on. `undefined` when it moved, or when there is no creation entry
 * (no reflog, an expired one, or a clone).
 */
export function unmovedSince(reflog: string, sha: string): string | undefined {
  const entries = reflog
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [head, message = ""] = line.split("\t");
      const [, next] = head.split(" ");
      return { next, message };
    });
  const created = /^branch: Created from (.+)$/.exec(entries[0]?.message ?? "");
  if (!created || entries.some((e) => e.next !== sha)) {
    return undefined;
  }
  return created[1].trim();
}

/** Candidates for Clean Up Merged Branches (merged, squash-merged or upstream gone). */
export function isMergedStatus(status: MergeStatus): boolean {
  return status !== "unmerged" && status !== "new";
}

/** The branch's changes are in the default branch, so deleting it loses nothing. */
export function isSafelyMerged(status: MergeStatus): boolean {
  return status === "merged" || status === "squashMerged";
}

/** Newest last commit first, then by name. */
export function compareByAge(a: Pick<BranchRef, "name" | "committerDate">, b: Pick<BranchRef, "name" | "committerDate">): number {
  return b.committerDate - a.committerDate || a.name.localeCompare(b.name);
}

/** `into` names a target other than the default branch, for example `merged into preview`. */
export function describeStatus(status: MergeStatus, into?: string): string {
  const suffix = into ? ` into ${into}` : "";
  switch (status) {
    case "merged":
      return `merged${suffix}`;
    case "gone":
      return "upstream gone";
    case "squashMerged":
      return `merged (squash)${suffix}`;
    case "new":
      return "new";
    case "unmerged":
      return "unmerged";
  }
}

/**
 * Short display labels: `users/luis/new-feature` becomes `new-feature`, the part that tells
 * branches apart. Branches whose last segments collide keep as many segments as needed.
 */
export function shortBranchLabels(names: readonly string[]): Map<string, string> {
  const labels = new Map<string, string>();
  const segments = (name: string) => name.split("/");
  const tail = (name: string, count: number) => segments(name).slice(-count).join("/");
  let pending = [...new Set(names)];
  for (let count = 1; pending.length > 0; count++) {
    const byTail = new Map<string, string[]>();
    for (const name of pending) {
      const key = tail(name, count).toLowerCase();
      byTail.set(key, [...(byTail.get(key) ?? []), name]);
    }
    const next: string[] = [];
    for (const group of byTail.values()) {
      for (const name of group) {
        if (group.length === 1 || count >= segments(name).length) {
          labels.set(name, tail(name, count));
        } else {
          next.push(name);
        }
      }
    }
    pending = next;
  }
  return labels;
}

/** Short relative age, for example `5m ago`, `2d ago` or `just now`. */
export function relativeAge(unixSeconds: number, nowMs = Date.now()): string {
  const seconds = Math.max(0, Math.round(nowMs / 1000 - unixSeconds));
  const units: [number, string][] = [
    [365 * 86400, "y"],
    [7 * 86400, "w"],
    [86400, "d"],
    [3600, "h"],
    [60, "m"],
  ];
  for (const [size, unit] of units) {
    if (seconds >= size) {
      return `${Math.floor(seconds / size)}${unit} ago`;
    }
  }
  return "just now";
}

/**
 * `git merge-tree --write-tree <base> <branch>`: a clean merge that produces the base's own tree
 * (this also covers an empty tree diff).
 */
export function isContentMerged(mergeTreeExitCode: number, mergeTreeStdout: string, baseTree: string): boolean {
  if (mergeTreeExitCode !== 0) {
    return false;
  }
  const tree = mergeTreeStdout.split(/\r?\n/, 1)[0].trim();
  return tree !== "" && tree === baseTree.trim();
}
