// The review screen shows what git says, so this runs git on the kinds of changes a folder can have.
import { $ } from "bun";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listChanges } from "../src/changes.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "fes-changes-")));
const git = new $.Shell().cwd(root);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("lists everything that is not committed and leaves the repository as it is", async () => {
  expect(await listChanges(root)).toBeUndefined();

  await git`git init -q && git config user.name test && git config user.email test@example.com`;
  // Settings of the user that change what git prints.
  await git`git config diff.noprefix true && git config color.ui always && git config diff.external false`;
  mkdirSync(join(root, "sub"));
  for (const name of ["edited.txt", "deleted.txt", "old name.txt"]) writeFileSync(join(root, name), `${name}\none\ntwo\n`);
  expect((await listChanges(root))!.files.map(({ path, note }) => `${path}: ${note}`)).toEqual(["deleted.txt: new", "edited.txt: new", "old name.txt: new"]);

  await git`git add -A && git commit -qm start`;
  expect((await listChanges(root))!.files).toEqual([]);

  // Lines that look like the parts of a patch.
  writeFileSync(join(root, "edited.txt"), "edited.txt\n@@ -1 +1 @@\n++ b/x\ntwo\n");
  await git`rm deleted.txt && git mv ${"old name.txt"} ${"new name.txt"}`;
  writeFileSync(join(root, "sub/şapka.ts"), "export {};\n");
  writeFileSync(join(root, "empty.txt"), "");
  writeFileSync(join(root, "image.bin"), "\0\x01");
  writeFileSync(join(root, "long.txt"), "line\n".repeat(6000));
  writeFileSync(join(root, "ignored.txt"), "x");
  writeFileSync(join(root, ".gitignore"), "ignored.txt\n");

  const status = await git`git status --porcelain`.text();
  const changes = (await listChanges(join(root, "sub")))!;
  // Git writes slashes on Windows too.
  expect(resolve(changes.root)).toBe(root);
  expect(changes.files.map(({ path, added, removed, note }) => `${path} +${added} -${removed} ${note}`)).toEqual([
    ".gitignore +1 -0 new",
    "deleted.txt +0 -3 deleted",
    "edited.txt +2 -1 ",
    "empty.txt +0 -0 new",
    "image.bin +0 -0 new, binary or too large to show",
    "long.txt +6000 -0 new, binary or too large to show",
    "new name.txt +0 -0 renamed from old name.txt",
    "sub/şapka.ts +1 -0 new",
  ]);
  expect(await git`git status --porcelain`.text()).toBe(status);
});
