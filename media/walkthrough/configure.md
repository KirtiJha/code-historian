# Configure Your Provider

Code Historian works **out of the box** with built-in, zero-configuration
embeddings — no API key, no downloads, no local server. You can start searching
your history immediately.

For higher-quality semantic search you can switch to a stronger provider:

- **Ollama** (local, free): install [Ollama](https://ollama.ai) and pull an
  embedding model such as `nomic-embed-text`.
- **HuggingFace** (free tier): add an API token from
  [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens).
- **OpenAI** (paid): add your API key.

Open **Settings** (`Cmd/Ctrl + ,`) and search for "Code Historian", or use the
gear icon in the Code Historian sidebar.

> 🔒 API keys are stored in VS Code's encrypted Secret Storage, never in plaintext settings.
