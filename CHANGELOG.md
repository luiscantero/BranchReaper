# Changelog

## 0.3.1

- Branches created from a target branch (`git checkout -b fix origin/release/1.5`, which makes the release branch their upstream) are detected as merged into it once they have commits of their own. Before, a branch was never compared with its upstream.

## 0.3.0

- Double-click a branch in the Branches & Worktrees view, or choose *Switch to Branch* in its context menu, to check it out in this window's worktree (`git switch`; git refuses when uncommitted changes would be overwritten). For a branch checked out in another worktree, you are offered to open that worktree in a new window. Double-click a worktree to open it in a new window.
- Branches with worktrees now expand only with their arrow, since a click on the item is part of a double-click.

## 0.2.6

- *Refresh* in the Branches & Worktrees view runs `git fetch --prune` first, so pull requests merged since the last fetch show up as merged. Refreshes after changes in the window stay local.

## 0.2.5

- The Branches & Worktrees view keeps its items while it reloads and swaps them once the new list is ready, so a Delete click during a refresh (for example right after the window opens) no longer opens the branch picker instead.
- Deleted branches disappear from the Branches & Worktrees view right away instead of after the reload.
- Branches without commits of their own (just created, for example for an agent session) are shown as *new* under *Unmerged* instead of *merged*, and Clean Up no longer offers them.
- Squash-merged branches are detected even when later commits on the target changed the same lines: the target's commits since the branch's last commit that touch all of its files are checked too.

## 0.2.4

- `preview/**` is a default target branch, so pull requests into branches such as `preview/v1.6.x/2612` count as merged.

## 0.2.3

- Branches that are behind their upstream are detected as merged when the pull request merged the upstream's newer commits.

## 0.2.2

- Branches are sorted newest first (most recent last commit at the top).

## 0.2.1

- Unmerged and upstream-gone branches no longer have a checkbox in the Branches & Worktrees view; select them with Ctrl+click instead.

## 0.2.0

- Branches merged into other target branches, such as `preview` or `release/1.5`, count as merged (new setting `branchReaper.targetBranches`); the status names the target.

## 0.1.0

- Delete a branch with all of its worktrees (locked, dirty, open in other VS Code windows) after one confirmation.
- Delete several branches at once: multi-select in Delete Branch… (`Ctrl+Alt+Shift+D`) or checkboxes in the Branches & Worktrees view.
- Branches sorted by age, oldest first; branches whose upstream is gone but whose changes are not in the default branch are listed as unmerged.
- Long branch names are shortened to their last segment in the Branches & Worktrees view.
- Clean up merged, squash-merged and upstream-gone branches in bulk.
- Branches & Worktrees view in the Source Control side bar.
