import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { db } from "./db.ts";

// Agent output must never make a preview fetch a URL or connect to a Windows share.
export function previewPath(value: unknown, cwd: string) {
  if (typeof value !== "string") return;
  let path = value;
  try {
    if (/^file:/i.test(path)) path = fileURLToPath(path);
    else if (path.includes("%")) path = decodeURIComponent(path);
  } catch {
    return;
  }
  if (/^[\\/]{2}|[\0\r\n]/.test(path) || path.replace(/^[a-z]:[\\/]/i, "").includes(":")) return;
  if (/\.(png|jpe?g|gif|webp)$/i.test(path)) return resolve(cwd, path);
}

// Agents also send ordinary Markdown links, sometimes with unescaped spaces in Windows paths.
export function linkedImages(text: string, cwd: string) {
  const paths = new Set<string>();
  for (const match of text.matchAll(/\]\(<?([^\n\]]+?\.(?:png|jpe?g|gif|webp))>?\)/gi)) {
    const path = previewPath(match[1], cwd);
    if (path) paths.add(path);
  }
  return paths;
}

export function imageSource(content: ContentBlock, cwd: string) {
  if (content.type === "image" && content.data) return Buffer.from(content.data, "base64");
  if (content.type === "resource_link") {
    const data = content.uri.match(/^data:image\/[\w.+-]+;base64,(.+)$/i);
    return data ? Buffer.from(data[1]!, "base64") : previewPath(content.uri, cwd);
  }
  if (content.type === "resource" && "blob" in content.resource && content.resource.mimeType?.startsWith("image/")) {
    return Buffer.from(content.resource.blob, "base64");
  }
}

// More than this per side is refused by some model APIs when a conversation has many images.
const MAX_SIDE = 2000;
// Claude's API takes 5 MB per image, counted after base64 has made it a third larger.
const MAX_BYTES = 3_500_000;

// The message only holds "[Image #12]". The number is unique across conversations, so it still means the
// same image when another agent gets the message later or the user recalls it in a new conversation.
export async function saveImage(source: Bun.Image) {
  const image = source.resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true });
  let data = await image.png().bytes();
  let mimeType = "image/png";
  if (data.length > MAX_BYTES) {
    data = await image.jpeg({ quality: 85 }).bytes();
    mimeType = "image/jpeg";
  }
  const { id } = db.query<{ id: number }, [string, Uint8Array]>("INSERT INTO images (mime_type, data) VALUES (?, ?) RETURNING id").get(mimeType, data)!;
  return `[Image #${id}]`;
}

export function imagesIn(text: string): ContentBlock[] {
  const ids = new Set([...text.matchAll(/\[Image #(\d+)\]/g)].map((match) => Number(match[1])));
  return [...ids].flatMap((id) => {
    const image = db.query<{ mime_type: string; data: Uint8Array }, [number]>("SELECT mime_type, data FROM images WHERE id = ?").get(id);
    return image ? [{ type: "image" as const, mimeType: image.mime_type, data: Buffer.from(image.data).toString("base64") }] : [];
  });
}

export async function clipboardImage() {
  if (process.platform !== "linux") return Bun.Image.fromClipboard();
  for (const command of [["wl-paste", "--type", "image/png"], ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"]]) {
    if (!Bun.which(command[0]!)) continue;
    const bytes = await new Response(Bun.spawn(command, { stderr: "ignore" }).stdout).bytes();
    if (bytes.length > 0) return new Bun.Image(bytes);
  }
  return null;
}

// A file dragged into the terminal arrives as pasted text: its path escaped, quoted or as a URL, and
// several files next to each other. Anything else that was pasted is not a list of image files.
export function imagePaths(pasted: string) {
  const text = pasted.trim();
  // macOS writes a narrow no-break space into the names of screenshots, so only a plain space separates files.
  const paths = existsSync(text)
    ? [text]
    : (text.match(/'[^']+'|"[^"]+"|(?:\\.|[^ \n\\])+/g) ?? []).map((path) =>
        path.startsWith("file:///") ? fileURLToPath(path) : /^['"]/.test(path) ? path.slice(1, -1) : path.replace(/\\(.)/g, "$1"),
      );
  return paths.every((path) => isAbsolute(path) && /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|avif)$/i.test(path) && existsSync(path)) ? paths : [];
}
