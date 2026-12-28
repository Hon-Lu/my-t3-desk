# My T3 Desk

A personal [T3 Code](https://github.com/pingdotgg/t3code) workspace for Claude and Codex.

The custom frontend keeps the light and dark themes, inline attachments, HTML preview colors, usage limits and context in the composer, the right-side tab close button and the quit confirmation. T3 owns the sidebar, native skill menu and panel surfaces.

## Try Home on T3 Code Beta 0.1.17

This branch adapts Theo's [unmerged Home design](https://github.com/pingdotgg/t3code/pull/15975) at [b5d05a6](https://github.com/pingdotgg/t3code/commit/b5d05a6ebf3c0b99a097f2a197983cb1203669c6) to the custom frontend. The original server and Electron application stay installed. See [the upstream license](src/theo/NOTICE).

1. Home stays in the sidebar. When there are no Homes, Desk sets up **Home** in `~/.t3/home` once the local server and a model are available. Setup creates a full-access T3 thread without sending a message or changing the open chat. Existing Homes are kept. In **Settings → Home**, use **+ New Home** to choose a name and folder. New Homes use T3’s new chat model settings, including project overrides and quota fallback. Change the model in the chat composer. The folder anchors instructions and memory. Home can launch work in any project your local server allows.
2. Click a Home in the sidebar to open it. Hover or focus its row to open its settings without switching chats. The **Open Home** command and **Ctrl+Shift+0** return to the last selected Home. Ask Home to launch work in a named project and follow the thread link to work there directly.
3. Leave T3 running to receive reports. Each Home watches the ordinary threads it launches through T3 with a first message. Completion, failure, questions and approval requests can wake that Home and use quota. **Watch with Home** and **Stop watching with Home** in the command palette control existing threads. **Watch all threads** also includes work launched by other Homes.
4. In **Settings → Home**, write **Home instructions** with your own Markdown headings and lists. Preview the result or switch to the full, read-only `AGENTS.md` source. Use **Save** or **Ctrl+S**. Each Home keeps its own unsaved draft in this window until reload. Desk refreshes only the marked rules at startup and on opening the editor. Claude reads the same file via `@AGENTS.md` in `CLAUDE.md`. For existing files, approve appending the missing rules. If another editor changes the file, copy your draft before reloading. **Shared skills** lets you choose projects for Claude and Codex. Select **Sync skills** to link their skills into the Home folder, then use `$` in the composer.
5. Open the right panel in Home for **Tasks** and **Memory**. In **Settings → Home → Organize tasks automatically**, new Homes default to **Follow Home**. It follows the Home conversation’s provider using GPT-6 Luna for Codex or Claude Haiku 5.5 for Claude, both at low effort. Choose **Claude** or **Codex** to fix the provider, or **Off** to track manually with **+**. It runs after each finished turn, including turns started by a watch report, a subagent or background work. Organization sends new Home conversation excerpts, the few turns before them and recent task summaries through the default local CLI account, which can differ from the chat account and uses additional quota. If the lightweight model is unavailable, organization pauses. Only you can accept work. Switching this setting does not change thread monitoring.
6. Open **Memory → Sources → Manage** or **Settings → Home → Memory sources**. Each Home shows its own memory, linked and discovered folders, and local projects launched by that Home through T3. Select other local T3 projects manually. Unchecking a source keeps it hidden across launches, even after a restart. The selection applies to both providers in this Home. Claude and Codex keep their native memory files. Skill sharing and watching other chats leave these choices alone.
7. **Start fresh** keeps the folder, tasks, memory sources, model and watches. Keep at least one available Home. Once you have another, **Remove Home** can remove any Home, including the original. Clear queued messages first. Removal stops the current Home run and keeps chats, files and shared skill links. Unused empty chats move to **Settled**. To unlink skills, deselect the projects and sync before removal.

Home settings and watches live in this desktop frontend's local storage, scoped by environment and Home. Reports use normal T3 turns. The renderer observes live thread changes and verifies launch ownership from the first message. Work completed while the frontend is closed, offline or reloading can be missed. A launch without a verifiable initial message needs manual watching. This version uses native linked environments and the installed server's tools. It does not add Fleet permissions, automatic approval on your behalf, server-side watch commands or notification suppression. Native notifications may still arrive.

## Home work history

Each Home stores its tasks in `~/.t3/my-t3-frontend/home-work/<environment>/<project>.sqlite`. Opening Home or saving a change uses a short-lived local helper through the desktop terminal permission. The helper does not add a server, an agent tool or a model call. The first load copies earlier Home cards and recent classification receipts from this profile once. The old browser records remain intact. To back up current tasks, close T3 first and copy the database. Keep the same environment and project IDs on restore.

A card is one thing to deliver or decide. Click any row to open it in the panel. Only the links inside leave Home. **Source** is the chat where the work began and **Working chats** lists the threads and subagents doing it, linked environments included. A watched chat that belongs to a card is shown there instead of in its own row. One without a card is marked **New** and shows its latest request and reply, read when you open it. Cards from an older Desk link a chat only if a saved reply points to exactly one.

- **Needs you**: work cannot continue until you answer, or a chat needs approval, has a question, failed or hit a limit.
- **Working**: a linked chat or subagent is running and nothing needs you.
- **Idle**: neither. The work may or may not be done. Read it and accept it, or continue.
- **Later** and **Completed** change only when you choose so. If a chat below such a card needs you, it returns as its own row.

The organizer decides only whether a card needs your answer and cites the lines it relies on. Running states come live from T3 and are never saved. Reports are data. They can update a card from Home's reviewed reply, never as your words or your acceptance. Each organized turn ends as updated, nothing to record or failed, and the panel shows the last result.

Cards keep up to ten recent excerpts. Accepted work leaves the daily list after 30 days. **Archived tasks** searches older cards on demand, 30 at a time. Manual decisions take precedence over late classification results.

### Ask Home to record a task

Ask Home to add a card or change an open card by number. This also works with automatic organization **Off**. Only you can accept a card. Paused and accepted cards cannot be edited by Home. Open the Home once after updating Desk so its managed instructions and local task list are current.

The built-in instructions point to a local command. During a live user request Home runs it from its own folder, choosing `update` or `needs-user` and supplying the title or quoted `"#number"`, the exact user request and an optional note (required for `needs-user`). The earlier `review`, `discussion` and `decision` still work. The command checks the current T3 thread, folder, active run and user text. It cannot select a different Home or attach to a previous turn. A title matching one open card reuses it.

For multiple goals, Home quotes a distinct, non-overlapping part of the request for each explicit card. A successful edit and the matching text are recorded together. The panel refreshes at the end of the turn. Fully covered turns skip the organizer, while remaining requests and later messages are eligible for normal classification. A failed command leaves the request eligible. No background service, new MCP server or per-turn model check is required.

### Move a previous Desk Agent into Home

Use the same computer, local user, Desktop profile and project folder. Save drafts and finish syncing the original Agent before switching builds. Install this version, keep Desktop open and run the preview, then apply with the intended absolute path.

```powershell
node scripts/migrate-agent.cjs --home "C:/Project"
node scripts/migrate-agent.cjs --home "C:/Project" --apply
```

The second command briefly reloads the custom frontend. It verifies the saved Agent and live project, reuses an existing Home or creates one in place, and checks the task database before importing. A new Home uses the project's model defaults and inherits the Agent's name and discovery exclusions. Existing Home settings win on a repeat run. Original chats stay where they are. The same project retains tracked folders, skill links and provider-native memory. Backups of the original entry page and instruction files go under `home-work/before-adoption-<id>/`. A nonempty import into an existing database makes an additional snapshot next to it.

Only new identities are copied. Accepted cards stay completed, other tracked cards start in **Later**, and stopped cards stay out. A repeated import never overwrites a manual change. This is a snapshot, with no continuing synchronization. Check the printed totals, backup paths and any shared skill warning. The migration stops on a pending legacy sync or mismatched identity. For a task-only import into a registered Home use `node scripts/import-home-work.cjs --help` and reload Desktop after applying.

## Windows setup

1. Open T3 Code Desktop once and install [Node.js](https://nodejs.org/) 22.13 or later.
2. Clone this repo and run `npm run build` from its root.
3. In T3 Code, press `Alt`, choose **View → Use Custom Frontend…**, select `dist`, then click **Trust and Use**.

Rebuild after updating T3 Code. Run `npm test` to check the composer and settings. With Desktop installed, the suite also builds an isolated copy and checks the shipped ChatView. On other machines, set `MY_T3_TEST_CLIENT` to an unpacked T3 web client to run that check.
