import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import packageJson from "../package.json";

// A clone of the repository is updated with git.
const isClone = !Bun.isStandaloneExecutable && !import.meta.dir.includes("node_modules");

async function findNewVersion() {
  const response = await fetch(`https://registry.npmjs.org/${packageJson.name}/latest`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`npm answered with ${response.status}`);
  const { version } = (await response.json()) as { version: string };
  return Bun.semver.order(version, packageJson.version) === 1 ? version : undefined;
}

// For the notice in the header. Offline, or a problem at npm, is nothing the user has to know there.
export const findUpdate = async () => (isClone ? undefined : findNewVersion().catch(() => undefined));

export async function update() {
  if (isClone) throw new Error("This Fes runs from a clone of the repository. Update it with git pull and bun install.");
  const version = await findNewVersion();
  if (!version) return console.log(`Fes ${packageJson.version} is the latest version.`);

  console.log(`Updating Fes ${packageJson.version} to ${version}…`);
  if (Bun.isStandaloneExecutable) {
    await replaceExecutable(version);
  } else {
    // The other package manager would install a second Fes next to this one.
    const install = import.meta.dir.includes(join("install", "global", "node_modules")) ? [process.execPath, "add", "-g"] : ["npm", "install", "-g"];
    const { exitCode } = Bun.spawnSync([...install, `${packageJson.name}@${version}`], { stdio: ["inherit", "inherit", "inherit"] });
    if (exitCode !== 0) throw new Error("The update did not finish.");
  }
  console.log(`Fes ${version} is ready.`);
}

async function replaceExecutable(version: string) {
  const isWindows = process.platform === "win32";
  const system = isWindows ? "windows" : process.platform === "darwin" ? "macos" : "linux";
  const archive = `fes-${system}-${process.arch}.${isWindows ? "zip" : "tar.gz"}`;
  const response = await fetch(`${packageJson.homepage.replace("#readme", "")}/releases/download/v${version}/${archive}`);
  if (!response.ok) throw new Error(`${archive} of version ${version} could not be downloaded (${response.status}). Right after a release it can take a few minutes.`);

  // Next to the program, because a file can only be moved into place on the same disk.
  const folder = mkdtempSync(join(dirname(process.execPath), ".fes-update-"));
  try {
    await Bun.write(join(folder, archive), response);
    // The tar of Windows opens a zip too; the one of Git, which can come first on the PATH, does not.
    const tar = isWindows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const { exitCode, stderr } = Bun.spawnSync([tar, "-xf", archive], { cwd: folder });
    if (exitCode !== 0) throw new Error(`${archive} could not be unpacked: ${stderr.toString().trim()}`);
    if (isWindows) {
      // Windows does not overwrite or delete a running program, but it can be renamed. The next update deletes it.
      rmSync(`${process.execPath}.old`, { force: true });
      renameSync(process.execPath, `${process.execPath}.old`);
    }
    renameSync(join(folder, isWindows ? "fes.exe" : "fes"), process.execPath);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
