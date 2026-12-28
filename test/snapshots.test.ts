// Going back must never cost the user their own work, so this mixes changes of an agent and of the user.
import { $ } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = realpathSync(mkdtempSync(join(tmpdir(), "fes-snapshots-")));
const root = join(home, "project");
process.env.FES_HOME = join(home, "fes");
const git = new $.Shell().cwd(root);
const write = (path: string, content: string | Uint8Array) => writeFileSync(join(root, path), content);
const read = (path: string) => readFileSync(join(root, path), "utf8");
const lines = (changes: Record<number, string> = {}, end = "\n") => Array.from({ length: 40 }, (_, index) => `${changes[index + 1] ?? index + 1}${end}`).join("");

const { takeSnapshot, undoTurns } = await import("../src/snapshots.ts");
const turn = async (work: () => void) => {
  const before = (await takeSnapshot(join(root, "sub"), 1))!;
  work();
  return { before, after: (await takeSnapshot(join(root, "sub"), 1))! };
};

beforeAll(async () => {
  mkdirSync(join(root, "sub"), { recursive: true });
  expect(await takeSnapshot(root, 1)).toBeUndefined();
  await git`git init -q && git config user.name test && git config user.email test@example.com`.quiet();
  // Settings that change what git prints, reads and writes.
  await git`git config diff.noprefix true && git config color.ui always && git config core.autocrlf true && git config core.safecrlf true && git config apply.whitespace error-all`.quiet();
  write(".gitignore", "ignored.txt\n");
});
afterAll(async () => {
  // Windows keeps the test directory locked until SQLite releases the database.
  const { db } = await import("../src/db.ts");
  db.close();
  // Bun shares modules across test files. The next suite must load its own fake account paths and database.
  for (const file of ["agents", "settings", "db", "snapshots"]) delete require.cache[require.resolve(`../src/${file}.ts`)];
  rmSync(home, { recursive: true, force: true });
});

test("takes back the turns of the agent and nothing of the user", async () => {
  for (const name of ["one.txt", "two.txt", "three.txt", "gone.txt", "[odd] şapka.txt"]) write(name, lines({}, "\r\n"));
  write("unix.txt", lines());
  write("staged.txt", "start\n");
  await git`git -c core.safecrlf=false add -A && git commit -qm start`.quiet();
  write("staged.txt", "staged by the user\n");
  await git`git -c core.safecrlf=false add staged.txt`.quiet();
  write("mine.txt", "not committed\n");
  const status = await git`git status --porcelain -z`.quiet().text();

  await git`git init -q other`.quiet();
  const first = await turn(() => {
    for (const name of ["one.txt", "two.txt", "three.txt", "[odd] şapka.txt"]) write(name, lines({ 10: "agent " }, "\r\n"));
    write("unix.txt", lines({ 10: "agent" }));
    rmSync(join(root, "gone.txt"));
    write("sub/new.txt", "trailing space \n");
    write("image.bin", new Uint8Array([0, 1, 2]));
    write("big.bin", new Uint8Array(3 * 1024 * 1024));
    write("ignored.txt", "x");
  });
  write("one.txt", lines({ 10: "agent ", 30: "user" }, "\r\n"));
  const second = await turn(() => {
    write("one.txt", lines({ 10: "agent again", 30: "user" }, "\r\n"));
    write("two.txt", lines({ 10: "agent again" }, "\r\n"));
    write("three.txt", lines({ 10: "agent ", 20: "agent" }, "\r\n"));
  });
  write("two.txt", lines({ 10: "user" }, "\r\n"));
  // Only the first turn is in the way here, and a file with one of two turns taken back would be a mix.
  write("three.txt", lines({ 10: "user", 20: "agent" }, "\r\n"));
  write("later.txt", "user\n");

  const preview = (await undoTurns(join(root, "sub"), 1, [second, first], true))!;
  expect(preview.undone.toSorted()).toEqual(["[odd] şapka.txt", "gone.txt", "image.bin", "one.txt", "sub/new.txt", "unix.txt"]);
  expect(preview.kept.toSorted()).toEqual(["three.txt", "two.txt"]);
  expect(read("one.txt")).toContain("agent again");

  const undo = (await undoTurns(join(root, "sub"), 1, [second, first], false))!;
  expect(undo).toEqual(preview);
  expect(read("one.txt")).toBe(lines({ 30: "user" }, "\r\n"));
  expect(read("two.txt")).toBe(lines({ 10: "user" }, "\r\n"));
  expect(read("three.txt")).toBe(lines({ 10: "user", 20: "agent" }, "\r\n"));
  expect(read("gone.txt")).toBe(lines({}, "\r\n"));
  // Every file keeps its own line endings, whatever core.autocrlf says.
  expect(read("unix.txt")).toBe(lines());
  expect(read("[odd] şapka.txt")).toBe(lines({}, "\r\n"));
  expect(["image.bin", "sub/new.txt", "sub", "later.txt", "mine.txt", "big.bin", "ignored.txt"].filter((path) => existsSync(join(root, path)))).toEqual(["sub", "later.txt", "mine.txt", "big.bin", "ignored.txt"]);

  // Going back is itself something to take back.
  const again = (await undoTurns(join(root, "sub"), 1, [undo], false))!;
  expect(again.kept).toEqual([]);
  expect(read("one.txt")).toBe(lines({ 10: "agent again", 30: "user" }, "\r\n"));
  expect(read("sub/new.txt")).toBe("trailing space \n");
  expect(existsSync(join(root, "gone.txt"))).toBe(false);

  // What the user took back by hand is no reason to warn.
  await undoTurns(join(root, "sub"), 1, [second, first], false);
  expect(await undoTurns(join(root, "sub"), 1, [first], true)).toMatchObject({ undone: [], kept: ["three.txt", "two.txt"] });

  for (const name of ["two.txt", "three.txt"]) write(name, lines({}, "\r\n"));
  for (const name of ["later.txt", "big.bin"]) rmSync(join(root, name));
  write("one.txt", lines({}, "\r\n"));
  rmSync(join(root, "other"), { recursive: true });
  expect(await git`git status --porcelain -z`.quiet().text()).toBe(status);
  expect((await git`git fsck --unreachable`.quiet().text()).trim()).toBe("");
}, 60_000);
