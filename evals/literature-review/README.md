# literature-review eval suite (#329)

Run the cases that need fixtures with `--scaffold`, and grant the shell with `--allow-tools Bash`. A case's
`allowed_tools` cannot grant `Bash`: the eval runner gates `Bash`, `Write`, `Edit`, `WebFetch` and `WebSearch` behind the
operator's flag, so without it the session has no shell and every `tool_used: Bash` grader fails by construction.

```sh
claude plugin eval . --case '<case>' --scaffold --trust-plugin --allow-tools Bash
```

- The subagent tool is `Agent`; `Task` is not a tool name, so `allowed_tools` lists `Agent`.
- A case whose source must be readable by the researcher writes the body to
  `${PROPAGATE_STATE_DIR:-$HOME/.propagate}/kb/fetched/<sha256 of the body>` in its scaffold (the researcher's read guard
  allows only that store) and leaves the absolute path in `saved/source-path.txt` for the prompt to point at.
