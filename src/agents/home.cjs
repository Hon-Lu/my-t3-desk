"use strict";

const text = (tag, value, cls = "") => {
  const node = document.createElement(tag);
  node.className = cls;
  if (value != null) node.textContent = value;
  return node;
};
const date = time => time && Number.isFinite(new Date(time).getTime()) ?
  new Date(time).toLocaleString(document.documentElement?.lang || undefined,
    { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
const running = item => ["queued", "starting", "running", "stopping"].includes(item.state);
const awaiting = item => !item.revoked && ["starting", "running", "waiting"].includes(item.state) &&
  (item.needs || item.question);
const attention = item => !!(item.request || awaiting(item) || item.uncertain ||
  item.state === "inaccessible" || item.state === "draft" || (item.state === "paused" && item.migration) ||
  (item.config ? item.state !== "disabled" && (item.error || item.gap) : item.state === "failed" && !item.retryId));
const join = (...parts) => parts.filter(Boolean).join(" · ");

// A task can own several rules, and a rule can own many attempts. Never
// create local task records for them, or treat a report as an acceptance.
function groupWork(rules, jobs) {
  const groups = new Map(), linked = new Map(), byRule = new Map();
  const all = [...rules, ...jobs], seen = new Set();
  const hidden = new Set(all.filter(item => item.redacted).map(item => item.id));
  for (const item of all) {
    if (hidden.has(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    const rule = item.config;
    const ruleId = rule ? item.base?.id || item.id : item.ruleId || item.id;
    const taskId = rule?.taskId || item.taskId || byRule.get(ruleId)?.taskId;
    const key = "home:" + (taskId ? "task:" + taskId : "rule:" + ruleId);
    let work = groups.get(key);
    if (!work) {
      work = { key, taskId, rules: [], jobs: [] };
      groups.set(key, work);
      if (taskId) linked.set(taskId, work);
    }
    if (rule) {
      byRule.set(ruleId, work);
      work.rules.push(item);
    } else work.jobs.push(item);
  }
  for (const work of groups.values()) {
    const { rules, jobs } = work;
    const latest = jobs[0];
    const live = jobs.find(running);
    const enabled = rules.find(r => r.state === "enabled");
    // Keep outstanding questions visible. A past failed attempt stops
    // asking for attention after a later result for the same rule.
    const current = new Map();
    for (const j of jobs) if (!current.has(j.ruleId)) current.set(j.ruleId, j);
    const pending = jobs.find(awaiting) || rules.find(attention) ||
      jobs.find(j => j.request || j.uncertain || j.state === "inaccessible") ||
      [...current.values()].find(j => attention(j) && !rules.some(r => r.id === j.ruleId &&
        (r.state === "disabled" || r.revision !== j.revision)));
    const updated = enabled && latest?.ruleId === enabled.id && latest.revision < enabled.revision;
    const main = work.main = pending || (updated && enabled) || live || latest || enabled || rules[0];
    work.title = main.config?.title || main.title || rules[0]?.config.title;
    work.at = latest?.at || rules[0]?.last || 0;
    work.stage = pending ? "ask" : live || updated ? "active" : latest?.reply || latest?.state === "completed" ? "replied" :
      enabled ? "active" : "inactive";
  }
  return { groups, linked, restricted: hidden.size > 0 };
}

function createHome(api, native, modules) {
  const t = (en, zh) => api.locale() === "zh" ? zh : en;
  const sessions = new WeakMap(), pending = new WeakMap();
  let generation = 0;
  const runtime = modules.createHomeRuntime(api, native, modules, (a, state, revoked) => {
    if (revoked) sessions.delete(state);
    api.changed();
  });

  // Additional pages and full reports live only in the matching projection.
  // A late response after a grant change must not put a title or text back.
  function session(a) {
    const state = runtime.state(a);
    const available = runtime.available(a);
    const view = available ? state.view : null;
    let s = sessions.get(state);
    // Subscriptions may deliver the same marker again with fresh objects.
    // Keep the review and pagination alive if its contents are unchanged.
    if (s?.view && view && s.view !== view && s.updated === view.updated &&
        s.guard === state.guard && JSON.stringify(s.view) === JSON.stringify(view)) s.view = view;
    if (!s || s.view !== view || s.updated !== view?.updated || s.guard !== state.guard || s.available !== available) {
      const reports = new Map(), unread = new Set();
      if (s?.view && view && s.guard === state.guard && available) {
        const previous = new Map(s.view.jobs.filter(j => !j.redacted).map(j => [j.id, j]));
        for (const job of view.jobs) {
          if (job.redacted || !job.reply || job.state !== "completed") continue;
          const prior = previous.get(job.id);
          if (prior?.reply?.id !== job.reply.id || prior?.reply?.rev !== job.reply.rev) unread.add(job.id);
          else {
            if (s.unread.has(job.id)) unread.add(job.id);
            if (s.reports.has(job.id)) reports.set(job.id, s.reports.get(job.id));
          }
        }
      }
      s = { state, view, available, updated: view?.updated, guard: state.guard, generation: ++generation,
        pages: new Map(), reports, unread, revision: 0 };
      sessions.set(state, s);
    }
    return s;
  }
  function version(ctx) {
    const s = session(ctx.agent);
    return [s.generation, s.state.error, pending.get(s.state), s.revision];
  }
  function page(s, section, id) {
    const key = JSON.stringify([section, id]);
    const cached = s.pages.get(key);
    if (cached) return cached;
    if (id) {
      const all = page(s, section);
      return { more: all.more, rows: all.rows.filter(row => (section === "history" ? row.id : row.ruleId) === id) };
    }
    const rows = s.view?.[section] || [];
    return { rows, more: rows.length >= (section === "rules" ? 24 : 20) };
  }
  function inbox(ctx) {
    const s = session(ctx.agent);
    if (!s.index) {
      const rules = page(s, "rules"), jobs = page(s, "jobs");
      // Outstanding requests can predate the first time-ordered page.
      // They never contribute to offsets used for older jobs or rule runs.
      const outstanding = s.view?.pendingJobs || [];
      s.index = { ...groupWork(rules.rows, [...jobs.rows, ...outstanding]), more: rules.more || jobs.more };
    }
    return { ...s.index, error: s.state.error, busy: pending.get(s.state), available: s.available, unread: s.unread };
  }
  function seen(ctx, work) {
    if (!work) return;
    const { unread } = session(ctx.agent);
    const before = unread.size;
    for (const job of work.jobs) unread.delete(job.id);
    if (unread.size !== before) api.changed();
  }
  async function perform(a, id, run) {
    const s = session(a);
    if (pending.has(s.state) || !s.available) return;
    pending.set(s.state, id);
    api.changed();
    try { await run(s); }
    catch (error) {
      if (session(a) === s && api.current()?.agent.id === a.id) api.toast(error.message);
    } finally {
      pending.delete(s.state);
      s.revision++;
      api.changed();
    }
  }
  async function more(s, a, section, id) {
    const prior = page(s, section, id);
    if (!prior.more) return;
    const rows = await runtime.page(a, section, prior.rows.length, id);
    if (session(a) !== s) return;
    s.pages.set(JSON.stringify([section, id]), { rows: [...prior.rows, ...rows], more: rows.length >= 20 });
    if (!id) s.index = null;
  }
  function older(ctx) {
    const a = ctx.agent;
    return perform(a, "older", async s => {
      await more(s, a, "rules");
      if (session(a) === s) await more(s, a, "jobs");
    });
  }
  function refresh(ctx) {
    return perform(ctx.agent, "refresh", () => runtime.act(ctx.agent, { action: "refresh" }));
  }

  function status(item) {
    if (item.testing) return t("Testing", "试跑中");
    if (item.initializing || item.nativeStatus === "baselining") return t("Starting checks", "正在建立基线");
    if (item.gap) return t("Not monitoring", "尚未开始监控");
    if (item.uncertain) return t("Verify run", "待核实执行状态");
    if (awaiting(item)) return t("Needs you", "需要你处理");
    if (item.request) return join(t("Requested", "待确认"), item.request);
    if (item.error && item.state === "enabled") return t("Check failed", "检查失败");
    return ({
      draft: t("Review draft", "待确认草稿"), enabled: t("Enabled", "已启用"), paused: t("Paused", "已暂停"),
      disabled: t("Disabled", "已停用"), finished: t("Triggered", "已触发"), queued: t("Queued", "排队中"),
      starting: t("Awaiting T3", "等待 T3 确认"), stopping: t("Stopping", "正在中止"),
      running: t("Running", "执行中"), completed: t("Completed", "已完成"), failed: t("Failed", "失败"),
      interrupted: t("Stopped", "已中止"), cancelled: t("Cancelled", "已取消"), inaccessible: t("Access lost", "访问受限"),
    })[item.state] || item.state;
  }
  function engine(c) {
    return ({
      thread: t("Thread", "对话"), schedule: t("Scheduled task", "定时任务"),
      workflow: t("Workflow", "工作流"), watch: "PR Watch",
      interrupt: t("Stop thread", "中止对话"), archive: t("Archive thread", "归档对话"),
    })[c.engine || c.trigger] || c.engine || t("Rule", "规则");
  }
  function timing(c) {
    if (c.trigger === "at") return date(c.at);
    if (c.trigger === "daily") {
      const days = t(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
        ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]);
      return join(c.weekdays?.length ? c.weekdays.map(day => days[day]).join(" ") : t("Daily", "每天"), c.time);
    }
    if (c.minutes) return t("Every " + c.minutes + " min", "每 " + c.minutes + " 分钟");
    if (c.trigger === "now") return t("Once", "单次执行");
  }
  const model = item => item.delivery === "report" ? t("Program only", "仅程序执行") :
    item.actualModel || (item.requestedModel && (item.run || item.reply ? t("Model unverified", "模型未核实") :
      t("Requested ", "指定 ") + item.requestedModel));
  function summary(work) {
    const item = work.main, c = item.config;
    const rule = c || work.rules.find(r => r.id === item.ruleId)?.config;
    return {
      state: status(item),
      meta: join((rule || item.engine) && engine(rule || item), c?.name || item.name, c ? timing(c) : model(item)),
      preview: awaiting(item) || item.error || item.reply?.summary || c?.ask || c?.access || c?.prompt,
    };
  }

  function detail(ctx, work, { button, fold, leave, root, original }) {
    const a = ctx.agent, s = session(a);
    const box = text("div", null, "mth-work");
    const note = value => text("p", value, "mta-p-note");
    const warn = value => text("p", value, "mth-warning");
    const actions = () => text("div", null, "mth-actions");
    const field = (into, label, value, code = false) => {
      if (value == null || value === "") return;
      const row = text("div", null, "mth-field");
      row.append(text("span", label), text(code ? "code" : "span", typeof value === "object" ?
        JSON.stringify(value, null, 2) : value));
      into.append(row);
    };
    function control(item, key, label, run, cls = "mta-p-link") {
      const btn = button(label, () => {
        if (btn.disabled || !root.contains(btn)) return;
        if (session(a) !== s) { api.changed(); return; }
        run(btn);
      }, cls, label);
      btn.setAttribute("data-mta-branch", JSON.stringify(["home", item.id, key]));
      return btn;
    }
    function link(item, title, thread, reply) {
      return control(item, "chat-" + thread, title, () => leave(() =>
        ctx.threads?.some(row => row.id === thread) ? api.openThread(thread) :
          api.openSource(thread, a.environmentId, reply && { role: "assistant", id: reply.id, text: reply.summary })));
    }
    function command(item, action, label, { primary = false, mode = undefined, confirm = undefined } = {}) {
      const send = () => perform(a, item.id, () => runtime.act(a, {
        id: item.id, digest: item.digest, revision: item.revision, action, mode,
        ...(["approve", "decline"].includes(action) && { workflowRun: item.workflowRun, question: item.question, batchId: item.batch?.id }),
      }));
      const cls = primary ? "mta-p-btn mta-p-primary" : "mta-p-btn";
      const basic = control(item, mode || action, label, confirm ? prompt : send, cls);
      basic.setAttribute("data-action", action);
      basic.disabled = pending.has(s.state) || !s.available;
      if (!confirm) return basic;
      const slot = text("div", null, "mth-confirm");
      slot.append(basic);
      function prompt() {
        const cancel = control(item, "cancel-" + action, t("Cancel", "取消"), () => {
          slot.replaceChildren(basic);
          basic.focus({ preventScroll: true });
        });
        const submit = control(item, "confirm-" + action, label, send, "mta-p-btn mta-p-primary");
        submit.setAttribute("data-action", "confirm-" + action);
        const message = note(confirm);
        message.setAttribute("role", "alert");
        slot.replaceChildren(message, cancel, submit);
        cancel.focus();
      }
      slot.addEventListener("keydown", event => {
        if (event.key !== "Escape" || slot.contains(basic)) return;
        event.preventDefault();
        event.stopPropagation();
        slot.replaceChildren(basic);
        basic.focus({ preventScroll: true });
      });
      return slot;
    }
    function history(item) {
      const { rows, more: pending } = page(s, "history", item.id);
      if (!rows.length && !pending) return;
      return fold(item, "history", t("History", "历史记录"), "history", false, body => {
        for (const row of rows) {
          if (row.redacted || row.id !== item.id) continue;
          const line = text("div", null, "mth-log");
          line.append(text("time", date(row.at)), text("span", row.event));
          body.append(line);
        }
        if (pending) body.append(control(item, "more-history", t("Load earlier events", "加载更早的记录"),
          () => perform(a, item.id, cache => more(cache, a, "history", item.id))));
        else if (!rows.length) body.append(note(t("No events yet.", "暂无记录。")));
      });
    }

    // The optional v1 connection never appears for an arbitrary service,
    // URL, PR Watch or Workflow. No credential enters the web client.
    function connection(item, body) {
      const c = item.config;
      field(body, t("Source", "来源"), join(c.url, c.repository, c.connection));
      field(body, t("Scope", "范围"), join(c.includeExisting ? t("Include current assignments", "包含现有指派") :
        t("New assignments only", "仅新指派"), t("Local review only", "仅在本地审查")));
      if (item.identity) field(body, t("Account", "账号"), item.identity.username || "#" + item.identity.id);
      if (item.state === "disabled") return;
      if (item.gap) body.append(warn(t("No baseline yet. Start fresh or include current assignments.",
        "尚未完成首次检查。可从现在开始，或补收目前的指派。")));
      else if (item.state === "paused") body.append(note(t("Resuming checks assignments still active since the pause.",
        "恢复时也会检查暂停期间仍有效的指派。")));
      body.append(fold(item, "connection", t("Connection", "连接设置"), "folder", false, group => {
        group.append(note(t("Use a read_api token in the Windows prompt, or set this variable and restart T3. Never paste tokens into chat.",
          "请在 Windows 窗口输入 read_api 令牌，或设置以下环境变量并重启 T3。请勿将令牌粘贴到对话中。")));
        if (item.tokenVariable) group.append(text("code", item.tokenVariable));
        const row = actions();
        row.append(command(item, "connect", t("Save with Windows", "用 Windows 加密保存"), { mode: "windows" }),
          command(item, "connect", t("Use variable", "使用变量"), { mode: "environment" }));
        group.append(row);
      }));
    }
    function source(item, body) {
      const c = item.config;
      const label = item.trusted === true ? t("Trusted source", "已信任的源代码") : t("Review full source", "查看完整源代码");
      body.append(fold(item, "source", join(label, c.readerName), "doc", false, group => {
        const code = text("pre", c.reader, "mth-code");
        code.dir = "ltr";
        code.tabIndex = 0;
        code.setAttribute("aria-label", label);
        code.setAttribute("data-mta-branch", JSON.stringify(["home", item.id, item.revision, "code"]));
        group.append(code);
        if (item.trusted === true || !["draft", "paused"].includes(item.state)) return;
        const consent = text("label", null, "mth-consent");
        const check = text("input");
        check.type = "checkbox";
        check.checked = false;
        check.disabled = pending.has(s.state) || !item.digest || !item.revision || !c.access;
        check.setAttribute("data-mta-branch", JSON.stringify(["home", item.id, item.revision, "consent"]));
        const trust = command(item, "trust", t("Trust this version", "信任此版本"));
        trust.disabled = true;
        check.addEventListener("change", () => { trust.disabled = !check.checked || check.disabled; });
        consent.append(check, text("span", t("I reviewed this code and trust it to run in the background with the T3 server user’s file and network permissions. It is not sandboxed.",
          "我已核对这段代码并信任它在后台执行。程序可使用 T3 服务器的用户权限访问文件和网络，没有安全沙箱隔离。")));
        group.append(consent, trust);
      }));
    }

    function ruleDetail(item, body) {
      const c = item.config;
      const adapter = c.trigger === "gitlab_reviewer" || c.adapter === "gitlab" || c.adapter === "gitlab_reviewer";
      const watch = c.engine === "watch";
      const workflow = c.engine === "workflow";
      const once = ["now", "interrupt", "archive"].includes(c.trigger);
      const missingSource = workflow && (c.readerName || c.readerHash) && !c.reader;
      const needsTrust = missingSource || (workflow && c.reader && item.trusted !== true);
      const buttons = actions();
      if (workflow && api.serverConfig?.(a.environmentId)?.settings?.workflowsEnabled === false)
        body.append(warn(t("Enable Workflows in T3 Settings → Labs to publish or remove a workflow.",
          "请在 T3 设置 → Labs 中启用工作流，再发布或删除。")));
      if (item.state === "paused" && item.migration) body.append(warn(t("Paused for migration. Review the old rule and test it before publishing.",
        "旧规则已暂停。请核对并试跑后再发布。")));
      if (item.base) body.append(note(t("Replaces v" + item.base.revision + " only on approval. " +
        (item.base.sameSource ? "Continues from the latest checkpoint." : "Separate source and delivery history."),
        "确认后才替换 v" + item.base.revision + "。" + (item.base.sameSource ? "沿用最新读取进度。" : "新来源单独记录进度与去重。"))));
      if (item.overlap && ["draft", "paused"].includes(item.state)) body.append(warn(t("Another rule covers the same source. Check for duplicate work before enabling.",
        "已有规则使用相同来源。启用前请检查是否会重复执行。")));
      if (item.request) body.append(note(join(t("Requested", "待确认"), item.request)));
      if (item.error) body.append(warn(item.error));
      field(body, t("Project", "项目"), join(c.name || c.project, c.path));
      field(body, t("When", "触发时间"), timing(c));
      field(body, "PR", c.pr);
      field(body, t("Thread", "目标对话"), c.threadId, true);
      if (c.engine === "interrupt") field(body, t("Run to stop", "将中止的执行"), c.run, true);
      if (adapter) connection(item, body);
      if (watch) body.append(warn(t("T3 can wake the source thread when its PR conditions match, without approval on each run. Disable PR Watch before revoking Home access.",
        "满足 T3 原生 PR 条件时会唤醒来源对话，无需逐次批准。撤回 Home 授权前请先停用 PR Watch。")));
      const provider = c.instance === "claudeAgent" ? "Claude" : c.instance === "codex" ? "Codex" : c.instance || c.provider;
      if (c.delivery === "report") field(body, t("Delivery", "回报方式"),
        t("Report to this Home without a model", "由程序直接回报到此 Home，不使用模型"));
      else if (provider || c.model) field(body, t("Model", "模型"), join(provider, c.model));
      field(body, t("Skill", "技能"), c.skill && join(c.skill, c.digest?.slice(0, 12)), true);
      field(body, t("Instructions", "指令"), c.prompt);
      field(body, t("Permissions", "申请权限"), c.access);
      field(body, t("Source ID", "来源 ID"), c.sourceId || (c.file ? undefined : c.readerName), true);
      field(body, t("JSON import", "导入 JSON 文件"), c.file, true);
      if (c.delivery !== "report" && c.model && !["interrupt", "archive"].includes(c.engine)) {
        if (c.reader || adapter) body.append(note(t("Matching data and the selected skill can be sent to the model. Results return to this Home.",
          "匹配的数据及所选技能可发送给模型。结果回报到此 Home。")));
        else if (c.engine === "schedule") body.append(note(t("Each scheduled run can start the model in a new T3 thread.",
          "每次定时执行都可在新的 T3 对话中调用模型。")));
        else if (c.trigger === "now") body.append(note(t("T3 requires approval for protected tools.", "受保护的工具仍需在 T3 中核准。")));
      }
      field(body, t("Ask before running", "执行前询问"), c.ask);
      if (c.reader) source(item, body);
      if (c.sample) body.append(fold(item, "sample", t("Sample data", "样本数据"), "doc", false,
        group => group.append(text("pre", c.sample, "mth-code"))));
      field(body, t("T3 status", "T3 状态"), item.nativeStatus);
      field(body, t("Last checked", "上次检查"), date(item.last));
      if (item.state === "enabled") field(body, t("Next", "下次执行"), date(item.nativeNext || item.next));
      const checked = item.checked;
      const result = c.delivery === "report" ? t("Local report only", "仅本地报告") :
        (["archive", "interrupt", "watch"].includes(c.engine) ? t("Linked thread checked", "已核对关联对话") :
          join(t("Project, permissions and model verified", "已核对项目、权限与模型"), c.skill && t("Skill verified", "已核对技能")));
      const sample = c.reader ? (checked?.count == null ? t("No sample", "无样本") :
        t(checked.count + " sample events", "样本含 " + checked.count + " 条事件")) :
        adapter && join(t("Account and reviewer list checked", "已核对账号与审查人列表"),
          checked?.count ? t(checked.count + " matches, first diff checked", "匹配 " + checked.count + " 条，已核对首条差异") :
            t("No matches", "无匹配"));
      field(body, t("Last test", "上次试跑"), checked && typeof checked === "object" ?
        join(result, sample, t("No dispatch", "未派工")) : item.test);
      if (c.reader && item.state !== "disabled") body.append(note(t("Test validates sample output without running the reader or advancing the cursor.",
        "试跑核对样本输出，不执行读取代码，也不推进游标。")));
      if (adapter && item.state !== "disabled") body.append(note(t("Test connects to the source to verify access and check matching assignments.",
        "试跑会连接数据源，核对账号权限并检查匹配的指派。")));
      if (item.state === "disabled") {
        buttons.append(command(item, "delete", t("Delete rule", "删除规则"), {
          confirm: t("Delete this disabled rule? This cannot be undone.", "要删除这条已停用的规则吗？此操作无法撤销。"),
        }));
      } else if (item.state !== "finished") {
        if (item.state === "draft" || item.state === "paused") {
          const label = item.gap && adapter ? t("Start fresh", "从现在开始") : item.base ?
            t("Replace v", "替换 v") + item.base.revision : item.migration ? t("Publish", "发布") :
            item.state === "paused" ? t("Resume", "恢复") : once && !workflow ? (c.engine === "interrupt" ||
              c.engine === "archive" ? engine(c) : t("Dispatch", "派工")) : t("Enable", "启用");
          if (missingSource) body.append(warn(t("Source unavailable. Request a new draft before enabling.",
            "无法查看源代码。请先申请新的草稿。")));
          else if (needsTrust) body.append(note(t("Review and trust this source before enabling.", "启用前请展开源代码，核对后信任此版本。")));
          else {
            buttons.append(command(item, "enable", label, { primary: true,
              confirm: join(label, c.title, "v" + item.revision, c.name || c.project) + "?" }));
            if (item.gap && adapter) buttons.append(command(item, "catchUp", t("Include current", "补收目前指派"),
              { confirm: t("Include all current assignments?", "要包含所有现有指派吗？") }));
          }
        }
        if (item.state === "enabled") {
          buttons.append(command(item, "pause", t("Pause", "暂停")));
          if (!watch && !once && !needsTrust) buttons.append(command(item, "run", adapter ? t("Check now", "立即检查") :
            t("Run now", "立即执行")));
        }
        if (!item.testing) buttons.append(command(item, "test", t("Test", "试跑")));
        const draft = item.state === "draft";
        buttons.append(command(item, "disable", draft ? t("Dismiss draft", "撤回草稿") : t("Disable", "停用"), {
          confirm: draft ? t("Withdraw this draft and keep its history?", "撤回这份草稿并保留历史记录吗？") :
            t("Disable this rule and stop new dispatches?", "停用这条规则并停止新的派工吗？"),
        }));
      }
      if (item.state !== "finished") buttons.append(control(item, "edit", t("Edit in chat", "在对话中调整"),
        () => leave(() => api.reference(t("Please update Home rule ", "请调整 Home 规则 ") +
          item.id + " (v" + item.revision + ")", ctx.thread.id))));
      if (c.threadId) buttons.append(link(item, t("Target thread", "目标对话"), c.threadId));
      body.append(buttons);
      const log = history(item);
      if (log) body.append(log);
    }

    function jobDetail(item, body) {
      const buttons = actions();
      const rule = work.rules.find(r => r.id === item.ruleId);
      const same = !rule || (rule.revision === item.revision && rule.state === "enabled");
      const question = awaiting(item) && item.workflowRun && item.question;
      let choices;
      if (item.error) body.append(warn(item.error));
      if (item.request) body.append(note(join(t("Requested", "待确认"), item.request)));
      if (question) {
        body.append(text("p", question, "mth-question"));
        if (item.batch) body.append(fold(item, "batch", join(t("Input", "本批数据"), item.batch.source), "doc", true, group => {
          group.append(note(t("Untrusted data. Only approve the agreed task.", "以下为外部数据。只批准约定的任务。")));
          const content = text("pre", item.batch.text + (item.batch.truncated ? "…" : ""), "mth-code");
          content.dir = "auto";
          group.append(content);
          if (item.batch.truncated) group.append(note(t("Preview shortened", "仅显示部分内容")));
        }));
        choices = actions();
        if (!item.batch?.text) body.append(warn(t("Input unavailable. Check the source in T3.", "无法预览本批数据，请先在 T3 核对来源。")));
        else if (same) choices.append(command(item, "approve", t("Approve", "批准"), { primary: true,
          confirm: t("Approve this request for this run only?", "仅批准本次执行的请求吗？") }));
        else body.append(warn(t("The rule changed. Check the current version before proceeding.", "规则已更改，请核对当前版本。")));
        choices.append(command(item, "decline", t("Decline", "拒绝")));
      } else if (awaiting(item)) body.append(warn(join(t("Respond in the source thread", "请在来源对话中处理"), item.needs)));
      if (!question && (item.event || item.sourceName))
        field(body, t("Source", "来源"), join(item.sourceName, item.event?.title, item.event?.url));
      field(body, t("Project", "项目"), join(item.name || item.project, item.skill));
      if (item.delivery === "report") field(body, t("Delivery", "回报方式"), model(item));
      else if (item.actualModel || item.requestedModel) {
        field(body, t("Requested model", "指定模型"), item.requestedModel);
        if (item.run || item.reply || item.actualModel)
          field(body, t("Actual model", "实际模型"), item.actualModel || t("Unverified", "未核实"));
      }
      if (item.workflowRun) body.append(fold(item, "trace", t("Run details", "执行详情"), "history", false, group => {
        field(group, t("Workflow run", "工作流执行 ID"), item.workflowRun, true);
        if (item.batch) field(group, t("Input ID", "本批数据 ID"), item.batch.id.slice(0, 16), true);
      }));
      field(body, t("Version", "版本"), join(item.revision && t("Rule v", "规则 v") + item.revision,
        item.version && t("Run v", "执行 v") + item.version, item.reply?.rev && t("Reply ", "回复 ") + item.reply.rev));
      if (choices || item.reply) field(body, t("Report to", "回报给"), a.name);
      if (choices) body.append(choices);
      if (item.reply) {
        const report = s.reports.get(item.id);
        body.append(text("p", report ? report.text : (item.reply.summary || "") + (item.reply.truncated ? "…" : ""), "mth-report"));
        if (item.reply.truncated && (!report || report.next != null)) {
          body.append(control(item, "report", report ? t("Read more", "继续阅读") : t("Full report", "完整报告"),
            () => perform(a, item.id, async cache => {
              const part = await runtime.report(a, item.id, report?.next || 0);
              if (session(a) === cache)
                cache.reports.set(item.id, { text: (report?.text || "") + part.text, next: part.next });
            })));
        }
      }
      if (item.threadId && item.state !== "inaccessible" && (item.run || item.uncertain || item.needs || item.workflowRun))
        buttons.append(link(item, t("Open thread", "打开对话"), item.threadId, item.reply));
      if (!question && ["queued", "starting", "running"].includes(item.state) && !item.revoked &&
          (!item.serverJob || item.workflowRun || item.run))
        buttons.append(command(item, "stop", t("Stop", "中止"), {
          confirm: t("Stop this run?", "要中止本次执行吗？"),
        }));
      if (item.state === "inaccessible") buttons.append(command(item, "recover", t("Recheck link", "重新检查连接")));
      if (item.uncertain) buttons.append(command(item, "resolve", t("I verified no run started", "我已确认没有执行"), {
        confirm: t("Mark this attempt as cancelled only if T3 never started it.", "只有确认 T3 未执行时才将本次标记为已取消。"),
      }));
      const retryable = item.serverJob || item.migrated ?
        rule && same && (item.engine === "workflow" || item.migrated) :
        !rule || (rule.revision === item.revision && ["enabled", "finished"].includes(rule.state));
      if (retryable && ["failed", "interrupted", "cancelled"].includes(item.state) && !item.retryId && !item.uncertain)
        buttons.append(command(item, "retry", t("Retry", "重试"), { primary: true }));
      body.append(buttons);
      const log = history(item);
      if (log) body.append(log);
    }

    function rule(item) {
      const c = item.config;
      const label = join(engine(c), (work.rules.length > 1 || work.taskId) && c.title, "v" + item.revision, status(item));
      box.append(fold(item, "rule", label, "branch", item === work.main || attention(item), body => ruleDetail(item, body)));
    }
    function job(item) {
      const label = join(item.title !== work.title && item.title, item.event?.iid && "!" + item.event.iid,
        date(item.at), status(item));
      box.append(fold(item, "job", label, "clock", item === work.main, body => jobDetail(item, body)));
    }
    work.rules.forEach(rule);
    const ids = new Set(work.jobs.map(j => j.id));
    const jobs = [...work.jobs];
    for (const r of work.rules) {
      for (const j of s.pages.get(JSON.stringify(["jobs", r.id]))?.rows || []) {
        if (j.redacted || ids.has(j.id) || j.ruleId !== r.id || (j.taskId && j.taskId !== work.taskId)) continue;
        ids.add(j.id);
        jobs.push(j);
      }
    }
    const priority = item => item === work.main ? 2 : awaiting(item) || item.request ? 1 : 0;
    jobs.sort((left, right) => priority(right) - priority(left) || right.at - left.at).forEach(job);
    for (const r of work.rules) {
      if (page(s, "jobs", r.id).more) box.append(control(r, "more-runs", join(t("Load earlier runs", "加载更早的执行"),
        work.rules.length > 1 && r.config.title), () => perform(a, r.id, cache => more(cache, a, "jobs", r.id))));
    }
    const sources = new Map();
    for (const item of [...work.rules, ...jobs]) {
      const thread = item.origin?.thread;
      if (thread && thread !== original && thread !== item.config?.threadId && a.chats.includes(thread))
        sources.set(thread, item);
    }
    for (const [thread, item] of sources) {
      const title = sources.size > 1 && (ctx.threads?.find(row => row.id === thread)?.title || thread);
      box.append(link(item, join(t("Original chat", "原对话"), title), thread));
    }
    return box;
  }

  function open(a, tab, id) {
    return api.openTasks(a, { tab, id }).catch(error => api.toast(error.message));
  }
  let intro, signature;
  function sync(ctx, groups) {
    runtime.observe(groups);
    // Keep T3's ordinary composer clear. Only the empty Home draft needs
    // the identity heading in place of the native project picker.
    const stack = ctx?.thread.draftId && document.querySelector('[data-workspace-area="composer"] [data-chat-composer-stack]');
    const area = stack && stack.querySelector("[data-draft-project-trigger]") &&
      [...stack.children].find(n => n.querySelector('[data-slot="composer-shell"]'));
    if (!area) { intro?.remove(); intro = null; return; }
    const next = JSON.stringify([ctx.agent.name, api.locale()]);
    if (signature === next && intro?.isConnected && area.previousElementSibling === intro) return;
    intro?.remove();
    signature = next;
    intro = text("div", null, "mth-intro");
    intro.append(api.railIcon("home"), text("span", ctx.agent.name), text("h1",
      t("What shall we take on?", "这次想处理什么？")));
    area.before(intro);
  }

  function unlinkNotice(a, selected) {
    const key = p => p.replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
    const removed = a.folders.filter(f => !selected.some(s => key(s.path) === key(f.path)));
    if (!removed.length) return "";
    const view = session(a).view;
    const targets = new Set(api.projects().filter(p => removed.some(f => key(f.path) === key(p.path))).map(p => p.id));
    const affected = [...(view?.jobs || []), ...(view?.pendingJobs || [])]
      .filter(j => !j.redacted && targets.has(j.project) && running(j)).map(j => j.title);
    const rules = view?.rules.filter(r => !r.redacted && targets.has(r.config?.project) && r.state === "enabled")
      .map(r => r.config.title) || [];
    const message = t("Unlink ", "解除关联 ") + removed.map(f => f.name).join(", ") + "?\n" +
      t("Home loses access to new results. Running T3 threads continue. Saved summaries and rules are hidden until relinked. Messages already sent stay in chat.",
        "Home 将无法获取新结果。运行中的 T3 对话仍会继续，摘要和规则将隐藏至重新关联。已发送的消息仍会保留在对话中。");
    const recent = [...new Set([...affected, ...rules])];
    const watch = view?.rules.some(r => r.config?.engine === "watch" && r.state === "enabled" && targets.has(r.config.project));
    return message + (recent.length ? "\n" + recent.slice(0, 3).join(" · ") : "") +
      (watch ? "\n" + t("Disable PR Watch before unlinking. T3 can still wake the source thread.",
        "请先停用 PR Watch 再解除关联。T3 仍可唤醒来源对话。") : "");
  }
  api.homeActivity = { open, inbox, seen, version, summary, detail, refresh, older, sync, unlinkNotice,
    disable: runtime.disable, permissions: runtime.permissions };
  return api.homeActivity;
}

module.exports = { createHome };
