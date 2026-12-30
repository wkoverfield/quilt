# Bundled grammars

`tree-sitter-c.wasm` is the unmodified file from the npm package
`tree-sitter-c@0.24.1` (MIT, see `tree-sitter-c.LICENSE`).
`@vscode/tree-sitter-wasm`, which provides the other grammars, has no C grammar.

`web-tree-sitter` 0.26 and later only loads grammars built with a `dylink.0`
section. A grammar that fails to load disables symbol parsing for every language,
and Quilt falls back to whole-file claims.
