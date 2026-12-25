import { $ } from "bun";
import { sep } from "node:path";

// Outside a repository nothing says which files matter, and the folder can be a whole home directory.
const LIMIT = 5000;

export async function listFiles(cwd: string) {
  const git = await $`git ls-files -z --cached --others --exclude-standard`.cwd(cwd).quiet().nothrow();
  if (git.exitCode === 0) return git.text().split("\0").filter(Boolean);

  const files: string[] = [];
  try {
    for await (const file of new Bun.Glob("**/*").scan({ cwd })) {
      // Slashes on Windows too, as git writes them.
      const path = file.replaceAll(sep, "/");
      if (!path.includes("node_modules/")) files.push(path);
      if (files.length === LIMIT) break;
    }
  } catch {
    // A folder that may not be read ends the search; what was found so far is still useful.
  }
  return files;
}
