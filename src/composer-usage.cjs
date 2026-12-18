// Shipped in the copied ChatView bundle. Read T3's grouped limitReading results
// so model selection, pooling, rounding and the Used/Left preference stay native.
function composerLimit(groups) {
  let weekly;
  for (const { limits, weeklyLimits } of groups) {
    for (const limit of limits) {
      const { window, displayed, tone } = limit.reading;
      if (!Number.isFinite(displayed)) continue;
      const duration = window.windowDurationMins ?? window.members?.[0]?.window.windowDurationMins;
      const fiveHour = duration ? duration === 300
        : /^(five_hour|5h)$/.test(window.id) || /^5\s*(h|hours?)$/i.test(window.label);
      if (fiveHour) {
        return { label: "5h", displayed, tone };
      }
      if (!weekly && weeklyLimits.includes(limit) && (!duration || duration === 10080)) {
        weekly = { label: "7d", displayed, tone };
      }
    }
  }
  return weekly;
}

function createComposerUsage(React, Popover, Trigger, Popup, Usage, Context, pickLimit) {
  const h = React.createElement;
  const Scope = React.createContext(null);

  function Indicator({ picker }) {
    const scope = React.useContext(Scope);
    const id = React.useId();
    const panel = React.useRef(null);
    // The composer can select a different provider before a draft has a thread.
    const props = {
      ...scope,
      environmentId: picker.environmentId,
      providerInstanceId: picker.selectedInstanceId,
      model: picker.selectedModel,
      providers: scope?.providers ?? picker.providerInstanceEntries.map((entry) => entry.snapshot),
      sources: scope?.sources ?? [],
    };
    const context = scope?.contextWindow;
    const hidden = picker.composerControlsHidden;
    const percent = context?.maxTokens > 0 && Number.isFinite(context.usedPercentage)
      ? Math.min(100, Math.max(0, Math.round(context.usedPercentage)))
      : null;

    function renderSummary(groups, showUsed, hasLimits) {
      const empty = !hasLimits && !context;
      const limit = pickLimit(groups);
      const zh = /^zh(?:-(?:CN|Hans|SG))?$/i.test(globalThis.document?.documentElement.lang);
      const label = zh ? [
        context && (percent === null ? "上下文" : "上下文已使用 " + percent + "%"),
        limit ? limit.label + (showUsed ? " 已使用 " : " 剩余 ") + limit.displayed + "%"
          : hasLimits && "用量限制",
      ].filter(Boolean).join(" · ") || "暂无用量数据" : [
        context && (percent === null ? "Context" : "Context " + percent + "% used"),
        limit ? limit.label + " " + limit.displayed + (showUsed ? "% used" : "% left")
          : hasLimits && "Usage limits",
      ].filter(Boolean).join(" · ") || "Usage not reported yet";
      const circle = { cx: 8, cy: 8, r: 6.25, fill: "none", stroke: "currentColor", strokeWidth: 2.4 };
      return h(Popover, { key: JSON.stringify([props.threadKey, props.providerInstanceId, hidden]) },
        h(Trigger, {
          type: "button", disabled: hidden, className: "composer-usage", "aria-label": label, title: label,
          // Include the entire trigger in T3's fixed-width footer measurement.
          "data-resting-controls-separator": "",
        },
          h("svg", { viewBox: "0 0 16 16", "aria-hidden": true },
            h("circle", { ...circle, opacity: 0.28 }),
            percent > 0 && h("circle", {
              ...circle, transform: "rotate(-90 8 8)", pathLength: 100,
              strokeDasharray: percent + " 100",
              "data-tone": percent >= 90 ? "error" : percent >= 80 ? "warning" : undefined,
            }),
          ),
          limit && h("span", { className: "composer-usage-limit" },
            limit.label, " ", h("span", { "data-tone": limit.tone }, limit.displayed + "%"),
          ),
        ),
        h(Popup, {
          // Focusing a usage row opens its tooltip, which consumes the first Escape.
          ref: panel, initialFocus: panel, side: "top", sideOffset: 8, width: empty ? "auto" : "md", padding: empty ? "compact" : "none",
          "aria-label": label, "data-composer-usage-panel": "",
        },
          empty && h("span", { className: "text-xs text-muted-foreground" }, label),
          context && h(Context, { usage: context, composerHeading: id + "-context" }),
          hasLimits && h(Usage, { ...props, composerHeading: id + "-usage" }),
        ),
      );
    }

    return h(Usage, { ...props, renderComposerSummary: renderSummary });
  }

  // Scope the readings to this ChatView, including when several threads stay mounted.
  function wrap(children, environmentId, threadKey, usage) {
    return h(Scope.Provider, { value: { environmentId, threadKey, ...usage } }, children);
  }

  return { Indicator, wrap };
}

module.exports = { composerLimit, createComposerUsage };
