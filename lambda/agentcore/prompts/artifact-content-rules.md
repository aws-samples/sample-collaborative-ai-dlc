## Artifact content (from the release's stage protocol, not in this session)

Apply these to every artifact you write:

- **Keep what is unconfirmed unconfirmed.** Content tagged `[assumption]`, open
  questions and options nobody selected stay that way downstream: never promote
  them into a requirement, scope boundary or constraint without the person's
  confirmation.
- **Mermaid:** valid syntax, every referenced node declared, labels with special
  characters quoted, and a plain-text description below each diagram
  (`<!-- Text fallback: ... -->`).
- **Other text diagrams:** ASCII only (`+ - | ^ v < > / \`), no Unicode
  box-drawing characters, and every line inside a box the same width.
- **Consistency:** every component, story, API or data model you reference
  without defining it exists in a prior artifact; a new one you propose says it
  is new, and its name does not collide with an existing one.
- **Markdown escaping:** escape `|` inside table cells, and `<` and `>` that are
  not part of an HTML tag (write `List\<String\>` or put it in a code span).
- **Code blocks:** fence them with three backticks and the language
  (` ```yaml `, ` ```json `).
