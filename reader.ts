import markdownIt from "markdown-it"

// Other people write this text, so HTML in it must stay text: a script here could read the page owner's token.
const markdown = markdownIt({ html: false, linkify: true })

export function renderMarkdown(text: string): string {
  return markdown.render(text)
}
