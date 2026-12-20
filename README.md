# My T3 Desk

A personal [T3 Code](https://github.com/pingdotgg/t3code) workspace for Claude and Codex.

![My T3 Desk with two agents, a checkout fix, and project memories](preview.png)

- **Agents** — Link several projects to one agent and open separate chats for different tasks.
- **Tasks** — Check replies and requests in Inbox, follow live work in Working, and accept a task to close it. Additional work starts a new task.
- **Memory** — Browse changes by project and cite a memory with `@`. Claude and Codex keep separate memories.
- **Chat** — Codex-style light and dark themes, inline attachments, and context and usage limits in the composer.

In **Agent settings → Linked projects**, repositories that T3 discovers under the home folder appear as **Auto**. New discoveries are included by default. Uncheck one and save to exclude that path from this agent’s Memory panel and memory lookups. This leaves T3’s workspace and file access unchanged.

## Windows setup

1. Open T3 Code Desktop once and install [Node.js](https://nodejs.org/) 22.13 or later.
2. Clone this repo and run `npm run build` from its root.
3. In T3 Code, press `Alt`, choose **View → Use Custom Frontend…**, select `dist`, then click **Trust and Use**.

The build also installs a local MCP server. Main Agent chats with Claude and Codex can track tasks and look up native memories by default. If the tools are unavailable, you can still use both panels manually. Rebuild after updating T3 Code.
