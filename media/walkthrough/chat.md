# Chat with Your History

Use `@historian` in the VS Code Chat view to explore your code history
conversationally. Open Chat (`Cmd/Ctrl + Shift + I`) and try:

```
@historian what changes did I make to the database layer?
@historian /timeline src/services/search.ts
@historian /restore the version of parseConfig from yesterday
```

Available commands: `/search`, `/restore`, `/compare`, `/explain`,
`/timeline`, `/similar`, `/patterns`.

Chat answers are powered by the LLM you configure in Settings (Ollama, OpenAI,
Anthropic, or Google). Retrieved history is treated as untrusted data, so
content inside your files can't hijack the assistant's instructions.
