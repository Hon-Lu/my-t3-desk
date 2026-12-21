# My T3 Desk

A personal [T3 Code](https://github.com/pingdotgg/t3code) workspace for Claude and Codex.

![My T3 Desk shows three rounds of work and two subagents on a free shipping task, with Agents on the left and Memory on the right.](preview.png)

- **Agents** — Link several projects to one agent and open separate chats for different tasks.
- **Tasks** — Check replies and requests in Inbox, follow live work in Working, and accept a task to close it. Additional work starts a new task.
- **Memory** — Browse changes by project and cite a memory with `@`. Claude and Codex keep separate memories.
- **Chat** — Codex-style light and dark themes, inline attachments, and context and usage limits in the composer.

In **Agent settings → Linked projects**, repositories that T3 discovers under the home folder appear as **Auto**. New discoveries are included by default. Uncheck one and save to exclude that path from this agent’s Memory panel and memory lookups. This leaves T3’s workspace and file access unchanged.

## Use a linked project's skills

1. Open **Agent settings → Linked projects** on a saved local Windows agent. Link a project on the left, then check **Claude**, **Codex** or both on the same row to share its skills. Sharing starts off. Only enable projects you trust.
2. Choose **Save changes**. A one-shot Node helper creates Windows junctions for each skill folder in the agent home and refreshes T3's catalog. It reads `.claude/skills` for Claude and `.codex/skills` and `.agents/skills` for Codex. In a Git checkout, generated paths go in the local Git exclude file.
3. Type `$` in a home chat and select **skill · project**. Claude supports one shared command per message. Starting a new chat with a shared skill uses the selection for the title. Normal messages retain T3's title behavior.

The chat keeps its working directory. All chats and other tools using this home can see the linked skills, and skill descriptions can take up context. Changes to existing files are shared directly. Reopen **Agent settings** and save to refresh after adding, renaming or deleting skill folders. Clear a checkbox or unlink the project and save to remove Desk's links. Original files, existing conversation history (including any paths in native references) and independently installed skills stay in place.

## Windows setup

1. Open T3 Code Desktop once and install [Node.js](https://nodejs.org/) 22.13 or later.
2. Clone this repo and run `npm run build` from its root.
3. In T3 Code, press `Alt`, choose **View → Use Custom Frontend…**, select `dist`, then click **Trust and Use**.

The build also installs a local MCP server. Main Agent chats with Claude and Codex can track tasks and look up native memories by default. If the tools are unavailable, you can still use both panels manually. Rebuild after updating T3 Code.

Run `npm test` to check the composer and settings. With Desktop installed, the suite also builds an isolated copy and checks the shipped ChatView. On other machines, set `MY_T3_TEST_CLIENT` to an unpacked T3 web client to run that check.
