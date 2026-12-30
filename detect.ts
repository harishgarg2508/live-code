import hljs from "highlight.js/lib/common"

const SAMPLE_LENGTH = 10_000
// Below this score the match is little more than a guess, so the language is left alone.
const MIN_RELEVANCE = 5
const MIN_CODE = 0.2
const MARKDOWN_MAX_CODE = 0.25

// highlight.js names on the left, the editor's names on the right
const EDITOR_NAMES: Record<string, string> = {
  bash: "Shell",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  css: "CSS",
  diff: "diff",
  go: "Go",
  ini: "Properties files",
  java: "Java",
  javascript: "JavaScript",
  json: "JSON",
  kotlin: "Kotlin",
  less: "LESS",
  lua: "Lua",
  objectivec: "Objective-C",
  perl: "Perl",
  php: "PHP",
  python: "Python",
  r: "R",
  ruby: "Ruby",
  rust: "Rust",
  scss: "SCSS",
  sql: "SQL",
  swift: "Swift",
  typescript: "TypeScript",
  xml: "XML",
  yaml: "YAML",
}

// Signs that settle it. highlight.js alone mistakes short pieces of these common languages for each other.
// The order matters: earlier entries are more specific.
const CLEAR_SIGNS: [language: string, sign: RegExp][] = [
  ["PHP", /<\?php/],
  ["Shell", /^#!.*\b(ba|z)?sh\b/],
  ["Python", /^#!.*\bpython|^\s*(async )?(def|class) \w+.*:\s*(#.*)?$|^from [\w.]+ import |^if __name__/m],
  ["diff", /^(diff --git |@@ -\d+)/m],
  ["C++", /#include\s*<\w+>|\bstd::|\btemplate\s*</],
  ["Objective-C", /^\s*(#import|@interface|@implementation)\b/m],
  ["C", /^#include\s*[<"][\w/.]+\.h[>"]/m],
  ["Java", /\bpublic static void main|\bSystem\.out\.|^import (static )?javax?\./m],
  ["C#", /^using [\w.]+;|\bConsole\.(Write|Read)|^namespace [\w.]+\s*[;{]?\s*$/m],
  ["Go", /^package \w+\s*$|^func (\(\w+ \*?\w+\) )?\w+\(/m],
  ["Rust", /\bfn \w+(<.*>)?\(|\blet mut |\bprintln!\(|^use (std|crate)::/m],
  ["Swift", /^import (SwiftUI|UIKit|Foundation)\b|\bfunc \w+\(.*\).*\{\s*$/m],
  ["Kotlin", /^\s*((suspend|private|override) )*fun \w+\(|^data class /m],
  ["Python", /^import [\w.]+( as \w+)?\s*$|^\s*for \w+ in .+:\s*$/m],
  ["SQL", /^\s*(select\b[\s\S]+?\bfrom|insert into|create (table|view|index)|update \w+\s+set|delete from|alter table)\b/im],
  ["TypeScript", /^\s*(export )?(interface|enum|type) \w+.*[{=]|[)\w]\??: (string|number|boolean|void|Promise<)/m],
  ["JavaScript", /\bconst [\w{[].*=|\bconsole\.\w+\(|\brequire\(["']|\bfunction\s*\w*\(.*\)\s*\{|^(import|export) .*(from ["']|default|const|function)|^\s*(let|var) \w+ = .*;\s*$/m],
]

const CODE_LINE =
  /[;{}]\s*$|\s:?=\s|^\s*(import|from|def|class|return|if|for|const|let|var|function|export|echo)\b.*[:;({"'=]|^\s*(- )?[\w-]+:(\s|$)/

function codeShare(text: string): number {
  const lines = text.split("\n").filter((line) => line.trim())
  return lines.filter((line) => CODE_LINE.test(line)).length / (lines.length || 1)
}

/** highlight.js rates Markdown poorly, and "# comment" or "- item" alone also fits Shell and YAML. */
function isMarkdown(text: string): boolean {
  const outsideFences = text.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, "")
  const has = (pattern: RegExp) => pattern.test(outsideFences)
  const score =
    (outsideFences !== text ? 2 : 0) +
    (has(/\[[^\]\n]+\]\([^)\n]+\)/) ? 2 : 0) +
    (has(/^\|?\s*:?-{3,}:?\s*\|/m) ? 2 : 0) +
    (has(/^# \S/m) ? 1 : 0) +
    (has(/^#{2,6} \S/m) ? 1 : 0) +
    (has(/^\s*([-*+]|\d+\.) \S/m) ? 1 : 0) +
    (has(/^> \S/m) ? 1 : 0) +
    (has(/\*\*[^*\n]+\*\*/) ? 1 : 0)
  return score >= 2 && codeShare(outsideFences) <= MARKDOWN_MAX_CODE
}

const WITH_TAGS: Record<string, string> = { JavaScript: "JSX", TypeScript: "TSX" }
const hasTags = (text: string) => /<\/[A-Za-z][\w.]*>|<[A-Z]\w*[^<>]*\/>|<>/.test(text)

function isJson(text: string): boolean {
  if (!/^\s*[{[]/.test(text)) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** Returns the editor's name for the language, or undefined if there is no clear match. */
export function detectLanguage(text: string): string | undefined {
  if (isJson(text)) return "JSON"
  const sample = text.slice(0, SAMPLE_LENGTH)
  if (isMarkdown(sample)) return "Markdown"

  const clear = CLEAR_SIGNS.find(([, sign]) => sign.test(sample))?.[0]
  const isHtml = /^\s*<(!doctype html|html|head|body|div|p|span|script|style|ul|a|section|h[1-6])\b/i.test(sample)
  if (isHtml) return "HTML"
  if (clear) return hasTags(sample) ? (WITH_TAGS[clear] ?? clear) : clear

  // Ordinary notes and logs also score well in some languages.
  if (codeShare(sample) < MIN_CODE) return undefined
  const { language, relevance } = hljs.highlightAuto(sample, Object.keys(EDITOR_NAMES))
  return language && relevance >= MIN_RELEVANCE ? EDITOR_NAMES[language] : undefined
}
