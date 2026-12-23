# My T3 Desk

A personal [T3 Code](https://github.com/pingdotgg/t3code) workspace for Claude and Codex.

![My T3 Desk shows three rounds of work and two subagents on a free shipping task, with Agents on the left and Memory on the right.](preview.png)

- **Home Agent** — Keep a standing identity, switch between independent chats, delegate work and check replies across linked projects.
- **Tasks** — Check replies and requests in Inbox, follow live work in Working, and accept a task to close it. Additional work starts a new task.
- **Memory** — Browse changes by project and cite a memory with `@`. Claude and Codex keep separate memories.
- **Chat** — Codex-style light and dark themes, inline attachments, and context and usage limits in the composer.

## Work from Home Agent

Choose **New Home Agent** in the sidebar. Choose a separate Home folder per trust boundary, enter standing instructions and link local T3 projects. Press `Ctrl+Alt+H` from any project to return to the main conversation or `Ctrl+Alt+Shift+H` for a new topic. Choose a Home if several exist. Use the back arrow to return to your project. The chat menu offers **Make main**, **Close main chat** and **Archive**. Find older chats under **Closed chats** or **Archived chats…**. Work and rules belong to the Home, so they survive these actions. Open **Tasks** from the Home chat.

New Homes require explicit selection of **Auto** repositories in **Home Agent settings → Linked projects**, including later discoveries. Existing Agents keep their IDs, chats, native links, memory discovery policy and exclusions. Their Auto repositories retain memory access according to that policy. To allow dispatch to them, review the selected projects and opt into the new policy in settings. New discoveries then stay excluded until selected. Unlinking hides that project's Home records and stops new dispatch to it. Relink the original T3 project and path to see them again. Existing chats and local history remain on disk. T3 controls file and terminal access separately.

Ask naturally. For example, “Which linked conversations need my approval?” or “Continue this idle review in its original thread with the same model.” Ask for a summary or a small fix here when you don't need a new conversation. Both new and existing Homes expose `home_inspect`, `home_propose` and `home_manage` to eligible local Claude and Codex sessions. An existing session may need a new topic to refresh its tools. Ordinary questions require no desk scan, job or extra model call.

Open **Tasks** to see drafts, approvals, recent replies and the running version of a rule. Expand a row for delivery history, the source thread, a long report, precise permissions or retry controls. “Unverified” means the run omitted the actual model. For an uncertain submission, check the original thread before confirming that nothing started. Accept a reply yourself.

### Pick the simplest way to run

- One-off work can use a new thread or continue an idle root thread with its current provider, model and approval mode. Ask to interrupt a specific run or archive an idle thread. A native **PR Watch** requires a PR already linked by T3. Stop it in T3 before revoking access. T3 checks its own wake conditions without asking Home at every wake.
- Fixed prompts on the same provider can use **Scheduled Tasks**. Give a future ISO timestamp with UTC offset, an interval or a server-local daily time and optional weekdays. A native run started manually outside Home bypasses Home's timer gate. Use the button in Tasks to recheck permissions.
- Enable **Settings → Labs → Workflows** on the local T3 server for conditions, project skills, a different provider or a program-only report. For example, “Run our existing locale check every weekday at 09:30. Only if keys are missing, show me the batch and ask before Claude drafts translations.” Or try “Read the local approvals export every 15 minutes. Report new pending entries here without a model.” Home can inspect project resources and consult the installed, version-matched Skillshare `t3-workflows` guide on demand. This neither installs the skill globally nor exposes it in a provider's `$` menu. When it is unavailable, Home uses its own smaller contract.

Review the target, interval, inputs, permissions, model and exact project skill. **Test** checks the proposal and supplied sample output without dispatch or checkpoint changes. It never executes a proposed reader. For custom code, expand the full source and trust only code you understand. Enabling saves a generated TypeScript module that T3 loads during validation. Trusted readers run separately in Node with the server user's file and network permissions, a filtered environment, bounded output and a 30-second limit. This offers no security sandbox. Test unfamiliar programs in a separate disposable environment first. Keep credentials out of code, chat, samples and results.

A reader is an `async function read({cwd, cursor, sample})` returning `{cursor, events: [{key, text}]}`. At runtime, `sample` contains the optional project JSON file. The sample supplied in a proposal is synthetic output for validation. Use stable event keys and a stable data source. File paths identify JSON imports. For other readers set `sourceId` or keep the reader name stable. A workflow edit makes a separate draft. The approved version keeps working until you explicitly replace it. Finish or dismiss pending approvals first. A replacement continues the latest checkpoint for the same source. Dismissing a draft leaves its parent intact. Changing sources keeps their checkpoints separate. Pause suspends new reads. Disable withdraws the rule and retires its generated definition after active work drains. Keep the client connected for cancellation and cleanup. Review active runs, changed files or permissions in T3 before retrying.

### Background providers

Background delivery requires a verified first-party account and matching local CLI, instance, model, permissions and project catalog. If ordinary chat works but preflight fails, use an independent T3 provider instance with a clean home directory and its own sign-in. Select the official native executable with an absolute path when the default is a wrapper. Do not copy credentials. Unidentified API keys, custom endpoints, profile overrides and unverifiable tool policies fail closed for background work.

For external input, disable browser and device access and external MCP servers, hooks, plugins and pre-approved tools for the isolated environment. Keep the project and parent folders trusted. For Codex, require disabled web search, apps and plugins and an empty or disabled MCP configuration. For Claude, set the instance's only environment entry to `ENABLE_CLAUDEAI_MCP_SERVERS=false` (plain text, non-sensitive) or set it for the T3 server process and fully restart T3. A separate clean Claude home avoids changing personal settings. Unrecognized managed settings or extra skills may prevent delivery. Both providers use `approval-required`. T3 maps this to Codex read-only and Claude default permissions. Verification cannot lock a provider's configuration after handoff. Check approval requests in the original thread.

## Review a GitLab merge request

> When I become a reviewer on gitlab.example.com/team/shop, use Claude and the shop-review skill in my Shop project to check missing tests. Start with new assignments and return the findings here.

1. Enable T3 Workflows and choose a verified background provider and one of its models. Add the skill in the target project under `.claude/skills` or `.codex/skills` / `.agents/skills` as appropriate. Dispatch checks the exact enabled file and catalog path. Sharing a command into Home is optional.
2. In the rule preview verify the HTTPS instance root (including any self-hosted prefix), repository and connection name. Open **Connection**. Enter a personal `read_api` token only in the local Windows prompt and use **Save with Windows** for current-user DPAPI storage. Alternatively set the exact environment variable displayed for that name and URL, fully restart T3 including its backend, then choose **Use variable**. Environment variables may be inherited by other processes. Never put secrets in chat. Existing unambiguous connections still work. Use a new name for a different server.
3. Choose **Test** to check the provider, project, skill, GitLab identity and matching assignments without dispatching. It checks the first matching diff if one exists. **Enable** starts monitoring. By default the first successful scan establishes a baseline. Ask to include current reviews if needed. If initial setup fails, choose **Start fresh** or **Include current**. **Check now** polls immediately. **Resume** also checks still-active assignments from the pause.
4. Initial reviewer assignment on creation and later additions count. Being the assignee, a normal update or a re-review request alone does not. Removal followed by assignment can trigger again. Polling cannot recover an assignment already removed before observation. On older GitLab servers without membership timestamps it must see a removal to detect reassignment.

This optional adapter reads GitLab over GET only and skips your own and bot-authored merge requests. It passes limited, untrusted patch data to the chosen model, which may be hosted externally. Follow your organization's data policy. Approval mode and the background checks above still apply. Results stay local. Home neither posts nor approves the MR. Use trusted projects and skills.

## Use a linked project's skills

1. Open **Home Agent settings → Linked projects** on a saved local Windows agent. Link a project on the left, then check **Claude**, **Codex** or both on the same row to share its skills. Sharing starts off. Only enable projects you trust.
2. Choose **Save changes**. A one-shot Node helper creates Windows junctions for each skill folder in the agent home and refreshes T3's catalog. It reads `.claude/skills` for Claude and `.codex/skills` and `.agents/skills` for Codex. In a Git checkout, generated paths go in the local Git exclude file.
3. Type `$` in a home chat and select **skill · project**. Claude supports one shared command per message. Starting a new chat with a shared skill uses the selection for the title. Normal messages retain T3's title behavior.

The chat keeps its working directory. All chats and other tools using this home can see the linked skills, and skill descriptions can take up context. Changes to existing files are shared directly. Reopen **Home Agent settings** and save to refresh after adding, renaming or deleting skill folders. Clear a checkbox or unlink the project and save to remove Desk's links. Original files, existing conversation history (including any paths in native references) and independently installed skills stay in place.

## Windows setup

1. Open T3 Code Desktop once and install [Node.js](https://nodejs.org/) 22.13 or later.
2. Clone this repo and run `npm run build` from its root.
3. In T3 Code, press `Alt`, choose **View → Use Custom Frontend…**, select `dist`, then click **Trust and Use**.

The build installs the local MCP server and Node helpers under `<T3CODE_HOME>/my-t3-frontend/runtime`. Rebuild after updating T3 Code. This integration targets the installed Windows T3 0.1.17 client and server. Project, terminal and tool access are needed to preview, publish and reconcile changes. Scheduled Tasks and Workflows execute on T3 Server while it runs, including when the page is disconnected. Closing the last Desktop window can also shut down the server. A stopped server runs nothing. Reconnect to the same Home to recover state. No Orca, webhook or separate background service is required.

**Upgrade and recovery.** Stop T3 and back up its data and settings, frontend, `my-t3-frontend` and Home folders including `AGENTS.md` and `.my-t3-agents`. Each Home keeps its own `my-t3-frontend/home/<environment>/<agent>/home.sqlite`. The upgrade pauses v1 proposals for review, retaining cursors and observing submitted turns. Unsent work needs explicit review. Test and publish only the versions you want. Never run two frontend versions against the same data. To roll back, disable Home rules, wait for cancellation and cleanup, stop native watches, inspect open runs, then restore the matching frontend and runtime or choose T3's built-in frontend. Retain the journal and backup. A frontend switch alone leaves native schedules in place. Fully restart T3 after changing inherited environment variables or switching deployments.

Run `npm test` for the Home, GitLab, composer, navigation and settings regressions. With Desktop installed, the suite also builds an isolated copy and checks the shipped ChatView. On other machines, set `MY_T3_TEST_CLIENT` to an unpacked T3 web client to run that check.
