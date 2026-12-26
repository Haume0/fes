import { join } from "node:path";
import packageJson from "../package.json";

// Fes only tells about a new version; when to install it is up to the user.
export async function findUpdate() {
  // A clone of the repository is updated with git.
  if (!Bun.isStandaloneExecutable && !import.meta.dir.includes("node_modules")) return undefined;
  try {
    const response = await fetch(`https://registry.npmjs.org/${packageJson.name}/latest`, { signal: AbortSignal.timeout(5000) });
    const { version } = (await response.json()) as { version: string };
    if (Bun.semver.order(version, packageJson.version) !== 1) return undefined;
    if (Bun.isStandaloneExecutable) return { version, command: `${packageJson.homepage.replace("#readme", "")}/releases/latest` };
    // The other package manager would install a second Fes next to this one.
    const install = import.meta.dir.includes(join("install", "global", "node_modules")) ? "bun add -g" : "npm install -g";
    return { version, command: `${install} ${packageJson.name}@latest` };
  } catch {
    // Offline, or npm has a problem: nothing the user has to know.
    return undefined;
  }
}
