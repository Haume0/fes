import type { MarkdownInlineSpan } from "@opentui/core";

// Windows Terminal expects a URI. Keep existing escapes like %20 and treat # as part of the filename.
export const fileLinks = (spans: MarkdownInlineSpan[]) => spans.map(span => {
  const path = span.link?.url;
  if (!path || !/^[a-z]:[\\/]/i.test(path)) return span;
  const url = new URL("file:///");
  url.pathname = path.replace(/%(?![\da-f]{2})/gi, "%25");
  return { ...span, link: { url: url.href } };
});
