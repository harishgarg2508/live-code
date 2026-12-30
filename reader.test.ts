import assert from "node:assert/strict"
import { test } from "node:test"
import { renderMarkdown } from "./reader.ts"

test("Markdown becomes headings, lists and tables", () => {
  const html = renderMarkdown("# Title\n\n- one\n\n|a|b|\n|---|---|\n|1|2|")
  for (const tag of ["<h1>Title</h1>", "<li>one</li>", "<table>"]) assert.ok(html.includes(tag), tag)
})

test("nothing in the text can run as a script", () => {
  const html = renderMarkdown(
    [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "[a](javascript:alert(1))",
      "[b](JaVaScRiPt:alert(1))",
      "![c](data:text/html,<script>alert(1)</script>)",
      '[d](https://x.com "\\" onmouseover=\\"alert(1)")',
      "```\"><img src=x onerror=alert(1)>\ncode\n```",
    ].join("\n\n"),
  )
  assert.doesNotMatch(html, /<script|<img[^>]*onerror|(href|src)="(javascript|data):|<[^>]*"\s+on\w+=/i)
})
