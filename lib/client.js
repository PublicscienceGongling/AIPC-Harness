/**
 * 精确屏幕控制（Precise Screen Control）— client half (runs inside the DSH Web GUI module loader).
 *
 * Adds:
 *   1. a one-click "精确屏幕控制" switch in the composer tool row (pause / resume AI input control;
 *      the same flag the Ctrl+Alt+F12 hotkey toggles);
 *   2. a Settings → 精确屏幕控制 section: choose direct/assist/confirm mode, frame thickness,
 *      assist timings, confirm timeout, screenshot size, check for updates, pause/resume.
 */
window.__ModuleLoader__.load({
  id: "dsh-screen-control",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require("react");
    var PACKAGE_ID = "dsh-screen-control";
    var STATE_PATH = "/aipc-harness/state";
    var SETTINGS_PATH = "/aipc-harness/settings";
    var UPDATE_PATH = "/aipc-harness/update";
    var STYLE_ID = PACKAGE_ID + "-ui-styles";
    var RELEASES_URL = "https://github.com/PublicscienceGongling/AIPC-Harness/releases";
    var inject = ["slots"];
    var SIDEBAR_PANEL_SLOT = "sidebar.panellist";
    var MAIN_SLOT = "main";
    var MAIN_PANEL_ID = "aipc-harness";
    var isZh = true;
    try {
      var lang = (typeof navigator !== "undefined" && navigator && navigator.language) || "zh";
      isZh = String(lang).toLowerCase().indexOf("zh") === 0;
    } catch (error) { isZh = true; }

    var COPY = {
      zh: {
        pillOn: "精确屏幕控制：开启",
        pillPaused: "精确屏幕控制：已暂停",
        pillLoading: "精确屏幕控制…",
        pillError: "精确屏幕控制：宿主不可达",
        pillTitle: "一键暂停/恢复 AI 的鼠标键盘控制（与 Ctrl+Alt+F12 相同）",
        nav: "精确屏幕控制",
        title: "精确屏幕控制",
        version: "版本",
        mode: "控制模式",
        modeDirect: "直控（立即执行，DSH 可接管输入）",
        modeAssist: "协同（推荐：先检测用户是否在操作，空闲才执行）",
        modeConfirm: "确认（每个键鼠动作先弹窗确认）",
        modeHint: "协同模式下若用户持续操作，动作会等待后返回 blocked；确认模式默认 10 秒未确认即拒绝。",
        frameThickness: "红框粗细 (px)",
        frameThicknessHint: "1–40，默认 3；修改后红框进程会重启以应用新粗细。",
        linger: "动作后红框停留 (ms)",
        idle: "用户空闲阈值 (ms)",
        idleHint: "协同模式：用户最近这么久没有输入才执行。",
        wait: "等待用户空闲上限 (ms)",
        confirmTimeout: "确认弹窗超时 (ms)",
        maxEdge: "截图长边上限 (px)",
        maxEdgeHint: "默认 1600；0 表示不缩放。",
        hover: "点击前悬停 (ms)",
        press: "鼠标按下保持 (ms)",
        typeMin: "键入最小间隔 (ms)",
        typeMax: "键入最大间隔 (ms)",
        save: "保存设置",
        saving: "正在保存…",
        saved: "已保存，立即生效。",
        saveFailed: "保存失败：",
        paused: "已暂停 AI 控制",
        active: "AI 控制运行中",
        togglePause: "暂停 AI 控制",
        resume: "恢复 AI 控制",
        checkUpdate: "检查更新",
        checking: "正在检查…",
        updateCurrent: "当前版本：",
        updateLatest: "最新版本：",
        updateNew: "有可用更新：",
        updateUpToDate: "已是最新版本。",
        updateFailed: "检查失败：",
        openReleases: "打开 Releases 页面",
        loadFailed: "无法读取设置：",
        reload: "重试",
      },
      en: {
        pillOn: "Precise Screen Control: on",
        pillPaused: "Precise Screen Control: paused",
        pillLoading: "Precise Screen Control…",
        pillError: "Precise Screen Control: host unreachable",
        pillTitle: "One-click pause/resume of AI mouse & keyboard control (same as Ctrl+Alt+F12)",
        nav: "Precise Screen Control",
        title: "Precise Screen Control",
        version: "Version",
        mode: "Control mode",
        modeDirect: "Direct (act immediately; DSH may take over input)",
        modeAssist: "Assist (recommended: wait for the user to be idle first)",
        modeConfirm: "Confirm (ask before every mouse/keyboard action)",
        modeHint: "In assist mode actions wait and then return blocked while the user is active; confirm mode denies after the timeout.",
        frameThickness: "Frame thickness (px)",
        frameThicknessHint: "1-40, default 3; changing it restarts the frame process.",
        linger: "Frame linger after action (ms)",
        idle: "User idle threshold (ms)",
        idleHint: "Assist mode: only act after the user has been idle this long.",
        wait: "Max wait for idle (ms)",
        confirmTimeout: "Confirm timeout (ms)",
        maxEdge: "Screenshot max edge (px)",
        maxEdgeHint: "Default 1600; 0 disables downscaling.",
        hover: "Hover before click (ms)",
        press: "Mouse press hold (ms)",
        typeMin: "Typing min delay (ms)",
        typeMax: "Typing max delay (ms)",
        save: "Save settings",
        saving: "Saving…",
        saved: "Saved and applied.",
        saveFailed: "Save failed: ",
        paused: "AI control is paused",
        active: "AI control is active",
        togglePause: "Pause AI control",
        resume: "Resume AI control",
        checkUpdate: "Check for updates",
        checking: "Checking…",
        updateCurrent: "Current: ",
        updateLatest: "Latest: ",
        updateNew: "Update available: ",
        updateUpToDate: "You are up to date.",
        updateFailed: "Check failed: ",
        openReleases: "Open releases page",
        loadFailed: "Could not load settings: ",
        reload: "Retry",
      },
    };
    function copy() { return isZh ? COPY.zh : COPY.en; }

    var CSS = [
      ".aipc-pill{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px;border:none;",
      "border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;",
      "font-weight:500;line-height:20px;cursor:pointer;white-space:nowrap;user-select:none}",
      "@media (hover:hover){.aipc-pill:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover)}}",
      ".aipc-pill:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent);outline-offset:1px}",
      ".aipc-pill[disabled]{opacity:.6;cursor:progress}",
      ".aipc-dot{width:6px;height:6px;border-radius:999px;flex:none;background:var(--dsw-alias-state-idle-primary)}",
      ".aipc-pill[data-on='1'] .aipc-dot{background:var(--dsw-alias-state-success-primary);",
      "box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 22%,transparent)}",
      ".aipc-pill[data-on='0'] .aipc-dot{background:var(--dsw-alias-state-warn-primary)}",
      ".aipc-main{padding:20px 24px 48px;overflow:auto;height:100%}",
      ".aipc-set{display:flex;flex-direction:column;gap:10px;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary)}",
      ".aipc-set h2{font-size:16px;margin:0 0 4px}",
      ".aipc-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:10px}",
      ".aipc-card h3{font-size:13px;margin:0;font-weight:600}",
      ".aipc-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}",
      ".aipc-field{display:flex;flex-direction:column;gap:2px;min-width:180px;flex:1 1 220px}",
      ".aipc-field label{font-weight:500}",
      ".aipc-field small{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.4}",
      ".aipc-input{height:30px;padding:0 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit}",
      ".aipc-select{height:30px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit;padding:0 6px}",
      ".aipc-btn{display:inline-flex;align-items:center;height:28px;padding:0 12px;font:inherit;font-size:12px;cursor:pointer;",
      "border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-brand-primary);",
      "box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary) 42%,transparent)}",
      ".aipc-btn[disabled]{opacity:.5;cursor:not-allowed}",
      ".aipc-btn--quiet{color:var(--dsw-alias-label-secondary);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l1)}",
      ".aipc-msg{font-size:12px}.aipc-ok{color:var(--dsw-alias-state-success-primary)}.aipc-err{color:var(--dsw-alias-state-error-primary)}",
      ".aipc-muted{color:var(--dsw-alias-label-secondary);font-size:12px}",
      "@media (prefers-reduced-motion:reduce){.aipc-pill,.aipc-dot{transition:none}}",
    ].join("");

    function installStyles() {
      try {
        if (typeof document === "undefined") return;
        var element = document.getElementById(STYLE_ID);
        if (element === null) {
          element = document.createElement("style");
          element.id = STYLE_ID;
          document.head.appendChild(element);
        }
        if (element.textContent !== CSS) element.textContent = CSS;
      } catch (error) { /* styling is optional */ }
    }

    function apiUrl(path) {
      var relative = String(path).replace(/^\/+/, "");
      try {
        if (typeof document === "undefined") return "/" + relative;
        return new URL(relative, document.baseURI).pathname;
      } catch (error) {
        return "/" + relative;
      }
    }

    function getJson(path) {
      return fetch(apiUrl(path), { cache: "no-store", headers: { accept: "application/json" } }).then(function (response) {
        return response.json().then(function (body) {
          if (!response.ok) throw new Error((body && body.error) || ("HTTP " + response.status));
          return body;
        });
      });
    }

    function postJson(path, payload) {
      return fetch(apiUrl(path), {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(payload || {}),
      }).then(function (response) {
        return response.json().then(function (body) {
          if (!response.ok) throw new Error((body && body.error) || ("HTTP " + response.status));
          return body;
        });
      });
    }

    function useControlState(intervalMs) {
      var pair = React.useState({ phase: "loading", paused: false, version: "", error: "" });
      var view = pair[0];
      var setView = pair[1];
      function load() {
        return getJson(STATE_PATH).then(function (body) {
          setView({ phase: "ready", paused: body.paused === true, version: String(body.version || ""), error: "" });
          return body;
        }).catch(function (error) {
          setView(function (previous) {
            return { phase: "error", paused: previous.paused, version: previous.version, error: String(error && error.message ? error.message : error) };
          });
          return null;
        });
      }
      React.useEffect(function () {
        load();
        if (typeof window === "undefined" || typeof window.setInterval !== "function") return undefined;
        var timer = window.setInterval(load, intervalMs || 4000);
        var refresh = function () { load(); };
        if (typeof window.addEventListener === "function") window.addEventListener("focus", refresh);
        return function () {
          window.clearInterval(timer);
          if (typeof window.removeEventListener === "function") window.removeEventListener("focus", refresh);
        };
      }, []);
      return [view, load, setView];
    }

    function togglePause(setView, setBusy, busyRef) {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      postJson(STATE_PATH, { toggle: true }).then(function (body) {
        setView({ phase: "ready", paused: body.paused === true, version: String(body.version || ""), error: "" });
      }).catch(function (error) {
        setView(function (previous) {
          return { phase: "error", paused: previous.paused, version: previous.version, error: String(error && error.message ? error.message : error) };
        });
      }).then(function () {
        busyRef.current = false;
        setBusy(false);
      });
    }

    function ControlPill(props) {
      var t = copy();
      var triple = useControlState(4000);
      var view = triple[0];
      var setView = triple[2];
      var busyPair = React.useState(false);
      var busy = busyPair[0];
      var setBusy = busyPair[1];
      var busyRef = React.useRef(false);
      var paused = view.phase !== "loading" && view.paused === true;
      var label = view.phase === "loading" ? t.pillLoading : view.phase === "error" ? t.pillError : paused ? t.pillPaused : t.pillOn;
      return React.createElement(
        "button",
        {
          type: "button",
          className: "aipc-pill",
          "data-on": paused ? "0" : "1",
          role: "switch",
          "aria-checked": paused ? "false" : "true",
          "aria-label": t.pillTitle,
          title: view.phase === "error" ? t.pillError + ": " + view.error : t.pillTitle,
          disabled: busy,
          onClick: function () { togglePause(setView, setBusy, busyRef); },
        },
        React.createElement("span", { className: "aipc-dot" }),
        React.createElement("span", null, label),
      );
    }

    function SettingsPage() {
      var t = copy();
      var pair = React.useState({ phase: "loading", settings: null, version: "", error: "" });
      var view = pair[0];
      var setView = pair[1];
      var statusPair = React.useState("");
      var status = statusPair[0];
      var setStatus = statusPair[1];
      var updatePair = React.useState(null);
      var update = updatePair[0];
      var setUpdate = updatePair[1];
      var busyPair = React.useState(false);
      var busy = busyPair[0];
      var setBusy = busyPair[1];
      var control = useControlState(5000);
      var controlView = control[0];
      var setControlView = control[2];
      var toggleBusyPair = React.useState(false);
      var toggleBusy = toggleBusyPair[0];
      var setToggleBusy = toggleBusyPair[1];
      var toggleBusyRef = React.useRef(false);

      function load() {
        getJson(SETTINGS_PATH).then(function (body) {
          setView({ phase: "ready", settings: body.settings || {}, version: String(body.version || ""), error: "" });
        }).catch(function (error) {
          setView({ phase: "error", settings: null, version: "", error: String(error && error.message ? error.message : error) });
        });
      }
      React.useEffect(function () { load(); }, []);

      if (view.phase === "loading") return React.createElement("p", { className: "aipc-muted" }, "…");
      if (view.phase === "error") {
        return React.createElement("div", { className: "aipc-set" },
          React.createElement("p", { className: "aipc-err" }, t.loadFailed + view.error),
          React.createElement("button", { type: "button", className: "aipc-btn", onClick: load }, t.reload));
      }
      var s = view.settings || {};
      function updateField(key, value) {
        setView(function (previous) {
          var next = Object.assign({}, previous.settings);
          next[key] = value;
          return { phase: "ready", settings: next, version: previous.version, error: "" };
        });
      }
      function save() {
        setBusy(true);
        setStatus(t.saving);
        postJson(SETTINGS_PATH, { settings: s }).then(function (body) {
          if (body.settings) updateFieldFromBody(body.settings);
          setStatus(body.saved === false ? t.saveFailed + "settings file not writable" : t.saved);
        }).catch(function (error) {
          setStatus(t.saveFailed + String(error && error.message ? error.message : error));
        }).then(function () { setBusy(false); });
      }
      function updateFieldFromBody(settings) {
        setView(function (previous) {
          return { phase: "ready", settings: Object.assign({}, settings), version: previous.version, error: "" };
        });
      }
      function checkUpdate() {
        setUpdate({ phase: "checking" });
        getJson(UPDATE_PATH).then(function (body) { setUpdate({ phase: "done", body: body }); })
          .catch(function (error) { setUpdate({ phase: "failed", error: String(error && error.message ? error.message : error) }); });
      }
      function field(label, hint, control) {
        return React.createElement("div", { className: "aipc-field" },
          React.createElement("label", null, label),
          control,
          hint ? React.createElement("small", null, hint) : null);
      }
      function numberInput(key, min, max, step) {
        return React.createElement("input", {
          className: "aipc-input", type: "number", min: min, max: max, step: step || 1,
          value: s[key] === undefined ? "" : String(s[key]),
          onChange: function (event) {
            var raw = event.target.value;
            updateField(key, raw === "" ? "" : Number(raw));
          },
        });
      }
      var modeSelect = React.createElement("select", {
        className: "aipc-select", value: s.mode || "assist",
        onChange: function (event) { updateField("mode", event.target.value); },
      },
        React.createElement("option", { value: "direct" }, t.modeDirect),
        React.createElement("option", { value: "assist" }, t.modeAssist),
        React.createElement("option", { value: "confirm" }, t.modeConfirm));

      var paused = controlView.paused === true;
      var updateLine = null;
      if (update !== null) {
        if (update.phase === "checking") updateLine = React.createElement("span", { className: "aipc-muted" }, t.checking);
        else if (update.phase === "failed") updateLine = React.createElement("span", { className: "aipc-err" }, t.updateFailed + update.error);
        else {
          var body = update.body || {};
          if (body.ok === false) updateLine = React.createElement("span", { className: "aipc-err" }, t.updateFailed + (body.error || ""));
          else if (body.hasUpdate) updateLine = React.createElement("span", { className: "aipc-ok" }, t.updateNew + body.latest + " (" + t.updateCurrent + body.current + ")");
          else updateLine = React.createElement("span", { className: "aipc-ok" }, t.updateUpToDate + " " + body.current);
        }
      }

      return React.createElement("div", { className: "aipc-set" },
        React.createElement("h2", null, t.title + "  " + (view.version ? "· v" + view.version : "")),
        React.createElement("div", { className: "aipc-card" },
          React.createElement("h3", null, t.mode),
          field(t.mode, t.modeHint, modeSelect)),
        React.createElement("div", { className: "aipc-card" },
          React.createElement("h3", null, t.frameThickness),
          React.createElement("div", { className: "aipc-row" },
            field(t.frameThickness, t.frameThicknessHint, numberInput("borderThickness", 1, 40)),
            field(t.linger, null, numberInput("lingerMs", 200, 60000, 100)))),
        React.createElement("div", { className: "aipc-card" },
          React.createElement("h3", null, t.modeAssist),
          React.createElement("div", { className: "aipc-row" },
            field(t.idle, t.idleHint, numberInput("userIdleMs", 0, 60000, 100)),
            field(t.wait, null, numberInput("userWaitMs", 0, 30000, 100)),
            field(t.confirmTimeout, null, numberInput("confirmTimeoutMs", 1000, 60000, 500)))),
        React.createElement("div", { className: "aipc-card" },
          React.createElement("h3", null, t.maxEdge),
          React.createElement("div", { className: "aipc-row" },
            field(t.maxEdge, t.maxEdgeHint, numberInput("captureMaxEdge", 0, 4096, 100)),
            field(t.hover, null, numberInput("hoverMs", 0, 2000, 10)),
            field(t.press, null, numberInput("pressMs", 10, 1000, 5)),
            field(t.typeMin, null, numberInput("typeMinMs", 0, 1000, 5)),
            field(t.typeMax, null, numberInput("typeMaxMs", 0, 2000, 5)))),
        React.createElement("div", { className: "aipc-row" },
          React.createElement("button", { type: "button", className: "aipc-btn", disabled: busy, onClick: save }, busy ? t.saving : t.save),
          React.createElement("button", { type: "button", className: "aipc-btn aipc-btn--quiet", disabled: toggleBusy, onClick: function () { togglePause(setControlView, setToggleBusy, toggleBusyRef); } },
            paused ? t.resume : t.togglePause),
          React.createElement("span", { className: "aipc-muted" }, paused ? t.paused : t.active)),
        status !== "" ? React.createElement("span", { className: "aipc-msg " + (status === t.saved ? "aipc-ok" : "aipc-muted") }, status) : null,
        React.createElement("div", { className: "aipc-card" },
          React.createElement("h3", null, t.checkUpdate),
          React.createElement("div", { className: "aipc-row" },
            React.createElement("button", { type: "button", className: "aipc-btn aipc-btn--quiet", onClick: checkUpdate }, update && update.phase === "checking" ? t.checking : t.checkUpdate),
            updateLine,
            React.createElement("a", { href: RELEASES_URL, target: "_blank", rel: "noopener noreferrer", className: "aipc-muted" }, t.openReleases))),
      );
    }

    function PanelIcon(props) {
      var size = props !== null && props !== undefined && typeof props.size === "number" ? props.size : 16;
      return React.createElement(
        "svg",
        { xmlns: "http://www.w3.org/2000/svg", viewBox: "0 0 16 16", width: size, height: size, fill: "currentColor", "aria-hidden": "true", focusable: "false" },
        React.createElement("path", {
          fillRule: "evenodd",
          clipRule: "evenodd",
          d: "M2 2.5h12c.55 0 1 .45 1 1v7c0 .55-.45 1-1 1H8.8v1.3h2.2c.33 0 .6.27.6.6s-.27.6-.6.6H5c-.33 0-.6-.27-.6-.6s.27-.6.6-.6h2.2V9.5H2c-.55 0-1-.45-1-1v-7c0-.55.45-1 1-1Zm.8 1.8v6.4h10.4V4.3H2.8Z",
        }),
        React.createElement("path", { d: "M5.4 6.2l4.1 1.55-1.55.55-.55 1.55z" }),
      );
    }

    function ControlPanelPage() {
      return React.createElement("div", { className: "aipc-main" }, React.createElement(SettingsPage, null));
    }

    /** Sidebar row + main page, like the other desktop-control entry. */
    function registerControlPanel(ctx) {
      try {
        ctx.slots.inject(SIDEBAR_PANEL_SLOT, function () {
          return ctx.slots.register(
            {
              name: SIDEBAR_PANEL_SLOT,
              id: MAIN_PANEL_ID,
              order: 72,
              label: function () { return "精确屏幕控制"; },
            },
            PanelIcon,
          );
        });
      } catch (error) {
        try { console.error("[" + PACKAGE_ID + "] sidebar panel registration failed:", error); } catch (ignored) { /* nothing */ }
      }
      try {
        ctx.slots.inject(MAIN_SLOT, function () {
          return ctx.slots.register(
            { name: MAIN_SLOT, key: MAIN_PANEL_ID },
            ControlPanelPage,
          );
        });
      } catch (error) {
        try { console.error("[" + PACKAGE_ID + "] main panel registration failed:", error); } catch (ignored) { /* nothing */ }
      }
    }

    function registerPill(ctx) {
      try {
        ctx.slots.inject("conversation.input.left", function () {
          return ctx.slots.register(
            {
              name: "conversation.input.left",
              id: "aipc-harness-control",
              order: 27,
              label: function () { return isZh ? "精确屏幕控制" : "Precise Screen Control"; },
              inject: function (sessionId) { return { sessionId: sessionId }; },
            },
            ControlPill,
          );
        });
      } catch (error) {
        try { console.error("[" + PACKAGE_ID + "] pill registration failed:", error); } catch (ignored) { /* nothing */ }
      }
    }

    function registerSettings(ctx) {
      try {
        ctx.slots.inject("settings.section", function () {
          return ctx.slots.register(
            {
              name: "settings.section",
              id: "aipc-harness-settings",
              order: 63,
              label: function () { return copy().nav; },
            },
            SettingsPage,
          );
        });
      } catch (error) {
        try { console.error("[" + PACKAGE_ID + "] settings registration failed:", error); } catch (ignored) { /* nothing */ }
      }
    }

    function apply(ctx) {
      installStyles();
      registerControlPanel(ctx);
      registerPill(ctx);
      registerSettings(ctx);
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.__internals = { COPY: COPY, apiUrl: apiUrl, ControlPill: ControlPill, SettingsPage: SettingsPage, ControlPanelPage: ControlPanelPage };
    return module.exports;
  },
});
