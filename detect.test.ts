import assert from "node:assert/strict"
import { test } from "node:test"
import { languages } from "@codemirror/language-data"
import { detectLanguage } from "./detect.ts"

const SAMPLES: [expected: string, code: string][] = [
  ["Python", `import os\n\n# list the files\ndef main():\n    for name in os.listdir("."):\n        print(name)\n\nif __name__ == "__main__":\n    main()`],
  ["JavaScript", `const items = [1, 2, 3]\n\nfunction total(list) {\n  return list.reduce((sum, n) => sum + n, 0)\n}\n\nconsole.log(total(items))`],
  ["TypeScript", `interface User {\n  id: number\n  name: string\n}\n\nexport const greet = (user: User): string => {\n  return "hi " + user.name\n}`],
  ["JSX", `import { useState } from "react"\n\nexport function Counter() {\n  const [count, setCount] = useState(0)\n  return <button onClick={() => setCount(count + 1)}>{count}</button>\n}`],
  ["Java", `public class Main {\n  public static void main(String[] args) {\n    String name = "world";\n    System.out.println("Hello " + name);\n  }\n}`],
  ["C++", `#include <iostream>\n#include <vector>\n\nint main() {\n  std::vector<int> v = {1, 2, 3};\n  for (auto x : v) std::cout << x << std::endl;\n  return 0;\n}`],
  ["C", `#include <stdio.h>\n#include <stdlib.h>\n\nint main(void) {\n  char *p = malloc(10);\n  printf("%p\\n", p);\n  free(p);\n  return 0;\n}`],
  ["Go", `package main\n\nimport "fmt"\n\nfunc main() {\n\tnames := []string{"a", "b"}\n\tfor _, n := range names {\n\t\tfmt.Println(n)\n\t}\n}`],
  ["Rust", `fn main() {\n    let mut v: Vec<i32> = Vec::new();\n    v.push(1);\n    match v.get(0) {\n        Some(x) => println!("{}", x),\n        None => {}\n    }\n}`],
  ["SQL", `SELECT u.id, u.name, COUNT(o.id) AS orders\nFROM users u\nLEFT JOIN orders o ON o.user_id = u.id\nWHERE u.active = 1\nGROUP BY u.id, u.name\nORDER BY orders DESC;`],
  ["HTML", `<!doctype html>\n<html>\n  <body>\n    <h1>Hi</h1>\n    <p class="x">Text</p>\n  </body>\n</html>`],
  ["CSS", `body {\n  margin: 0;\n  color: #333;\n}\n\n.card:hover {\n  padding: 10px;\n}`],
  ["JSON", `{\n  "name": "x",\n  "list": [1, 2],\n  "nested": {\n    "a": null\n  }\n}`],
  ["YAML", `# deploy settings\nname: build\non:\n  push:\n    branches:\n      - main\n      - dev\njobs:\n  test:\n    runs-on: ubuntu-latest`],
  ["Shell", `#!/bin/bash\n# back up the folder\nset -e\nfor f in *.txt; do\n  echo "$f"\n  cp "$f" /backup/\ndone`],
  ["PHP", `<?php\n$name = "world";\nfunction hi($n) {\n  return "hi " . $n;\n}\necho hi($name);`],
  // Less tidy pieces, as people really paste them
  ["JavaScript", `app.get("/users/:id", async (req, res) => {\n  const user = await db.find(req.params.id)\n  if (!user) return res.status(404).end()\n  res.json(user)\n})`],
  ["JavaScript", `var total = 0;\nfor (var i = 0; i < 10; i++) {\n  total += i;\n}\nalert(total);`],
  ["TSX", `type Props = { title: string }\n\nexport default function Card({ title }: Props) {\n  return (\n    <div className="card">{title}</div>\n  )\n}`],
  ["Python", `import pandas as pd\n\ndf = pd.read_csv("data.csv")\ndf = df[df["age"] > 30]\nfor name in df["name"]:\n    print(name.upper())\nprint(len(df))`],
  ["Java", `import java.util.List;\n\npublic class Cart {\n  private final List<String> items;\n  public int size() { return items.size(); }\n}`],
  ["C#", `using System;\n\nnamespace Demo\n{\n  class Program {\n    static void Main() { Console.WriteLine("hi"); }\n  }\n}`],
  ["Kotlin", `data class User(val name: String, val age: Int)\n\nfun main() {\n    val u = User("Ann", 30)\n    println(u.name)\n}`],
  ["Swift", `import SwiftUI\n\nstruct ContentView: View {\n    var body: some View {\n        Text("Hello")\n    }\n}`],
  ["Ruby", `class Dog\n  attr_reader :name\n  def initialize(name)\n    @name = name\n  end\nend\nputs Dog.new("Rex").name`],
  ["Lua", `local t = {}\nfor i = 1, 10 do\n  t[i] = i * 2\nend\nlocal function show(x)\n  print(x)\nend\nshow(t[1])`],
  ["SCSS", `$main: #333;\n\n.card {\n  color: $main;\n  &:hover { color: darken($main, 10%); }\n  .title { @include big; }\n}`],
  ["diff", `diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2`],
  ["YAML", `version: "3"\nservices:\n  web:\n    image: nginx\n    ports:\n      - "80:80"\n    # comment\n    restart: always`],
  ["SQL", `create table users (\n  id integer primary key,\n  name text not null,\n  created_at timestamp\n);`],
  ["HTML", `<div class="box">\n  <h2>Title</h2>\n  <script>const a = 1</script>\n  <ul>\n    <li>One</li>\n  </ul>\n</div>`],
  ["Markdown", `# Using the API\n\n1. Get a key\n2. Call the API like this:\n\n\`\`\`js\nconst x = await fetch("/api")\nconsole.log(x)\n\`\`\`\n\n> Keep the key secret.`],
  ["Markdown", `# Title\n\nSome words about the project.\n\n## Install\n\nRun the installer and follow the steps.`],
  ["Markdown", `## Shopping\n\n- milk\n- eggs\n- bread\n\nGet these **today**.`],
  ["Markdown", "How to run it:\n\n```bash\nnpm install\nnpm start\n```\n\nThen open the page."],
  ["Markdown", `| Name | Age |\n|---|---|\n| Ann | 30 |\n| Bob | 25 |\n\nSee [the docs](https://example.com).`],
]

for (const [expected, code] of SAMPLES) {
  test(`recognises ${expected}: ${code.slice(0, 30).split("\n")[0]}`, () => {
    assert.equal(detectLanguage(code), expected)
    assert.ok(languages.some(({ name }) => name === expected), "the editor must know this name")
  })
}

test("comments and lists in code are not mistaken for Markdown", () => {
  const python = "# setup\n## paths\nroot = '/tmp'\nname = 'x'\n# - first\nprint(root, name)\nfor i in range(3):\n    print(i)"
  assert.notEqual(detectLanguage(python), "Markdown")
})

test("plain writing is left alone", () => {
  assert.equal(detectLanguage("Dear team,\n\nPlease select a date from the list (see below).\nLet me know if that works for you: Monday, Tuesday.\nThe class starts at 9.\nFor questions, write to me."), undefined)
  assert.equal(detectLanguage("Meeting notes\nWe talked about the new plan and who will do it.\nAnn will return the keys by next week.\nIf it rains, we do not go.\nThis is not final, and no one should share it.\nEnd of notes"), undefined)
  assert.equal(detectLanguage("10:01 server started\n10:02 user logged in\n10:03 error: file not found\n10:04 retry in 5 seconds\n10:05 done"), undefined)
  assert.equal(detectLanguage("Hello Ann\n\nWe meet at noon.\nBring the papers.\nThanks\nBob"), undefined)
})
