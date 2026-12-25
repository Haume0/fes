import { $ } from "bun";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Longer ones are generated files. Showing 25,000 lines takes 700 MB, and nobody reviews them.
const MAX_LINES = 5000;

export type ChangedFile = { path: string; patch: string; added: number; removed: number; note?: string };

// Everything in the working tree that is not committed, from git and not from what the agents report:
// they report each edit on its own and say nothing about files changed by a command. Undefined outside a repository.
export async function listChanges(cwd: string): Promise<{ root: string; files: ChangedFile[] } | undefined> {
  const location = await $`git rev-parse --show-toplevel --git-path index`.cwd(cwd).quiet().nothrow();
  if (location.exitCode !== 0) return undefined;
  const [root, index] = location.text().trim().split("\n") as [string, string];

  // Git only compares files it tracks. New files are announced to it in a copy of the index, so that the user's own stays as it is.
  const indexCopy = join(tmpdir(), `fes-index-${process.pid}-${Bun.randomUUIDv7()}`);
  if (existsSync(resolve(cwd, index))) copyFileSync(resolve(cwd, index), indexCopy);
  const git = new $.Shell().cwd(root).env({ ...process.env, GIT_INDEX_FILE: indexCopy });
  try {
    await git`git add --intent-to-add -- .`.quiet().nothrow();
    // Before the first commit there is no HEAD, and everything is new compared to the empty tree.
    const hasCommit = (await git`git rev-parse --verify --quiet HEAD`.quiet().nothrow()).exitCode === 0;
    const base = hasCommit ? "HEAD" : (await git`git hash-object -t tree /dev/null`.text()).trim();
    // The user's git settings can color, reformat or replace the output. Above the threshold git calls a file binary
    // and does not print it, which keeps a data file from filling the memory.
    const patch = await git`git -c core.quotePath=false -c core.bigFileThreshold=1m diff ${base} --no-color --no-ext-diff --no-textconv --find-renames --src-prefix=a/ --dst-prefix=b/`.quiet().text();
    return { root, files: patch.split(/^(?=diff --git )/m).filter((section) => section.startsWith("diff --git ")).map(readSection) };
  } finally {
    rmSync(indexCopy, { force: true });
  }
}

function readSection(patch: string): ChangedFile {
  const hunksAt = patch.search(/^@@ /m);
  const header = hunksAt === -1 ? patch : patch.slice(0, hunksAt);
  const hunks = hunksAt === -1 ? "" : patch.slice(hunksAt);
  const line = (pattern: RegExp) => header.match(pattern)?.[1]?.trimEnd();
  const renamedFrom = line(/^rename from (.+)$/m);
  const isHidden = /^Binary files/m.test(header) || hunks.split("\n").length > MAX_LINES;
  return {
    path: line(/^rename to (.+)$/m) ?? line(/^\+\+\+ b\/(.+)$/m) ?? line(/^--- a\/(.+)$/m) ?? header.match(/^diff --git a\/(.+) b\/\1$/m)?.[1] ?? header.split("\n")[0]!,
    // Without lines there is nothing to draw, and the diff component would show an error.
    patch: hunks && !isHidden ? patch : "",
    added: hunks.match(/^\+/gm)?.length ?? 0,
    removed: hunks.match(/^-/gm)?.length ?? 0,
    note: [
      /^new file/m.test(header) && "new",
      /^deleted file/m.test(header) && "deleted",
      renamedFrom && `renamed from ${renamedFrom}`,
      /^new mode/m.test(header) && "permissions changed",
      isHidden && "binary or too large to show",
    ]
      .filter(Boolean)
      .join(", "),
  };
}
