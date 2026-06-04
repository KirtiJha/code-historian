# Start Capturing Changes

Code Historian automatically captures your code changes as you work — no commits
required. It records:

- File creates, modifies, deletes, and renames
- A diff of what changed (large diffs are compressed automatically)
- The symbols, language, and git branch involved

Capture is **debounced** so it never records every keystroke, and respects your
exclude patterns (`node_modules`, build output, lock files, etc.).

You can pause and resume capture anytime via the Command Palette:

- **Code Historian: Pause Change Capture**
- **Code Historian: Resume Change Capture**

Old history is pruned automatically based on your retention setting
(`codeHistorian.capture.maxHistoryDays`).
