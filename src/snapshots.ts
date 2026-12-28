import { $ } from "bun";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { FES_HOME } from "./agents.ts";
import { db } from "./db.ts";

// A copy of the project before and after every turn, as git trees. They are in a folder of Fes, so the repository of the
// user gets no commits, no staged files and no objects.
const SNAPSHOTS = join(FES_HOME, "snapshots");
// New files above this are data or builds, and would be copied into the folder of Fes.
const MAX_NEW_FILE = 2 * 1024 * 1024;
const KEEP_DAYS = 30;

type Git = (...command: Parameters<typeof $>) => $.ShellPromise;
export type Undo = { undone: string[]; kept: string[]; before: string; after: string };

// Runs git on a copy of the index, so that the user's own stays as it is. Undefined where there is nothing to copy.
async function withGit<T>(cwd: string, conversationId: number, run: (git: Git, root: string) => Promise<T>) {
  const location = await $`git rev-parse --show-toplevel --git-path index --git-path objects`.cwd(cwd).quiet().nothrow();
  if (location.exitCode !== 0) return undefined;
  const [root, index, objects] = location.text().trim().split("\n") as [string, string, string];
  // Someone who keeps their settings in git has everything they own in this folder.
  if (resolve(root) === realpathSync(homedir()) || resolve(root) === parse(root).root) return undefined;

  const store = join(SNAPSHOTS, String(conversationId));
  mkdirSync(store, { recursive: true });
  const indexCopy = join(tmpdir(), `fes-index-${process.pid}-${Bun.randomUUIDv7()}`);
  if (existsSync(resolve(cwd, index))) copyFileSync(resolve(cwd, index), indexCopy);
  const env = { ...process.env, GIT_INDEX_FILE: indexCopy, GIT_OBJECT_DIRECTORY: store, GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(cwd, objects) };
  const shell = new $.Shell().cwd(root).env(env);
  try {
    return await run((strings, ...values) => shell(strings, ...values).quiet(), root);
  } finally {
    rmSync(indexCopy, { force: true });
  }
}

const paths = (output: string) => output.split("\0").filter(Boolean);

async function writeTree(git: Git, root: string) {
  // Git lists another repository inside this one as a folder, and refuses to add one without a commit.
  const isSkipped = (path: string) => path.endsWith("/") || (statSync(join(root, path), { throwIfNoEntry: false })?.size ?? 0) > MAX_NEW_FILE;
  const skipped = paths(await git`git ls-files --others --exclude-standard -z`.text()).filter(isSkipped);
  // From a file, because a command line has a maximum length.
  const pathspecs = new Response([".", ...skipped.map((path) => `:(exclude,literal)${path}`)].join("\0"));
  await git`git -c core.safecrlf=false add --all --pathspec-from-file=- --pathspec-file-nul < ${pathspecs}`;
  return (await git`git write-tree`.text()).trim();
}

export async function takeSnapshot(cwd: string, conversationId: number) {
  return withGit(cwd, conversationId, writeTree).catch(() => undefined);
}

// Takes back what changed in these turns, the newest first, and nothing else: what the user changed between or after
// them stays. A file where that is not possible, because the same lines changed again, is left as it is.
export async function undoTurns(cwd: string, conversationId: number, turns: { before: string; after: string }[], isPreview: boolean): Promise<Undo | undefined> {
  return withGit(cwd, conversationId, async (git, root) => {
    // The user's git settings can change what a patch looks like and how it is applied.
    const diff = (from: string, to: string, only: string[] = []) =>
      git`git diff-tree -r -p --binary --full-index --no-renames --no-color --no-ext-diff --no-textconv --ignore-submodules --src-prefix=a/ --dst-prefix=b/ ${from} ${to} -- ${only.map((path) => `:(literal)${path}`)}`.arrayBuffer();
    const changed = async (from: string, to: string) => paths(await git`git diff-tree -r --name-only --no-renames --ignore-submodules -z ${from} ${to}`.text());
    const applies = async (patch: ArrayBuffer, isCheck = false) => (await git`git apply --cached --whitespace=nowarn ${isCheck ? ["--check"] : []} - < ${new Response(patch)}`.nothrow()).exitCode === 0;

    const tracked = new Set(paths(await git`git ls-files -z`.text()));
    const now = await writeTree(git, root);
    const kept = new Set<string>();
    for (const { before, after } of turns) {
      const files = (await changed(after, before)).filter((path) => !kept.has(path));
      if (files.length === 0 || (await applies(await diff(after, before, files)))) continue;
      for (const path of files) {
        if (await applies(await diff(after, before, [path]))) continue;
        // The change can be made again, so the user already took it back.
        if (await applies(await diff(before, after, [path]), true)) continue;
        // Half of the turns taken back would be a file that never existed.
        kept.add(path);
        await git`git reset --quiet ${now} -- ${`:(literal)${path}`}`;
      }
    }

    const target = (await git`git write-tree`.text()).trim();
    const undone = await changed(now, target);
    if (!isPreview && undone.length > 0) {
      // With core.autocrlf, the default on Windows, git would write every file with CRLF, also one that has LF. A file that
      // is gone comes back as git checks it out, or with LF when git does not know it, because agents write that.
      const hasCrlf = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path)).includes("\r\n") : tracked.has(path));
      const [crlf, lf] = [undone.filter(hasCrlf), undone.filter((path) => !hasCrlf(path))];
      if (crlf.length > 0) await git`git apply --whitespace=nowarn - < ${new Response(await diff(now, target, crlf))}`;
      if (lf.length > 0) await git`git -c core.autocrlf=false apply --whitespace=nowarn - < ${new Response(await diff(now, target, lf))}`;
      // Git deletes a folder that becomes empty, which can be the one Fes was started in.
      mkdirSync(cwd, { recursive: true });
    }
    return { undone, kept: [...kept].sort(), before: now, after: target };
  });
}

export function deleteSnapshots(conversationId: number) {
  try {
    rmSync(join(SNAPSHOTS, String(conversationId)), { recursive: true, force: true });
  } catch {
    // Another program can have a file open on Windows. Only disk space is lost.
  }
}

// A list for a line of text, not for a build folder with thousands of files.
export const nameFiles = (files: string[]) => `${files.slice(0, 20).join(", ")}${files.length > 20 ? ` and ${files.length - 20} more` : ""}`;

export function deleteOldSnapshots() {
  if (!existsSync(SNAPSHOTS)) return;
  const lastMessage = db.query<{ at: number | null }, [string]>("SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = ?");
  for (const id of readdirSync(SNAPSHOTS)) {
    if (Date.now() - (lastMessage.get(id)?.at ?? 0) <= KEEP_DAYS * 24 * 60 * 60 * 1000) continue;
    db.query("UPDATE turns SET before = NULL, after = NULL WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ?)").run(id);
    db.query("UPDATE conversations SET undos = NULL WHERE id = ?").run(id);
    deleteSnapshots(Number(id));
  }
}
