"use strict";

const esc = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const trimPath = (value) => value.trim().replaceAll("\\", "/").replace(/\/+$/, "");
const pathKey = (path) => {
  const key = trimPath(path);
  return /^(?:[a-z]:|\/\/)/i.test(key) ? key.toLowerCase() : key;
};
const folderName = (path) => trimPath(path).split("/").pop();
const folderLimit = 128; // PROJECT_TRACKED_FOLDERS_MAX

function validPath(input) {
  const path = trimPath(input);
  const root = /^(?:[A-Za-z]:\/|\/\/[^/]+\/|\/(?!\/))/.exec(path);
  if (!root) return false;
  const parts = path.slice(root[0].length).split("/");
  return parts.every((part) => part && !/[. ]$|[<>:"|?*\u0000-\u001f]/u.test(part) &&
    !/^(?:con|nul|aux|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

// New homes use predictable, portable names. Existing projects and links keep
// their real paths, including non-ASCII characters.
function homePathError(path, platform, t = setupLanguage("en")) {
  const value = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const windows = /^[a-z]:\//i.test(value);
  const posix = /^\/(?!\/)/.test(value);
  if (platform === "windows" ? !windows : platform ? !posix : !windows && !posix) {
    return platform === "windows"
      ? t("Enter an absolute path such as D:\\Agents\\my-agent.", "请输入绝对路径，例如 D:\\Agents\\my-agent。")
      : t("Enter an absolute home folder path.", "请输入主文件夹的绝对路径。");
  }
  const parts = value.slice(windows ? 3 : 1).split("/");
  if (parts.some((part) => !/^[a-zA-Z0-9._-]+$/.test(part))) {
    return t("Folder names can only use A–Z, a–z, 0–9, dots, hyphens and underscores.",
      "文件夹名称只能包含英文字母、数字、点、连字符和下划线。");
  }
  if (!validPath(value) || parts.some((part) => part.length > 255)) {
    return t("Check for reserved names, trailing dots or names longer than 255 characters.",
      "请检查保留名称、末尾的点或长度超过 255 个字符的名称。");
  }
  return "";
}

function suggestHome(base, name, occupied) {
  if (!base) return "";
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const stem = slug ? (validPath("/" + slug) ? slug : "agent-" + slug) : name.trim() ? "agent" : "new-agent";
  let result = base + "/" + stem;
  for (let n = 2; occupied.has(pathKey(result)); n++) result = base + "/" + stem + "-" + n;
  return result;
}

function setupLanguage(locale) {
  return locale === "zh" ? (_, simplified) => simplified : (english) => english;
}

function validation({ id, name, path, project, folders, existing, platform }, agents, projects, t = setupLanguage("en")) {
  if (!name.trim()) return t("Give your agent a name.", "请填写智能体名称。");
  if (agents.some((a) => a.id !== id && a.name.toLowerCase() === name.trim().toLowerCase())) {
    return t("An agent with this name already exists.", "此名称已被其他智能体使用。");
  }
  if (existing && !project) return t("Select an existing T3 project.", "请选择现有的 T3 项目。");
  if (!project) {
    const pathError = homePathError(path, platform, t);
    if (pathError) return pathError;
  }
  const home = pathKey(path);
  if (agents.some((a) => a.id !== id && pathKey(a.path) === home)) {
    return t("Another agent already uses this home folder.", "此主文件夹已被其他智能体使用。");
  }
  if (!project && projects.some((p) => pathKey(p.path) === home)) {
    return t("Select this folder from Existing T3 project.", "请从“现有 T3 项目”中选择此文件夹。");
  }
  if (folders.length > folderLimit) return t(`Choose up to ${folderLimit} linked projects.`, `最多可关联 ${folderLimit} 个项目。`);
  if (folders.some((p) => pathKey(p.path) === home || home.startsWith(pathKey(p.path) + "/"))) {
    return t("The home folder or one of its parents is already linked.", "主文件夹或其上级文件夹已关联。");
  }
  return "";
}

const addedFolders = (project) => (project?.folders || [])
  .filter((f) => !f.discovered).map(({ name, path }) => ({ name, path }));

// A T3 update replaces the complete linked-folder list. Keep the original order
// and aliases, including paths that aren't projects in the sidebar.
function mergeFolders(...groups) {
  const map = new Map();
  for (const folder of groups.flat()) {
    const key = pathKey(folder.path);
    if (!map.has(key)) map.set(key, { name: folder.name.trim().slice(0, 128), path: folder.path });
  }
  return [...map.values()];
}

const normalized = (s) => s.replace(/\r\n/g, "\n").trim();
const sectionTitles = { purpose: "Purpose", notes: "Project notes" };

// Only edit the two named sections, retaining every other byte, including BOM,
// blank lines, line endings and unrelated Markdown. Ignore headings inside fences.
function readSections(source) {
  const result = {};
  if (!source) return result;
  let current, fence;
  function end(at) {
    if (!current) return;
    const body = source.slice(current.start, at);
    current.end = current.start + body.trimEnd().length;
    current.value = normalized(body);
    current = null;
  }
  for (const match of source.matchAll(/^([^\r\n]*)/gm)) {
    const line = match[1].replace(/^\uFEFF/, "").trimEnd();
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line.trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker; continue; }
    if (!/^#{1,2}\s/.test(line)) continue;
    const lineStart = match.index;
    end(lineStart);
    for (const [key, title] of Object.entries(sectionTitles)) {
      if (line !== "## " + title) continue;
      const endOfHeading = lineStart + match[1].length;
      const start = endOfHeading + (source[endOfHeading] === "\r" ? 2 : source[endOfHeading] === "\n" ? 1 : 0);
      if (result[key]) result[key].duplicate = true;
      else current = result[key] = { start };
    }
  }
  end(source.length);
  return result;
}

function instructions(original, data) {
  const eol = original?.match(/\r?\n/)?.[0] || "\r\n";
  const sections = readSections(original);
  let file = original ?? ("# " + (data.name.trim() || "New agent"));
  const edits = [];
  const append = [];
  for (const [key, title] of Object.entries(sectionTitles)) {
    const value = normalized(data[key] || "");
    const section = sections[key];
    if (section) {
      if (section.duplicate || section.value === value) continue;
      const separator = section.start && file[section.start - 1] !== "\n" ? eol : "";
      const suffix = file[section.end] === "#" ? eol + eol : "";
      edits.push({ ...section, content: separator + value.replaceAll("\n", eol) + suffix });
    } else if (value) {
      append.push("## " + title + eol + value.replaceAll("\n", eol));
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    file = file.slice(0, edit.start) + edit.content + file.slice(edit.end);
  }
  if (append.length) {
    const separator = !file.trim() || file.endsWith(eol + eol) ? "" : file.endsWith(eol) ? eol : eol + eol;
    file += separator + append.join(eol + eol) + (original?.endsWith("\n") ? eol : "");
  }
  return original === null ? file + eol : file;
}

const colors = {
  s: "#fff0af", y: "#ffce56", b: "#627ace", w: "#fff7de", l: "#a9baff",
  d: "#41487c", f: "#ffd5a0", p: "#e58b71", k: "#29263f", o: "#f7922d",
  r: "#a94b28", g: "#4aaa75", m: "#9ce28f", t: "#267060", a: "#e67d99",
  h: "#ffb9ca", u: "#64d3ee", v: "#2691bc", n: "#c7a7fa", c: "#9a67da",
  z: "#a5b5d5", q: "#7083aa",
};
const portraits = [
  { name: "Star mage", zhName: "星夜法师", background: "#35344b", rows: [
    "................", "..s......bb.....",
    ".sys....bwwb....", "..s....bllbb....",
    "......bllbbb....", ".....bllbbdb....",
    "....bbyyyybyb...", "...bblblllllbb..",
    "..llbbbbbbblbbb.", "....dbfffffbd...",
    "....dbfkfkfbd...", "...bllfpppflb...",
    "...bblwwwwwlb...", "...bbblwywlbb...",
    "..dbbbbwllbbbd..", "................",
  ] },
  { name: "Engineer", zhName: "工程师", background: "#49321f", rows: [
    "................", ".......yy.......",
    ".....ooyyoo.....", "....ooyyywoo....",
    "...oyyyyoyyyo...", "...oyyyyoyyyo...",
    "..yyyyyyyyyyyy..", "..oooooooooooo..",
    "...rokkkkkkor...", "...rokwkkwkor...",
    "....oookkooo....", "...oooffffooo...",
    "..oyyooyyooyyo..", "..ffoyyyyyyoff..",
    "...rooorrrooor..", "................",
  ] },
  { name: "Sprout", zhName: "小树苗", background: "#203f38", rows: [
    "................", ".....m....mmg...",
    "....gmgg.mmg....", ".....tggggt.....",
    ".......gg.......", ".....gggggg.....",
    "....gmmgmggg....", "...gmmggggggt...",
    "...gffwwwwfft...", "...gfkkffkkft...",
    "...gffwffwfft...", "....thffffht....",
    "...gggwwwgggg...", "..ggmggwggmggt..",
    "....ttt.ttt.....", "................",
  ] },
  { name: "Peach cat", zhName: "蜜桃猫", background: "#502f3c", rows: [
    "................", "...a........a...",
    "..aha......aha..", "..hpha....ahph..",
    "..hhphhhhhhhph..", "..ahhhhhhhhhh...",
    "..ahhhhhhhhhha..", "..hhkwhhhkwhha..",
    "..hhkkhhhkkhha..", "..hpffwwwffpha..",
    "...hfwwkwwffh...", "....aawwwwaa....",
    "....aayyyyaa....", "...hhhywyhhha...",
    "....aahhhaa.....", "................",
  ] },
  { name: "Robot", zhName: "机器人", background: "#233c51", rows: [
    "................", "........u.......",
    ".......uuu......", "........v.......",
    "....zzzzzzzz....", "...zwwzzzzzzq...",
    "...zkkkkkkkkq...", "..uzkuukkuukqu..",
    "..vzkuukkuukqv..", "...zkkkkkkkkq...",
    "...qzzzzzzzzq...", ".....qvvvvq.....",
    "...vuzwwzzuvv...", "..qzvzzyzzvzq...",
    "....qqq..qqq....", "................",
  ] },
  { name: "Ghost", zhName: "小幽灵", background: "#3a2a50", rows: [
    "................", "..........s.....",
    "....cc...sys....", "...cnnnc..s.....",
    "...nnnnnnn......", "..cnwwnnnnnc....",
    "..cwwwwwnnnnc...", "..nwwwwwwwnnc...",
    "..nwkkwwkkwnc...", "..nwkkwwkkwnc...",
    "..nhwwwwwwhnc...", "..nwwwwwwwwnc...",
    "..cwnnwwwnwnnc..", "..cnncnnncnnc...",
    "...c...cc..c....", "................",
  ] },
];

function pixelAvatar({ background, rows }) {
  const pixels = new Map();
  rows.forEach((row, y) => [...row].forEach((key, x) => {
    if (colors[key]) pixels.set(key, (pixels.get(key) || "") + `M${x} ${y}h1v1h-1z`);
  }));
  const paths = [...pixels].map(([key, path]) => `<path fill="${colors[key]}" d="${path}"/>`).join("");
  return `<span class="mta-avatar" aria-hidden="true"><svg viewBox="0 0 16 16" shape-rendering="crispEdges">
    <rect width="16" height="16" fill="${background}"/>${paths}</svg></span>`;
}
const pictures = portraits.map(pixelAvatar);
const avatar = (index) => pictures[Number.isInteger(index) ? index : 0] || pictures[0];

const paths = {
  chat: "M3 5q0-2 2-2h14q2 0 2 2v11q0 2-2 2H9l-6 4z",
  claude: "M12 1v22M1 12h22M4 4l16 16M4 20 20 4M2 8l20 8M8 22l8-20M8 2l8 20M2 16l20-8",
  codex: "M8 5q3-6 9-1l4 6q3 6-3 8M16 19q-3 6-9 1L3 14Q0 8 6 6M5 14V7l7-4m7 7v7l-7 4M8 10l4-2 4 2v4l-4 2-4-2zM8 10V5m8 9v5M8 14l-4 2m12-6 4-2M12 8l5-3m-5 11-5 3",
  server: "M3 3h18v7H3zM3 14h18v7H3zM6 6.5h.1M6 17.5h.1",
  folder: "M2 6q0-2 2-2h6l2 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2z",
  folderPlus: "M2 6q0-2 2-2h6l2 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2zM9 13h6m-3-3v6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  sidebar: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM9 3v18",
  doc: "M5 2h10l4 4v16H5zM14 2v5h5M9 11h6m-6 5h5",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3m-4 5v2",
  refresh: "M3 11a9 9 0 0 1 15-5l2 2M20 3v5h-5M21 13a9 9 0 0 1-15 5l-2-2M4 21v-5h5",
  x: "M6 6l12 12M6 18L18 6",
  check: "M4 12l5 5 11-11",
  pencil: "M14 5 19 10M4 20l5-1L22 6l-4-4L5 15zM3 6v15h15",
  plus: "M5 12h14M12 5v14",
  up: "M12 20V4m-7 7 7-7 7 7",
  down: "m6 9 6 6 6-6",
  more: "M5 12h.1M12 12h.1M19 12h.1",
  left: "M15 5l-7 7 7 7",
  right: "M4 12h16m-6-6 6 6-6 6",
};
function icon(name) {
  return `<svg aria-hidden="true" class="mta-icon mta-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}

const providers = ["default", "claude", "codex"];

const button = (action, html, label = "") =>
  `<button type="button" data-mta-action="${action}"${label ? ` aria-label="${esc(label)}" title="${esc(label)}"` : ""}>${html}</button>`;

// Match T3's automatic projectIdentity / ProjectMonogram for local names. Use
// the same palette and initial selection in setup, linked folders and Memory.
const projectColors = "gray red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia pink rose".split(" ");
const glyphs = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function projectMark(name, path = "") {
  const label = (name?.trim() || folderName(path)).normalize("NFKC");
  let color = 0;
  for (const char of label.toLocaleLowerCase("en-US") || "project") {
    color = (color * 31 + char.codePointAt(0)) % projectColors.length;
  }
  const words = label.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) || ["PR"];
  const letters = Array.from(glyphs.segment(words[0]), (s) => s.segment);
  const first = letters[0];
  const single = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u.test(first);
  const second = letters.slice(1).find((c) => /\p{N}/u.test(c)) ??
    (words.length > 1 ? glyphs.segment(words.at(-1)).containing(0).segment : letters.at(-1));
  const text = single ? first : [first, second].map((c) => glyphs.segment(c.toUpperCase()).containing(0).segment).join("");
  const hue = projectColors[color];
  return `<span aria-hidden="true" class="mta-mark text-${hue}-600 dark:text-${hue}-400">
    <svg viewBox="0 0 16 16"><text x="8" y="10.8" text-anchor="middle" fill="currentColor" stroke="none"
      font-size="8.25" font-weight="700" textLength="${single ? 6 : 12}" lengthAdjust="spacingAndGlyphs"
      text-rendering="geometricPrecision">${esc(text)}</text></svg></span>`;
}

function homeChoices(projects, rich) {
  return projects.map(({ name, path }, i) => {
    const label = esc(name) + " · " + esc(path);
    if (!rich) return `<option value="${i}">${label}</option>`;
    // Typeahead uses textContent, including SVG initials. Keep the project
    // name first in the DOM and position the monogram visually with CSS.
    return `<option value="${i}" title="${label}" aria-label="${label}">
      <span class="mta-choice">${esc(name)}</span> <span class="mta-location">${esc(path)}</span> ${projectMark(name, path)}
    </option>`;
  }).join("");
}

function highlight(text) {
  return esc(text).replace(/^(#{1,6} .+)$/gm, "<strong>$1</strong>").replace(/^- /gm, '<span>- </span>');
}

// A new agent starts with one blank main draft. Changing the default provider
// in settings only affects future chats, never the thread we are previewing.
function sidebarPreview(api, t, { name, avatar: face, provider, count }, agent, chats) {
  const row = agent ? chats.find((chat) => chat.id === agent.main) ?? chats[0]
    : { provider, title: t("New chat", "新对话"), draftId: true };
  const railIcon = (key) => api.railIcon?.(key).outerHTML ?? icon(key);
  const summary = count ? t(count + (count === 1 ? " project" : " projects"), count + " 个项目") : t("Home only", "仅限 Home");
  const header = `<div class="mta-head">
    <div class="mta-btn mta-agent">
      ${avatar(face)}<span class="mta-caption"><strong class="mta-clip">${esc(name || t("New Home Agent", "新建 Home Agent"))}</strong><small>${summary}</small></span>
      ${agent?.fold ? api.signalSummary(chats)?.outerHTML ?? "" : ""}
    </div>
    <span class="mta-btn mta-small">${railIcon("more")}</span>
    <span class="mta-btn mta-small mta-fold"><span class="mta-chevron${agent?.fold ? " -rotate-90" : ""}">${railIcon("down")}</span></span>
  </div>`;
  if (agent?.fold || !row) return header;
  const current = !agent || api.activeId?.() === row.id;
  const state = api.signalBadge(row.signal)?.outerHTML ?? "";
  const main = !agent || row.id === agent.main ? `<small class="mta-main">${t("main", "主对话")}</small>` : "";
  const when = row.draftId ? t("Draft", "草稿") : api.age(row.time);
  const glyph = ["claude", "codex"].includes(row.provider) ? railIcon(row.provider) : icon("chat");
  return header + `<div class="mta-chats"><div class="mta-chat-row">
    <div class="mta-btn mta-chat"${current ? ' aria-current="page"' : ""}>
      ${glyph}<span class="mta-clip">${esc(row.title)}</span>${state}${main}<small class="mta-when">${esc(when)}</small>
    </div>
  </div></div>`;
}

const skillProviders = ["claude", "codex"];
const skillKey = (item, provider) => provider + ":" + pathKey(item.path);

// The visible list can be filtered, reordered or refreshed while settings are
// open. Persist only current links, by path, never a row index or display name.
function skillSources(folders, shared) {
  return folders.flatMap(item => skillProviders
    .filter(provider => shared.has(skillKey(item, provider)))
    .map(provider => ({ provider, path: item.path })));
}

function projectRow(item, index, { linked, auto, duplicate, shared, disabled, focus, t }) {
  const label = duplicate ? item.name + " · " + item.path : item.name;
  const location = duplicate && folderName(item.path) === item.name
    ? trimPath(item.path).slice(0, -item.name.length) : item.path;
  const detail = duplicate ? `<span class="mta-location">${esc(location)}</span>` : "";
  const badge = auto ? `<small class="mta-auto">${t("Auto", "自动")}</small>` : "";
  const check = `<span class="mta-check">${icon("check")}</span>`;
  const project = projectMark(item.name, item.path) + `<span class="mta-choice">${esc(item.name)}</span>` + detail + badge;
  const pick = `<button type="button" data-mta-action="pick-${index}" role="checkbox" aria-checked="${linked}"
    title="${esc(item.path)}" tabindex="${focus ? 0 : -1}"${shared && disabled ? " disabled" : ""}>${shared ? check + project : project + check}</button>`;
  if (!shared) return pick;
  const columns = skillProviders.map(provider => {
    if (!linked) return '<span class="mta-unlinked" aria-hidden="true">–</span>';
    const model = provider === "claude" ? "Claude" : "Codex";
    const title = t(`Share skills with ${model} · ${label}`, `与 ${model} 共享技能 · ${label}`);
    return `<button type="button" role="checkbox" data-mta-action="${provider}share-${index}"
      aria-checked="${shared.has(skillKey(item, provider))}" aria-label="${esc(title)}"
      title="${esc(title)}" tabindex="-1"${disabled ? " disabled" : ""}>${check}</button>`;
  });
  return `<div class="mta-skill-row">${pick}${columns.join("")}</div>`;
}

function setupTemplate(edit, projects, t = setupLanguage("en"), railIcon, share = false) {
  const providerNames = { default: t("T3 default", "T3 默认"), claude: "Claude", codex: "Codex" };
  const providerIcon = (key) => key === "default" ? "" : railIcon?.(key).outerHTML ?? icon(key);
  const rich = globalThis.CSS?.supports?.("appearance", "base-select");
  return `
    <header><h2 id="mta-setup-title">${edit ? t("Home Agent settings", "Home Agent 设置") : t("New Home Agent", "新建 Home Agent")}</h2>
      ${button("close", icon("x"), t("Close", "关闭"))}
    </header>
    <div class="mta-columns">
      <section>
        <label for="mta-name">${t("Home name", "Home 名称")}</label>
        <input id="mta-name" autocomplete="off" required maxlength="45" placeholder="${t("e.g. Personal or Work", "例如个人或公司")}">
        <div role="group" class="mta-faces" aria-label="${t("Avatar", "头像")}">
          ${portraits.map(({ name, zhName }, i) => button("face-" + i, avatar(i), t(name, zhName))).join("")}
        </div>
        <div class="mta-bar">
          <label for="mta-purpose">${t("Instructions", "指令")}</label>
          ${button("notes", t("Project notes", "项目说明"))}
        </div>
        <textarea id="mta-purpose" rows="3" placeholder="${t("How should this Home Agent help across its chats?", "说明这个 Home Agent 在各个对话中应如何与你配合。")}"></textarea>
        <div id="mta-notes-box" hidden>
          <div class="mta-bar"><label for="mta-notes">${t("Project notes", "项目说明")}</label><small>Markdown</small></div>
          <textarea id="mta-notes" rows="4" placeholder="${t("Describe how the projects work together.", "说明各个项目之间的关系和协作方式。")}"></textarea>
        </div>
        <div class="mta-bar"><span>${t("Home folder", "主文件夹")}</span><small>${icon("server")}${t("Local", "本地")}</small></div>
        <div role="group" class="mta-switch" id="mta-home-options" aria-label="${t("Home folder", "主文件夹")}" ${edit ? "hidden" : ""}>
          ${button("fresh", t("New folder", "新建文件夹"))}${button("existing", t("Existing T3 project", "现有 T3 项目"))}
        </div>
        <div class="mta-path" id="mta-home-box">
          <input id="mta-home" aria-describedby="mta-message" autocomplete="off" spellcheck="false" aria-label="${t("Home folder path", "主文件夹路径")}">
          ${edit ? icon("lock") : button("auto", icon("refresh"), t("Use suggested path", "使用建议路径"))}
        </div>
        <select id="mta-base" aria-label="${t("Existing T3 project", "现有 T3 项目")}" hidden>
          ${rich ? `<button type="button"><selectedcontent></selectedcontent>${icon("down")}</button>` : ""}
          <option value="">${projects.length ? t("Select a project", "选择项目") : t("No local T3 projects", "没有本地 T3 项目")}</option>
          ${homeChoices(projects, rich)}
        </select>
        <div class="mta-bar">
          <label for="mta-search">${t("Linked projects", "关联项目")} <small id="mta-count"></small></label>
          ${button("other", icon("folderPlus") + t("Other folders", "其他文件夹"))}
        </div>
        <div id="mta-manual" class="mta-path" hidden>
          <input id="mta-path" spellcheck="false" autocomplete="off" placeholder="${t("Enter a folder path", "输入文件夹路径")}" aria-label="${t("Other folder path", "其他文件夹路径")}">
          ${button("browse", icon("folder"), t("Browse for a folder", "浏览文件夹"))}${button("add", t("Add", "添加"))}
        </div>
        <div class="mta-picker" id="mta-projects">
          <div class="mta-search-row">${icon("search")}<input id="mta-search" type="search" placeholder="${t("Search local T3 projects", "搜索本地 T3 项目")}" autocomplete="off"></div>
          ${share ? `<div class="mta-skill-row mta-skill-head">
            <span><span>${t("Link project", "关联项目")}</span><span>${t("Share skills", "共享技能")} ${icon("right")}</span></span>
            ${skillProviders.map(k => `<span>${providerIcon(k)}${providerNames[k]}</span>`).join("")}
          </div>` : ""}
          <div role="group" id="mta-options" aria-label="${t("Available projects", "可选项目")}"></div>
        </div>
        ${share ? `<small id="mta-skill-hint">${t("Share only from trusted projects. Saving syncs skills locally with Node. Type $ in any chat using this home.",
          "请仅共享可信项目的技能。保存时由本地 Node 同步，使用此主文件夹的对话都可以输入 $ 选择技能。")}</small>` : ""}
        <div class="mta-bar"><span id="mta-provider-label">${t("Default provider", "默认提供商")}</span></div>
        <div class="mta-switch" id="mta-model" role="group" aria-labelledby="mta-provider-label">
          ${providers.map((k) => button(k, providerIcon(k) + providerNames[k])).join("")}
        </div>
      </section>
      <aside>
        <div class="mta-preview-title">${icon("sidebar")}${t("Sidebar preview", "侧栏预览")}</div>
        <div class="mta-rail-preview" id="mta-preview"></div>
        <div class="mta-bar"><span>${icon("doc")}AGENTS.md</span><small id="mta-status"></small></div>
        <div class="mta-code"><pre id="mta-file" aria-label="${t("Live AGENTS.md preview", "实时预览 AGENTS.md")}"></pre></div>
        <p id="mta-warning" hidden></p>
        <label id="mta-consent" hidden>
          <input type="checkbox" id="mta-confirm"><span class="mta-check">${icon("check")}</span>
          ${t("Update the existing AGENTS.md", "更新现有的 AGENTS.md")}
        </label>
        <div class="mta-bar"><span>${icon("folder")}${t("Home and linked projects", "Home 和关联项目")}</span>${button("paths", t("Show paths", "显示路径"))}</div>
        <div id="mta-folders"></div>
        <p id="mta-folder-hint">${t("Select projects to link to this Home. New chats start with a blank draft.", "选择要关联到此 Home 的项目。新对话会使用空白草稿。")}</p>
        <label id="mta-link-consent" hidden>
          <input type="checkbox" id="mta-allow-links"><span class="mta-check">${icon("check")}</span>
          ${edit ? t("Allow dispatch to selected Auto projects. Ask before adding new discoveries.", "允許派工至已選的自動探索專案。日後的新專案須先勾選。") :
            t("I’ve reviewed the existing T3 project links.", "我已确认现有的 T3 项目关联。")}
        </label>
      </aside>
    </div>
    <footer>
      <span id="mta-message" role="status"></span>
      ${button("cancel", t("Cancel", "取消"))}${button("save", edit ? t("Save changes", "保存更改") : t("Create Home Agent", "创建 Home Agent"))}
    </footer>`;
}

// A selection can start inside an input and finish on the backdrop. Chromium
// then targets the dialog itself with the click. Only act on explicit buttons.
function bindSetupActions(modal, invoke, keepOpen) {
  modal.addEventListener("click", (event) => {
    const control = event.target.closest("button[data-mta-action]");
    if (control && !control.disabled) invoke(control.dataset.mtaAction);
  });
  modal.addEventListener("cancel", (event) => {
    if (keepOpen()) event.preventDefault();
  });
}

function pressed(control, on) {
  control.setAttribute("aria-pressed", String(on));
  control.tabIndex = on ? 0 : -1;
}

// T3's segmented buttons move focus with the arrow keys. Only activating a
// button changes the selection (and can cause a different AGENTS.md to load).
function moveChoiceFocus(event) {
  const { target, key } = event;
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const search = target.id === "mta-search";
  const group = search ? target.closest(".mta-picker").querySelector("#mta-options")
    : target.closest(".mta-switch, .mta-faces, #mta-options");
  if (!group) return;
  const vertical = group.id === "mta-options";
  const sideways = vertical && !search && (key === "ArrowRight" || key === "ArrowLeft");
  const forward = key === (vertical && !sideways ? "ArrowDown" : "ArrowRight");
  const back = key === (vertical && !sideways ? "ArrowUp" : "ArrowLeft");
  if (!forward && !back && (search || !["Home", "End"].includes(key))) return;
  const all = [...group.querySelectorAll("button:enabled")];
  let buttons = all;
  if (sideways) {
    const row = target.closest(".mta-skill-row");
    if (!row) return;
    buttons = [...row.querySelectorAll("button:enabled")];
  } else if (vertical) {
    const column = button => button.dataset?.mtaAction?.split("-")[0] ?? "pick";
    buttons = all.filter(button => column(button) === column(target));
  }
  if (!buttons.length) return;
  const index = buttons.indexOf(target);
  const next = key === "Home" || (search && forward) ? 0 : key === "End" || search ? buttons.length - 1
    : (index + (forward ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  all.forEach(button => { button.tabIndex = button === buttons[next] ? 0 : -1; });
  buttons[next].focus();
}

function createSetup(api) {
  let active, refresh;
  function open(agent = null) {
    if (active?.open) return;
    if (api.canOperate?.() === false) return api.toast("This action is unavailable.");
    // The previous dialog's queued close event can leave its old title in the accessibility tree.
    active?.remove();
    const locale = api.locale?.();
    const t = setupLanguage(locale);
    const translateError = (message) => api.translate?.(message) ?? message;
    const projects = api.projects();
    const environmentId = api.environmentId;
    const projectFor = (projectId) => projects.find((p) => p.id === projectId);
    if (agent && !projectFor(agent.projectId)) {
      api.toast(t("This agent’s local project is unavailable.", "此智能体的本地项目不可用。"));
      return;
    }
    const chats = agent ? api.sidebarThreads(agent) : [];
    const basePath = trimPath(api.home || "");
    const occupied = new Set([...projects, ...api.agents()].map((p) => pathKey(p.path)));
    const modal = document.createElement("dialog");
    modal.className = "mta-setup";
    modal.lang = locale === "zh" ? "zh-CN" : "en";
    modal.setAttribute("aria-labelledby", "mta-setup-title");
    const share = api.skills?.available(agent);
    modal.innerHTML = setupTemplate(!!agent, projects, t, api.railIcon, share);
    /** @typedef {HTMLElement & Partial<Pick<HTMLInputElement, "value"|"checked"|"disabled"|"readOnly">>} SetupField */
    const get = (id) => /** @type {SetupField} */ (modal.querySelector("#mta-" + id));
    const action = (key) => /** @type {HTMLButtonElement} */ (modal.querySelector(`[data-mta-action="${key}"]`));
    const name = get("name"), path = get("home"), purpose = get("purpose"), notes = get("notes");
    const confirm = get("confirm");
    const allowLinks = get("allow-links");
    const folderHint = get("folder-hint").textContent;
    const notesButton = action("notes");
    notesButton.setAttribute("aria-controls", "mta-notes-box");
    action("other").setAttribute("aria-controls", "mta-manual");
    action("other").setAttribute("aria-expanded", "false");
    const shared = share ? new Set() : null;
    let state = null;
    const drafts = new Map();
    let face = agent?.avatar ?? api.agents().length % portraits.length;
    if (!Number.isInteger(face) || !pictures[face]) face = 0;
    let provider = providers.includes(agent?.provider) ? agent.provider : "default";
    let project, existing = false, original = null, originals = [], folders = [], options = [];
    const optIn = !agent || Array.isArray(agent.includedFolders);
    let automatic = new Map(), choices = new Set();
    const selected = () => [...automatic.values()].filter(f => choices.has(pathKey(f.path)) === optIn).concat(folders);
    function updateAutomatic(source) {
      automatic = new Map((source?.folders ?? []).filter(f => f.discovered).map(f => [pathKey(f.path), f]));
      for (const folder of folders) {
        const path = pathKey(folder.path);
        if (automatic.has(path)) optIn ? choices.add(path) : choices.delete(path);
      }
      folders = folders.filter(f => !automatic.has(pathKey(f.path)));
      get("folder-hint").textContent = automatic.size && !optIn
        ? t("Existing Auto projects keep memory access only. T3 still controls file access.",
            "舊有自動探索專案保留記憶存取，尚未授權派工。檔案存取權仍由 T3 控制。")
        : optIn ? t("Select projects to allow memory and task dispatch. T3 still controls file access.",
            "勾選專案才會納入記憶並允許派工。檔案存取權仍由 T3 控制。")
        : folderHint;
    }
    let edited = false;
    let request = 0, pending = false, saving = false, browsing = false, customPath = false;
    let readError = "", problem = "", showPaths = false;
    name.value = agent?.name || "";
    path.readOnly = !!agent;
    action("browse").hidden = !api.browse;
    active = modal;
    document.body.appendChild(modal);

    function suggested() {
      return suggestHome(basePath, name.value, occupied);
    }
    function data() {
      return {
        id: agent?.id, name: name.value.trim(), avatar: face, provider, projectId: project?.id,
        environmentId: project?.environmentId ?? environmentId, path: project?.path ?? path.value.replaceAll("\\", "/").replace(/\/+$/, ""),
        folders, originalFolders: originals,
        ...(optIn ? { includedFolders: [...choices].sort(), originalIncludedFolders: agent?.includedFolders } :
          automatic.size && allowLinks.checked ? {
            includedFolders: [...automatic.keys()].filter(key => !choices.has(key)).sort(), originalIncludedFolders: null,
          } : {}),
        excludedFolders: (optIn ? [...automatic.keys()].filter(key => !choices.has(key)) : [...choices]).sort(),
        originalExcludedFolders: agent?.excludedFolders ?? [],
        purpose: purpose.value.trim(), notes: notes.value,
        original,
      };
    }
    function needsLinkReview() {
      return !agent && existing && originals.length > 0;
    }
    function issue(d) {
      if (saving) return t("Saving…", "正在保存…");
      if (pending) return t("Reading AGENTS.md…", "正在读取 AGENTS.md…");
      if (browsing) return t("Choosing a folder…", "正在选择文件夹…");
      if (readError) return readError;
      return validation({ ...d, project, existing, platform: api.platform }, api.agents(), api.projects(), t);
    }
    function drawProjects(focus = 0) {
      const list = get("options");
      const query = get("search").value.trim().toLowerCase();
      const home = pathKey(data().path);
      const added = new Set(selected().map(f => pathKey(f.path)));
      const scroll = list.scrollTop;
      // Put saved links first without moving the row under the pointer on a click.
      options = mergeFolders([...automatic.values()], share ? originals : [], projects, folders)
        .filter(item => pathKey(item.path) !== home && (item.name + " " + item.path).toLowerCase().includes(query));
      const names = new Set(), duplicates = new Set();
      for (const { name } of options) (names.has(name) ? duplicates : names).add(name);
      list.innerHTML = options.map((item, i) => projectRow(item, i, {
        linked: added.has(pathKey(item.path)), auto: automatic.has(pathKey(item.path)),
        duplicate: duplicates.has(item.name), shared, disabled: pending || !!readError,
        focus: i === Math.min(focus, options.length - 1), t,
      })).join("") || `<small>${t("No matching projects.", "没有匹配的项目。")}</small>`;
      list.scrollTop = scroll;
    }
    function drawFolders(d) {
      const host = get("folders");
      const homeLabel = existing && !project ? t("Select a project", "选择项目") : d.path || t("Choose a folder", "选择文件夹");
      const scroll = host.scrollTop;
      const entries = [{ name: folderName(homeLabel), path: homeLabel }, ...selected()];
      host.classList.toggle("mta-show-paths", showPaths);
      host.innerHTML = entries.map((item, i) => {
        const title = esc(showPaths ? item.path : item.name);
        if (!i) return `<span title="${esc(homeLabel)}">${icon("folder")}<span>${title}</span><small>${t("Home", "主文件夹")}</small></span>`;
        const visual = showPaths ? icon("folder") : projectMark(item.name, item.path);
        const label = item.discovered ? t("Exclude from Memory: ", "从记忆中排除 ") : t("Remove ", "移除 ");
        return button("remove-" + (i - 1), visual + "<span>" + title + "</span>" + icon("x"), label + item.path);
      }).join("");
      host.scrollTop = scroll;
    }
    function preview() {
      const d = data();
      const error = issue(d);
      const file = instructions(original, d.name ? d : { ...d, name: t("New Home Agent", "新建 Home Agent") });
      const changed = original !== null && file !== original;
      const status = get("status");
      const waiting = existing && !project;
      const disabled = pending || !!readError || waiting;
      const available = !disabled && !saving;
      const links = selected();
      const linked = links.length;
      const count = linked + Number(agent ? agent.existing === true : !!project);
      get("preview").innerHTML = sidebarPreview(api, t, { ...d, count }, agent, chats);
      get("count").textContent = String(linked);
      portraits.forEach((_, i) => pressed(action("face-" + i), face === i));
      providers.forEach((p) => pressed(action(p), provider === p));
      const notesOpen = !get("notes-box").hidden;
      notesButton.innerHTML = notesOpen ? icon("up") + t("Hide notes", "收起说明") : icon(notes.value ? "pencil" : "plus") + t("Project notes", "项目说明");
      notesButton.setAttribute("aria-expanded", String(notesOpen));
      status.classList.toggle("mta-changed", changed || !!readError);
      status.classList.toggle("mta-waiting", pending || waiting);
      status.textContent = pending ? t("Reading…", "读取中…") : readError ? t("Unavailable", "不可用") : disabled ? t("Waiting", "等待选择")
        : original === null ? t("Live preview", "实时预览") : changed ? t("Modified", "已修改") : t("Unchanged", "未更改");
      const placeholder = !d.purpose && !d.notes && original === null
        ? `<span class="mta-ghost">\n## Purpose\n${t("Your description will appear here.", "填写的用途将显示在这里。")}</span>` : "";
      get("file").innerHTML = disabled ? esc(readError || (pending ? t("Reading AGENTS.md…", "正在读取 AGENTS.md…") : t("Select a project.", "请选择项目。")))
        : highlight(file) + placeholder;
      get("consent").hidden = !changed;
      const sections = readSections(original);
      const ambiguous = sections.notes?.duplicate || sections.purpose?.duplicate;
      const unlink = agent && api.homeActivity?.unlinkNotice?.(agent, links);
      const warning = unlink || (ambiguous ? t("Duplicate sections are read-only here. Edit them in Files.", "存在重复章节，在此处只能查看。请在文件面板中编辑。")
        : changed ? t("Review the changes above before saving.", "请在保存前检查上面的更改。") : "");
      get("warning").hidden = !warning;
      get("warning").textContent = warning;
      notes.disabled = !available || !!sections.notes?.duplicate;
      purpose.disabled = !available || !!sections.purpose?.duplicate;
      drawFolders(d);
      const message = get("message");
      message.classList.toggle("mta-error", !!problem || !!(error && d.name && !saving && !pending && !browsing && !waiting));
      const sharedCount = driver => links.filter(item => shared.has(skillKey(item, driver))).length;
      const hint = share && (agent.provider ?? "default") === provider
        ? t("Projects sharing skills", "共享技能的项目") + " · Claude " + sharedCount("claude") + " · Codex " + sharedCount("codex")
        : agent ? t("The default provider applies to new chats only.", "默认提供商仅用于新对话。")
        : existing ? t("Opens a blank chat.", "创建后将打开空白对话。")
        : t("Missing folders will be created automatically.", "不存在的文件夹将自动创建。");
      message.textContent = problem || (d.name || pending || saving ? error : "") || hint;
      get("link-consent").hidden = !needsLinkReview() && (optIn || !automatic.size);
      action("save").disabled = !!error || (changed && !confirm.checked) || (needsLinkReview() && !allowLinks.checked);
    }

    // Keep edits isolated when switching homes. Late reads must not be able to
    // populate or authorize the wrong project after a selection change.
    async function chooseHome(reuse, next) {
      if (!pending && !readError && (!existing || project)) {
        drafts.set(project?.id, { purpose: purpose.value, notes: notes.value, folders, choices });
      }
      const ticket = ++request;
      project = next;
      existing = reuse;
      original = null;
      readError = "";
      pending = !!project;
      originals = addedFolders(project);
      const draft = drafts.get(project?.id);
      const fallback = drafts.get(undefined);
      folders = draft?.folders ?? mergeFolders(originals, fallback?.folders || [])
        .filter((f) => !project || pathKey(f.path) !== pathKey(project.path));
      const savedChoices = optIn ? agent?.includedFolders : agent?.excludedFolders;
      choices = draft?.choices ?? new Set((savedChoices ?? []).map(pathKey));
      allowLinks.checked = false;
      updateAutomatic(project);
      purpose.value = "";
      notes.value = "";
      confirm.checked = false;
      get("base").hidden = !!agent || !existing;
      get("base").value = project ? String(projects.indexOf(project)) : "";
      get("base").title = project?.path || "";
      get("home-box").hidden = existing && !agent;
      path.value = agent ? project.path : customPath ? path.value : suggested();
      path.title = path.value;
      pressed(action("fresh"), !existing);
      pressed(action("existing"), existing);
      get("search").value = "";
      drawProjects();
      preview();
      if (project) {
        try {
          if (share) {
            state = await api.skills.load(agent);
            if (!modal.isConnected || ticket !== request) return;
            for (const source of state?.sources ?? []) shared.add(skillKey(source, source.provider));
          }
          const file = await api.read(project);
          if (!modal.isConnected || ticket !== request) return;
          if (file !== null && typeof file !== "string") throw new Error(t("Unable to read AGENTS.md.", "无法读取 AGENTS.md。"));
          original = file;
        } catch (error) {
          if (!modal.isConnected || ticket !== request) return;
          readError = error?.message ? translateError(error.message) : t("Unable to read AGENTS.md.", "无法读取 AGENTS.md。");
        }
      }
      pending = false;
      if (share) drawProjects();
      const parsed = readSections(original);
      purpose.value = draft?.purpose ?? parsed.purpose?.value ?? (original == null && agent ? agent.purpose : null) ?? fallback?.purpose ?? "";
      notes.value = draft?.notes ?? parsed.notes?.value ?? fallback?.notes ?? "";
      get("file").scrollTop = 0;
      preview();
    }
    function addPath(raw) {
      const value = trimPath(raw);
      if (!validPath(value)) throw new Error(t("Enter an absolute folder path.", "请输入文件夹的绝对路径。"));
      if (pathKey(value) === pathKey(data().path)) throw new Error(t("The home folder is already included.", "主文件夹已包含在内。"));
      if (selected().some((f) => pathKey(f.path) === pathKey(value))) throw new Error(t("This folder is already linked.", "此文件夹已关联。"));
      const known = projects.find((p) => pathKey(p.path) === pathKey(value));
      edited = true;
      allowLinks.checked = false;
      if (automatic.has(pathKey(value))) {
        if (optIn) choices.add(pathKey(value));
        else choices.delete(pathKey(value));
      }
      else folders = mergeFolders(folders, [known || { name: folderName(value), path: value }]);
      get("path").value = "";
      get("manual").hidden = true;
      action("other").setAttribute("aria-expanded", "false");
      if (share) get("search").value = "";
      drawProjects();
      if (share) {
        const index = options.findIndex(item => pathKey(item.path) === pathKey(value));
        action("pick-" + index)?.scrollIntoView({ block: "nearest" });
      }
      // Keep keyboard shortcuts inside the dialog after hiding the path field.
      action("other").focus({ preventScroll: true });
    }
    async function save() {
      const d = data();
      const file = instructions(original, d);
      if (issue(d) || (d.original !== null && d.original !== file && !confirm.checked) ||
          (needsLinkReview() && !allowLinks.checked)) return preview();
      if (project) {
        const latest = api.projects().find((p) => p.id === project.id && p.path === project.path);
        if (!latest || JSON.stringify(addedFolders(latest)) !== JSON.stringify(originals)) {
          throw new Error(t("This project changed in T3. Reopen the dialog to review its folders.", "此项目已在 T3 中更改。请重新打开此窗口，检查文件夹列表。"));
        }
      }
      if (get("path").value.trim() && !get("manual").hidden) {
        throw new Error(t("Add or clear the folder path before saving.", "请先添加文件夹或清空路径，再保存更改。"));
      }
      saving = true;
      modal.inert = true;
      preview();
      try {
        const { notes: _notes, ...input } = d;
        const sources = share ? skillSources(selected(), shared) : [];
        await api.save({ ...input, instructions: file });
        // Save also refreshes new or removed skills in trusted source folders.
        if (sources.length || state?.sources.length) {
          try {
            const count = await api.skills.apply({ ...agent, excludedFolders: d.excludedFolders }, sources, state?.revision);
            api.skillNotice(count);
          } catch (error) {
            // A project update has already committed. Require a new snapshot
            // before retrying instead of replaying an older folder list.
            readError = t("Agent saved. Reopen settings to retry Skills.", "智能体已保存。请重新打开设置以重试技能同步。");
            throw new Error(readError + " " + error.message);
          }
        }
        modal.close();
      } finally {
        modal.inert = false;
        saving = false;
      }
    }


    async function route(key) {
      if (saving) return;
      problem = "";
      const [actionName, index] = key.split("-");
      if (["auto", "face", "default", "claude", "codex", "pick", "remove"].includes(actionName)) edited = true;
      switch (actionName) {
        case "close":
        case "cancel":
          return modal.close();
        case "save":
          return save();
        case "fresh":
        case "existing": {
          if (existing === (key === "existing")) return;
          void chooseHome(!existing);
          (existing ? get("base") : path).focus();
          return;
        }
        case "auto":
          customPath = false;
          path.value = suggested();
          path.title = path.value;
          drawProjects();
          path.focus();
          break;
        case "face":
          face = Number(index);
          break;
        case "default":
        case "claude":
        case "codex":
          provider = key;
          break;
        case "claudeshare":
        case "codexshare": {
          const item = options[Number(index)];
          if (!item || !share || pending || readError || !selected().some(f => pathKey(f.path) === pathKey(item.path))) return;
          const entry = skillKey(item, actionName === "claudeshare" ? "claude" : "codex");
          if (!shared.delete(entry)) shared.add(entry);
          edited = true;
          action(key).setAttribute("aria-checked", String(shared.has(entry)));
          break;
        }
        case "notes":
          get("notes-box").hidden = !get("notes-box").hidden;
          if (!get("notes-box").hidden) notes.focus();
          break;
        case "other":
          get("manual").hidden = !get("manual").hidden;
          action("other").setAttribute("aria-expanded", String(!get("manual").hidden));
          if (!get("manual").hidden) get("path").focus();
          break;
        case "add":
          addPath(get("path").value);
          break;
        case "browse": {
          if (browsing) return;
          const ticket = request;
          browsing = true;
          preview();
          try {
            const value = await api.browse();
            if (value && modal.isConnected && ticket === request) addPath(value);
          } finally {
            browsing = false;
          }
          break;
        }
        case "paths":
          showPaths = !showPaths;
          action("paths").textContent = showPaths ? t("Show names", "显示名称") : t("Show paths", "显示路径");
          break;
        case "pick":
        case "remove": {
          if (share && (pending || readError)) return;
          const target = (actionName === "pick" ? options : selected())[Number(index)];
          if (!target) return;
          const id = pathKey(target.path);
          // Relinking a folder must not silently restore a previous opt-in.
          for (const driver of skillProviders) shared?.delete(skillKey(target, driver));
          allowLinks.checked = false;
          if (automatic.has(id)) {
            if (!choices.delete(id)) choices.add(id);
          } else {
            choices.delete(id);
            const kept = folders.filter((f) => pathKey(f.path) !== id);
            folders = kept.length === folders.length ? mergeFolders(kept, [target]) : kept;
          }
          drawProjects(actionName === "pick" ? Number(index) : 0);
          preview();
          // Rebuilding the lists also removes the focused control. Keep the
          // keyboard in the same list, even after removing its last entry.
          const entries = actionName === "pick" ? options : selected();
          const next = action(actionName + "-" + Math.min(Number(index), entries.length - 1));
          (next || (actionName === "pick" ? get("search") : action("paths"))).focus({ preventScroll: true });
          return;
        }
      }
      preview();
    }

    function invoke(key) {
      route(key).catch((error) => {
        problem = error?.message ? translateError(error.message) : t("This action could not be completed.", "无法完成此操作。");
        preview();
      });
    }
    bindSetupActions(modal, invoke, () => {
      if (saving || browsing || pending) return true;
      if (!edited) return false;
      get("message").textContent = t("Use Cancel or × to discard your changes.", "如需放弃更改，请点击“取消”或 ×。");
      return true;
    });
    get("options").addEventListener("focusin", ({ target }) => {
      const previous = get("options").querySelector('button[tabindex="0"]');
      if (previous instanceof HTMLElement) previous.tabIndex = -1;
      if (target instanceof HTMLElement) target.tabIndex = 0;
    });
    modal.addEventListener("input", ({ target }) => {
      if (saving || target === get("base")) return;
      if (target === get("search")) {
        get("options").scrollTop = 0;
        return drawProjects();
      }
      edited = true;
      problem = "";
      if (target === path) customPath = true;
      if (target === path || (target === name && !customPath && !project)) {
        if (!customPath) path.value = suggested();
        path.title = path.value;
        drawProjects();
      }
      if (target === purpose || target === notes) confirm.checked = false;
      preview();
      if (target === notes || (target === purpose && original && !readSections(original).purpose)) {
        get("file").scrollTop = get("file").scrollHeight;
      } else if (target === purpose) get("file").scrollTop = 0;
    });
    get("base").addEventListener("change", () => {
      edited = true;
      problem = "";
      const choice = get("base").value;
      void chooseHome(true, choice ? projects[Number(choice)] : undefined);
    });
    modal.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing || (event.target instanceof Element && event.target.closest("option"))) return;
      if (event.key !== "Enter") return moveChoiceFocus(event);
      if (event.repeat) return;
      if (event.target === get("path")) {
        event.preventDefault();
        invoke("add");
      } else if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        invoke("save");
      }
    });
    // A repository may appear while settings are open. Keep any unsaved
    // choices and the focused path. Only discoveries may change silently.
    refresh = () => {
      if (!modal.open || saving || !project || api.environmentId !== environmentId) return;
      const latest = api.projects().find(p => p.id === project.id && p.path === project.path);
      if (!latest || JSON.stringify(latest.folders) === JSON.stringify(project.folders)) return;
      const [kind, i] = (document.activeElement?.getAttribute("data-mta-action") ?? "").split("-");
      const entries = () => ["pick", "claudeshare", "codexshare"].includes(kind) ? options : kind === "remove" ? selected() : [];
      const focused = entries()[Number(i)];
      project.folders = latest.folders;
      if (!optIn) allowLinks.checked = false;
      updateAutomatic(latest);
      drawProjects();
      preview();
      if (focused) {
        const index = entries().findIndex(f => pathKey(f.path) === pathKey(focused.path));
        (action(kind + "-" + index) || action("pick-" + index) || get("search")).focus();
      }
    };
    modal.addEventListener("close", () => {
      request++;
      modal.remove();
      if (active === modal) active = refresh = null;
    });
    void chooseHome(!!agent, agent && projectFor(agent.projectId));
    modal.showModal();
    name.focus();
  }
  return { open, avatar, projectMark, refresh: () => refresh?.() };
}

module.exports = {
  createSetup, projectRow, skillSources, skillKey, instructions, readSections, validPath, validation, mergeFolders, addedFolders,
  setupLanguage, setupTemplate, homeChoices, homePathError, suggestHome, bindSetupActions, sidebarPreview, moveChoiceFocus,
};
