"use strict";

// GTProvider writes the active catalog to <html lang>, including when the
// system language changes. Do not infer a second language from navigator.
function language(tag) {
  return /^zh(?:[-_](?:hans(?:[-_]\w+)?|cn|sg))?$/i.test(tag) ? "zh" : "en";
}

const zh = {
  "New Home Agent": "新建 Home Agent",
  "Go to Home Agent": "前往 Home Agent",
  "Home Agent settings": "Home Agent 设置",
  "Remove Home Agent": "移除 Home Agent",
  "Home activity": "Home 活动",
  "New topic": "另开话题",
  "Back to project chat": "返回项目对话",
  "Start main chat": "新建主对话",
  "Close main chat": "关闭主对话",
  "Closed chats": "已关闭的对话",
  "Archived chats…": "已归档的对话…",
  "Expand Homes": "展开 Home 列表",
  "Collapse Homes": "收起 Home 列表",
  "Home only": "仅限 Home",
  "New agent": "新建智能体",
  "New chat": "新对话",
  Draft: "草稿",
  "Make main": "设为主对话",
  "Completed · unread": "已完成 · 未读",
  "Needs attention": "需要处理",
  "In progress": "进行中",
  Subagent: "子智能体",
  Pin: "置顶",
  Unpin: "取消置顶",
  "Mark unread": "标为未读",
  main: "主对话",
  "Expand chats": "展开对话",
  "Collapse chats": "收起对话",
  "Agent settings": "智能体设置",
  "Open folder": "打开文件夹",
  "Project unavailable": "项目不可用",
  Memory: "记忆",
  Tasks: "任务",
  "Open main chat": "打开主对话",
  Archive: "归档",
  Delete: "删除",
  "Delete…": "删除…",
  'Archive thread "{title}"?': '要归档对话“{title}”吗？',
  'Delete draft "{title}"?': '要删除草稿“{title}”吗？',
  'Delete thread "{title}"?\nThis permanently clears conversation history for this thread.':
    '要删除对话“{title}”吗？\n这会永久清除该对话的历史记录。',
  "The agent will leave this sidebar. Its T3 project, chats and files will stay in place.":
    "移除后，T3 项目、对话和文件将保留。",
  "Track as task": "跟踪为任务",
  "This action is unavailable.": "此操作不可用。",
  "T3 couldn't complete this action. Check access and try again.":
    "T3 无法完成操作。请检查访问权限并重试。",
  "Unable to read saved agent settings.": "无法读取已保存的智能体设置。",
  "This agent has been removed.": "此智能体已移除。",
  "This chat isn't available. Open it in T3 or start a new chat.":
    "此对话不可用。请在 T3 中打开它或新建对话。",
  "T3 couldn't open this chat.": "T3 无法打开此对话。",
  "Restore this project in T3 first.": "请先在 T3 中恢复此项目。",
  "The new draft couldn't be opened.": "无法打开新草稿。",
  "Provider unavailable. Choose a model in T3 before sending.":
    "模型服务不可用。发送前请先在 T3 中选择模型。",
  "Chat is no longer available.": "对话已不可用。",
  "Environment changed. Reopen this view.": "环境发生变化。请重新打开此视图。",
  "Environment changed. Check the project in T3.": "环境发生变化。请在 T3 中检查项目。",
  "AGENTS.md has pending edits in Files. Save them and reopen settings.":
    "AGENTS.md 在文件面板中有待保存的更改。请先保存，再重新打开设置。",
  "AGENTS.md can't be safely loaded. Open the file in T3.":
    "无法安全加载 AGENTS.md。请在 T3 中打开文件。",
  "Environment changed.": "环境发生变化。",
  "Reopen agent settings.": "请重新打开智能体设置。",
  "Use Existing T3 project for this folder.": "请在现有 T3 项目中选择此文件夹。",
  "Project unavailable or moved. Check the folder in T3.": "项目不可用或已移动。请在 T3 中检查文件夹。",
  "This project already has an agent.": "此项目已有智能体。",
  "AGENTS.md changed. Reopen settings to review the latest file.":
    "AGENTS.md 已更改。请重新打开设置以查看最新文件。",
  "This folder has an AGENTS.md. Choose the newly added project under Existing T3 project to review it.":
    "此文件夹中已有 AGENTS.md。请从现有 T3 项目中选择刚添加的项目以查看内容。",
  "Linked folders changed in T3. Reopen to review them.":
    "T3 中的关联文件夹已更改。请重新打开设置进行确认。",
  "Folders updated. AGENTS.md changed. Reopen to review it.":
    "文件夹已更新。AGENTS.md 已更改。请重新打开设置并检查文件。",
  "Return to the normal composer before adding a reference.": "请先返回常规输入框，再添加引用。",
  "Chat changed.": "对话已切换。",
  "Open a chat in the main folder to edit AGENTS.md.": "请在主文件夹内打开对话以编辑 AGENTS.md。",
  "This folder already has AGENTS.md. Add it as a project in T3 first.":
    "此文件夹已有 AGENTS.md，请先将其添加为 T3 项目。",
  "Cannot identify this provider’s memory folder.": "无法确定此模型服务的记忆文件夹。",
  "Could not read native memory.": "无法读取原生记忆。",
  "Some native memories are unavailable or incomplete.": "部分原生记忆不可用或不完整。",
  "An absolute project path is required.": "请使用项目的绝对路径。",
  "Multiple project paths match the same Claude memory folder.":
    "多个项目路径对应同一个 Claude 记忆文件夹。",
  "Native memory is unavailable for this provider.": "该模型服务不支持查看原生记忆。",
};

function translate(text, locale) {
  if (locale !== "zh") return text;
  if (text?.startsWith("Home Agent created. ")) return "Home Agent 已创建。" + translate(text.slice(20), locale);
  return Object.hasOwn(zh, text) ? zh[text] : text;
}
module.exports = { language, translate };
