"use strict";

// Runs in the main document before the app registers its keyboard shortcuts.
// The desktop overlay owns the caption buttons. There is no DOM click on X.
function installCloseConfirmation(view, build, loadConfirm, language) {
  if (view !== view.top || view.opener || view.desktopBridge?.getClientPlatform?.() !== "win32") return;

  const doc = view.document;
  let asking = false;
  let fallback;
  let checking = false;
  let confirmed = false;
  let navigating = false;
  let menuFrame;

  function quit() {
    confirmed = true;
    view.close();
    // A later X must still be protected if the desktop refused to close.
    view.setTimeout(() => { confirmed = false; }, 1000);
  }

  async function ask() {
    if (asking || fallback?.open) return;
    asking = true;
    const zh = language(doc.documentElement.lang) === "zh";
    const title = zh ? "退出 T3 Code？" : "Quit T3 Code?";
    const detail = zh
      ? "退出会中断正在运行的智能体和终端进程。"
      : "Quitting will interrupt any running agents and terminal processes.";
    try {
      const request = await loadConfirm();
      const answer = request(title + "\n" + detail, { variant: "destructive", initialFocus: "cancel" }, view);
      if (answer !== undefined) {
        if (await answer) quit();
        return;
      }
    } catch {
      // The desktop may still be booting or recovering from a broken bundle.
    } finally {
      asking = false;
    }

    // No mounted ConfirmDialogHost. Keep Cancel safe even on the startup screen.
    fallback?.remove();
    const box = doc.createElement("dialog");
    box.className = "desk-quit dialog-glass";
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-labelledby", "desk-quit-title");
    box.setAttribute("aria-describedby", "desk-quit-detail");
    box.innerHTML = `
      <h2 id="desk-quit-title">${title}</h2>
      <p id="desk-quit-detail">${detail}</p>
      <footer>
        <button type="button" autofocus>${zh ? "取消" : "Cancel"}</button>
        <button type="button" data-quit>${zh ? "退出" : "Quit"}</button>
      </footer>`;
    box.onclose = () => {
      box.remove();
      if (fallback === box) fallback = null;
    };
    box.querySelector("[autofocus]").onclick = () => box.close();
    box.querySelector("[data-quit]").onclick = () => {
      box.close();
      quit();
    };
    (doc.body ?? doc.documentElement).append(box);
    fallback = box;
    box.showModal();
  }

  // Renderer navigations announce themselves synchronously. A change of chat
  // uses history.pushState and must never arm a bypass for the next X.
  view.navigation?.addEventListener("navigate", (event) => {
    if (event.navigationType !== "reload" && event.destination?.sameDocument !== false) return;
    navigating = true;
    queueMicrotask(() => { navigating = false; });
  });

  // Native Reload and Close both send beforeunload. On Windows Electron
  // activates the frame tree for Close, but not Reload. Only arm a fresh,
  // empty same-origin frame on the menu/accelerator gesture. The main frame
  // itself may still be active from typing, so it cannot distinguish them.
  function clearMenuFrame() {
    menuFrame?.remove();
    menuFrame = null;
  }
  view.addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.repeat) return;
    clearMenuFrame();
    const menu = event.key === "Alt" && !event.ctrlKey && !event.shiftKey;
    const reload = event.ctrlKey && !event.altKey && event.code === "KeyR";
    if ((menu || reload) && doc.body) {
      menuFrame = doc.createElement("iframe");
      menuFrame.hidden = true;
      doc.body.append(menuFrame);
    }
  }, true);
  view.addEventListener("pointerdown", clearMenuFrame, true);

  // T3 also force-reloads when index.html is published or the user changes
  // frontends. Check the local entry point only on an ambiguous unload. Never
  // let a changed build authorize closing the window.
  async function checkBuild() {
    const alreadyOpen = asking || fallback?.open;
    try {
      const response = await view.fetch("/index.html", { cache: "no-store", signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const html = await response.text();
        if (html.includes("</head>") && !html.includes('data-desk-build="' + build + '"')) {
          view.location.reload();
          return;
        }
      }
    } catch {
      // A missing/unreadable frontend must not defeat the close confirmation.
    } finally {
      checking = false;
    }
    if (!alreadyOpen) void ask();
  }

  view.addEventListener("beforeunload", (event) => {
    if (confirmed || navigating) {
      confirmed = false;
      return;
    }
    if (menuFrame) {
      const reload = menuFrame.contentWindow?.navigator.userActivation?.hasBeenActive === false;
      clearMenuFrame();
      if (reload) return;
    }
    event.preventDefault();
    event.returnValue = false;
    if (!checking) {
      checking = true;
      void checkBuild();
    }
  });
}

module.exports = { installCloseConfirmation };
