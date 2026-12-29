import { expect, test } from "bun:test";
import { fileLinks } from "../src/tui/file-links.ts";

test("Windows Markdown links use file URIs without changing the label or source", () => {
  const span = { text: "Dinle", code: false, link: { url: "C:/Temp/drive-fx.wav" } };
  expect(fileLinks([span])).toEqual([{ ...span, link: { url: "file:///C:/Temp/drive-fx.wav" } }]);
  expect(span.link.url).toBe("C:/Temp/drive-fx.wav");
  expect(fileLinks([{ ...span, link: { url: "D:\\Ses\\ü #1%20%.wav" } }])[0]?.link?.url)
    .toBe("file:///D:/Ses/%C3%BC%20%231%20%25.wav");
});

test("web links, file URIs and plain text stay intact", () => {
  const spans = ["https://example.com", "http://localhost", "file:///C:/a.wav"].map(url => ({ text: url, code: false, link: { url } }));
  const input = [...spans, { text: "C:/a.wav", code: true }];
  expect(fileLinks(input)).toEqual(input);
});
