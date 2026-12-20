(() => {
  const DEFAULT_MODEL_URL = "./models/ds-h-v3/ds-h-v3.model3.json";

  const PERSONA_MAP = window.LIVE2D_PERSONAS || {};
  const DEFAULT_PERSONA = "healing";

  // ds-h-v3 calibrated animation & tap config (from ccgui-plugin-live2d-pets)
  const STATE_MOTION_MAP = {
    idle: ["Idle"],
    thinking: ["Thinking", "Idle"],
    waiting: ["Waiting", "Idle"],
    done: ["Done", "Idle"],
    error: ["Failed", "Idle"],
  };
  const TAP_MOTION_MAP = {
    head: ["TapHead", "TapBody"],
    arm: ["TapArm", "TapBody"],
    leg: ["TapLeg", "TapBody"],
    body: ["TapJump", "TapBody"],
  };
  const SPATIAL_TAP = { headMaxNy: 0.32, legMinNy: 0.82, armMinNy: 0.28 };

  let settings = {
    persona: DEFAULT_PERSONA,
    maxFps: 30,
    enableSing: true,
    singDelaySec: 15,
    badgeVisibility: "off",
  };
  let activeCopy = PERSONA_MAP[DEFAULT_PERSONA] || {
    idle: ["一直陪着你哦~"],
    error: ["出错了呢…一起看看好吗？"],
    done: ["做好啦，辛苦你了~"],
    thinking1: ["我想想哦…"],
    thinking2: ["还在想，不急哦…"],
    thinking3: ["马上就通了，再等等我~"],
    waiting1: ["等你决定哦，慢慢来~"],
    waiting2: ["不着急，我陪你想~"],
    waiting3: ["辛苦啦，慢慢来~"],
    tapHead: ["摸头好舒服~"],
    tapLeg: ["轻轻的哦~"],
    tapArm: ["牵手~好温暖~"],
    tapBody: ["嘿嘿~今天累了吗？"],
  };

  function postIpc(payload) {
    try {
      if (window.ipc && typeof window.ipc.postMessage === "function") {
        window.ipc.postMessage(JSON.stringify(payload));
      }
    } catch (err) {
      console.error("ipc failed", err);
    }
  }

  function log(level, message) {
    postIpc({ cmd: "log", level, message: String(message) });
  }

  const bubbleEl = document.getElementById("bubble");
  const badgeEl = document.getElementById("badge");
  const zoomTipEl = document.getElementById("zoom-tip");
  const ctxMenuEl = document.getElementById("ctx-menu");
  const canvas = document.getElementById("stage");
  let bubbleTimer = 0;
  let bubbleIsLyric = false;
  let zoomTipTimer = 0;
  let workspaceName = "";
  let displayLabel = "";
  let targetMode = "workspace";
  let pinnedSessionId = "";
  let lastTargetKey = "";
  let sessionList = [];
  let lastMenuSignature = "";
  let menuOpen = false;
  let menuView = "root"; // "root" | "sessions"
  let menuPointerDown = false;
  let currentZoomPct = 100;
  let lastPickedLine = "";
  let stageTimers = [];
  let currentStageIdx = 0;

  function hideBubble() {
    if (bubbleTimer) {
      clearTimeout(bubbleTimer);
      bubbleTimer = 0;
    }
    bubbleIsLyric = false;
    if (bubbleEl) bubbleEl.classList.remove("visible");
  }

  function showBubble(text, ms = 3200, { isLyric = false } = {}) {
    if (!bubbleEl) return;
    bubbleIsLyric = Boolean(isLyric);
    bubbleEl.textContent = text;
    bubbleEl.classList.add("visible");
    if (bubbleTimer) {
      clearTimeout(bubbleTimer);
      bubbleTimer = 0;
    }
    if (ms > 0) {
      bubbleTimer = setTimeout(() => {
        bubbleTimer = 0;
        bubbleIsLyric = false;
        bubbleEl.classList.remove("visible");
      }, ms);
    }
  }

  function showToast(text, ms = 1200) {
    if (!zoomTipEl) return;
    zoomTipEl.textContent = text;
    zoomTipEl.classList.add("visible");
    if (zoomTipTimer) clearTimeout(zoomTipTimer);
    zoomTipTimer = setTimeout(() => zoomTipEl.classList.remove("visible"), ms);
  }

  function pick(list) {
    if (!Array.isArray(list) || list.length === 0) return "";
    if (list.length === 1) return list[0];
    const filtered = lastPickedLine ? list.filter((x) => x !== lastPickedLine) : list;
    const pool = filtered.length > 0 ? filtered : list;
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    lastPickedLine = chosen;
    return chosen;
  }

  function stateCopyPool(state, stageIdx = 0) {
    if (state === "thinking") {
      const key = stageIdx >= 2 ? "thinking3" : stageIdx === 1 ? "thinking2" : "thinking1";
      return activeCopy[key] || activeCopy.thinking1;
    }
    if (state === "waiting") {
      const key = stageIdx >= 2 ? "waiting3" : stageIdx === 1 ? "waiting2" : "waiting1";
      return activeCopy[key] || activeCopy.waiting1;
    }
    return activeCopy[state];
  }

  function syncBadgeVisibility() {
    if (!badgeEl) return;
    const vis = settings.badgeVisibility;
    const show = vis === "always" || (vis === "hover" && lastHit && !menuOpen);
    badgeEl.classList.toggle("visible", Boolean(show));
  }

  function syncRenderTickers() {
    const fps = settings.maxFps === 60 ? 60 : 30;
    const shared = window.PIXI?.Ticker?.shared;
    if (app?.ticker) {
      try {
        app.ticker.maxFPS = fps;
      } catch {}
    }
    if (shared) {
      try {
        shared.maxFPS = fps;
      } catch {}
    }
    if (model && model.autoUpdate !== isActive) {
      model.autoUpdate = isActive;
    }
    if (app?.ticker) {
      try {
        if (isActive) app.ticker.start();
        else app.ticker.stop();
      } catch {}
    }
    if (shared) {
      try {
        if (isActive) shared.start();
        else shared.stop();
      } catch {}
    }
  }

  let app = null;
  let model = null;
  let motionDefs = {};
  let lastState = null;
  let lastPayload = null;
  let artBoundsLocal = null;
  let isActive = true;
  let lastHit = false;
  let gazeX = 0;
  let gazeY = 0;
  let hasGaze = false;
  let focusSuppressed = false;
  let suppressFocusUntil = 0;
  let badgeMode = "智能";
  let motionSeq = 0;
  let lastRequest = null; // { seq, kind, slot, group, index, resume, phase }
  let currentMotion = null; // { group, index, phase, req }
  let scriptedMotion = null; // { group, index, script, elapsedMs, tickAt, cueIndex }
  let thinkingStageTimer = 0;
  let thinkingSingActive = false;
  let thinkingSingPending = false;
  const ALPHA_VISIBLE = 16;
  const HIT_PROBE_RADIUS = 8;

  function parseScript(def) {
    const ext = def && typeof def === "object" ? def.CCGUI : null;
    if (!ext || typeof ext !== "object") return null;
    const loop = ext.Loop === true;
    const lyrics = ext.Lyrics;
    if (
      lyrics &&
      typeof lyrics.Duration === "number" &&
      lyrics.Duration > 0 &&
      Array.isArray(lyrics.Cues) &&
      lyrics.Cues.length > 0
    ) {
      return { loop, lyrics: { duration: lyrics.Duration, cues: lyrics.Cues } };
    }
    return loop ? { loop } : null;
  }

  function resolveMotion(candidates) {
    const defs = model?.internalModel?.motionManager?.definitions || motionDefs || {};
    const keys = Object.keys(defs);
    const norm = (s) => s.replace(/[_\s-]/g, "").toLowerCase();
    for (const c of candidates) {
      const k = keys.find((x) => norm(x) === norm(c));
      if (k && Array.isArray(defs[k]) && defs[k].length > 0) {
        return { group: k, count: defs[k].length };
      }
    }
    return null;
  }

  function pauseScriptedMotion() {
    if (!scriptedMotion || scriptedMotion.tickAt === null) return;
    scriptedMotion.elapsedMs += performance.now() - scriptedMotion.tickAt;
    scriptedMotion.tickAt = null;
  }

  function clearScriptedMotion() {
    scriptedMotion = null;
    if (bubbleIsLyric) {
      hideBubble();
    }
  }

  function clearThinkingStage() {
    if (thinkingStageTimer) {
      clearTimeout(thinkingStageTimer);
      thinkingStageTimer = 0;
    }
    for (const t of stageTimers) clearTimeout(t);
    stageTimers = [];
    currentStageIdx = 0;
    thinkingSingActive = false;
    thinkingSingPending = false;
  }

  function syncScriptedMotion() {
    const pb = scriptedMotion;
    if (!pb) return;
    const playingSame =
      isActive &&
      currentMotion &&
      currentMotion.phase === "playing" &&
      currentMotion.req === lastRequest &&
      currentMotion.group === pb.group &&
      currentMotion.index === pb.index;
    if (!playingSame) {
      pauseScriptedMotion();
      return;
    }
    const now = performance.now();
    if (pb.tickAt !== null) {
      pb.elapsedMs += now - pb.tickAt;
    }
    pb.tickAt = now;
    const lyrics = pb.script?.lyrics;
    if (!lyrics) return;
    const sec = (pb.elapsedMs / 1000) % lyrics.duration;
    let idx = pb.cueIndex;
    if (idx < 0 || lyrics.cues[idx].Time > sec) idx = 0;
    while (idx + 1 < lyrics.cues.length && lyrics.cues[idx + 1].Time <= sec) {
      idx += 1;
    }
    if (idx !== pb.cueIndex) {
      pb.cueIndex = idx;
      showBubble(lyrics.cues[idx].Text, 0, { isLyric: true });
    }
  }

  async function startMotionGroup(
    candidates,
    priority,
    { index, kind = "state", slot = "", resume = false } = {}
  ) {
    if (!model) return false;
    const found = resolveMotion(candidates);
    if (!found) return false;
    const pickedIndex =
      typeof index === "number" && index >= 0 && index < found.count
        ? index
        : Math.floor(Math.random() * found.count);
    pauseScriptedMotion();
    if (kind !== "interaction" && !resume) {
      clearScriptedMotion();
    }
    const req = {
      seq: ++motionSeq,
      kind,
      slot,
      group: found.group,
      index: pickedIndex,
      resume,
      phase: "pending",
    };
    lastRequest = req;
    currentMotion = null;
    try {
      const mm = model.internalModel?.motionManager;
      if (mm && typeof mm.stopAllMotions === "function") {
        mm.stopAllMotions();
      }
      const isSingingClip = /^working$/i.test(found.group);
      focusSuppressed = isSingingClip;
      if (isSingingClip) {
        model.internalModel?.focusController?.focus?.(0, 0, true);
      }
      const ok = await model.motion(found.group, pickedIndex, 3);
      if (req.seq !== motionSeq) return false;
      if (!ok) {
        req.phase = "failed";
        focusSuppressed = false;
        if (kind === "interaction" && scriptedMotion) {
          void startMotionGroup([scriptedMotion.group], 3, {
            index: scriptedMotion.index,
            kind: "state",
            slot: lastState || "",
            resume: true,
          });
        }
      }
      return Boolean(ok);
    } catch (err) {
      if (req.seq === motionSeq) {
        req.phase = "failed";
        focusSuppressed = false;
      }
      log("warn", `motion play failed (${found.group}[${pickedIndex}]): ${err}`);
      return false;
    }
  }

  function handleMotionStart(group, index) {
    const pending = lastRequest;
    const matched =
      pending &&
      pending.phase === "pending" &&
      pending.group === group &&
      pending.index === index
        ? pending
        : null;
    if (matched) matched.phase = "playing";
    currentMotion = { group, index, phase: "playing", req: matched };
    if (matched && matched.kind === "state") {
      if (!matched.resume) {
        const rawList = motionDefs[group] || [];
        const script = parseScript(rawList[index]);
        scriptedMotion = script
          ? {
              group,
              index,
              script,
              elapsedMs: 0,
              tickAt: null,
              cueIndex: -1,
            }
          : null;
      }
      if (scriptedMotion) {
        scriptedMotion.cueIndex = -1;
        syncScriptedMotion();
      }
    }
  }

  function handleMotionFinish() {
    const finished = currentMotion;
    if (!finished || finished.phase !== "playing") return;
    pauseScriptedMotion();
    finished.phase = "finished";
    const req = finished.req;
    if (!req || req !== lastRequest || req.phase !== "playing") return;
    req.phase = "finished";
    // Defer past pixi-live2d-display's synchronous state.complete() / auto-Idle reservation!
    queueMicrotask(() => {
      if (!model || req.seq !== motionSeq || req !== lastRequest) return;
      focusSuppressed = false;
      if (thinkingSingPending && lastState === "thinking") {
        thinkingSingPending = false;
        thinkingSingActive = true;
        void startMotionGroup(["Working", "Thinking"], 3, {
          kind: "state",
          slot: "thinking",
        });
        return;
      }
      if (scriptedMotion && (req.kind === "interaction" || scriptedMotion.script?.loop)) {
        if (
          req.kind === "interaction" &&
          !scriptedMotion.script?.lyrics &&
          (lastState === "thinking" || lastState === "waiting")
        ) {
          const pool = stateCopyPool(lastState, currentStageIdx);
          if (pool) showBubble(pick(pool), 0);
        }
        void startMotionGroup([scriptedMotion.group], 3, {
          index: scriptedMotion.index,
          kind: "state",
          slot: lastState || "",
          resume: true,
        });
        return;
      }
      if (req.kind === "interaction" && lastState) {
        // Restore resident bubble after temporary tap interaction
        if (lastState === "thinking" || lastState === "waiting") {
          const pool = stateCopyPool(lastState, currentStageIdx);
          if (pool) showBubble(pick(pool), 0);
        }
        if (lastState !== "idle") {
          void startMotionGroup(STATE_MOTION_MAP[lastState] || ["Idle"], 3, {
            kind: "state",
            slot: lastState,
          });
        }
      }
    });
  }

  function modeLabelOf(data) {
    const mode = data && data.click_mode;
    if (mode === "always") return "全穿透";
    if (mode === "never") return "拖动";
    return "智能";
  }

  function clampMenuInViewport() {
    if (!ctxMenuEl || !ctxMenuEl.classList.contains("visible")) return;
    const curLeft = parseFloat(ctxMenuEl.style.left) || 6;
    const curTop = parseFloat(ctxMenuEl.style.top) || 6;
    const rect = ctxMenuEl.getBoundingClientRect();
    const menuW = Math.ceil(rect.width) || 168;
    const menuH = Math.ceil(rect.height) || 110;
    const x = Math.max(6, Math.min(window.innerWidth - menuW - 6, curLeft));
    const y = Math.max(6, Math.min(window.innerHeight - menuH - 6, curTop));
    ctxMenuEl.style.left = `${x}px`;
    ctxMenuEl.style.top = `${y}px`;
  }

  function menuSignatureOf() {
    const items = Array.isArray(sessionList)
      ? sessionList
          .map((s) => `${s?.id || ""}:${s?.state || ""}:${s?.title || ""}:${s?.workspaceName || ""}`)
          .join("|")
      : "";
    return `${menuView}#${currentZoomPct}#${targetMode}#${pinnedSessionId}#${workspaceName}#${items}`;
  }

  function appendMenuRow(action, label, { checked = false, sub = "", dotState = "", sessionId = "" } = {}) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("data-action", action);
    if (sessionId) btn.setAttribute("data-session-id", sessionId);
    if (checked) btn.classList.add("active");

    const checkEl = document.createElement("span");
    checkEl.className = "item-check";
    checkEl.textContent = checked ? "✓" : "";
    btn.appendChild(checkEl);

    if (dotState) {
      const dot = document.createElement("span");
      dot.className = `state-dot s-${dotState}`;
      btn.appendChild(dot);
    }

    const main = document.createElement("span");
    main.className = "item-main";
    main.textContent = label;
    btn.appendChild(main);

    if (sub) {
      const subEl = document.createElement("span");
      subEl.className = "item-sub";
      subEl.textContent = sub;
      btn.appendChild(subEl);
    }

    ctxMenuEl.appendChild(btn);
  }

  function renderContextMenu() {
    if (!ctxMenuEl) return;
    lastMenuSignature = menuSignatureOf();
    ctxMenuEl.textContent = "";

    if (menuView === "sessions") {
      appendMenuRow("back-root", "‹ 返回");
      const sepTop = document.createElement("div");
      sepTop.className = "menu-sep";
      ctxMenuEl.appendChild(sepTop);

      const validSessions = Array.isArray(sessionList)
        ? sessionList.filter((s) => s && s.id)
        : [];
      if (validSessions.length === 0) {
        const empty = document.createElement("div");
        empty.className = "menu-empty";
        empty.textContent = "暂无可锁定会话";
        ctxMenuEl.appendChild(empty);
      } else {
        for (const s of validSessions) {
          const isPinned = targetMode === "session" && pinnedSessionId === s.id;
          const shortTitle = (s.title || s.id.slice(0, 8)).replace(/\s*\(\d{4}-\d{2}-\d{2}\)\s*$/, "");
          const label = s.agent ? `${s.agent} · ${shortTitle}` : shortTitle;
          const otherWs =
            s.workspaceName && s.workspaceName !== workspaceName ? s.workspaceName : "";
          appendMenuRow("pin-session", label, {
            checked: isPinned,
            dotState: s.state || "idle",
            sub: otherWs,
            sessionId: s.id,
          });
        }
      }
      clampMenuInViewport();
      return;
    }

    // Minimalist root menu: 3 clean rows (4 only when zoomed != 100%)
    appendMenuRow("follow-workspace", "跟随工作区", {
      checked: targetMode !== "session",
      sub: workspaceName || "",
    });

    const sesCount = Array.isArray(sessionList) ? sessionList.filter((s) => s && s.id).length : 0;
    appendMenuRow("open-sessions", "锁定会话", {
      checked: targetMode === "session",
      sub: sesCount > 0 ? `${sesCount} ›` : "›",
    });

    const sep = document.createElement("div");
    sep.className = "menu-sep";
    ctxMenuEl.appendChild(sep);

    if (currentZoomPct !== 100) {
      appendMenuRow("reset-zoom", "重置大小", {
        sub: `${currentZoomPct}%`,
      });
    }

    appendMenuRow("quit", "隐藏桌宠");
    clampMenuInViewport();
  }

  function scheduleSingIfEnabled() {
    if (thinkingStageTimer) {
      clearTimeout(thinkingStageTimer);
      thinkingStageTimer = 0;
    }
    if (lastState !== "thinking" || !settings.enableSing || !resolveMotion(["Working"])) return;
    const delayMs = Math.max(0, (Number(settings.singDelaySec) || 0) * 1000);
    const triggerSing = () => {
      thinkingStageTimer = 0;
      if (lastState !== "thinking" || !model || !settings.enableSing) return;
      if (lastRequest?.kind === "interaction" && lastRequest.phase === "playing") {
        thinkingSingPending = true;
        return;
      }
      thinkingSingActive = true;
      void startMotionGroup(["Working", "Thinking"], 3, {
        kind: "state",
        slot: "thinking",
      });
    };
    if (delayMs === 0) {
      triggerSing();
    } else {
      thinkingStageTimer = setTimeout(triggerSing, delayMs);
    }
  }

  function enterStateBehavior(state) {
    clearThinkingStage();
    clearScriptedMotion();
    if (state === "thinking") {
      const pool = stateCopyPool("thinking", 0);
      if (pool) showBubble(pick(pool), 0);
      if (settings.enableSing && Number(settings.singDelaySec) === 0 && resolveMotion(["Working"])) {
        scheduleSingIfEnabled();
        return;
      }
      void startMotionGroup(["Thinking", "Idle"], 3, {
        kind: "state",
        slot: "thinking",
      });
      stageTimers.push(
        setTimeout(() => {
          if (lastState !== "thinking" || thinkingSingActive) return;
          currentStageIdx = 1;
          showBubble(pick(stateCopyPool("thinking", 1)), 0);
        }, 28000),
        setTimeout(() => {
          if (lastState !== "thinking" || thinkingSingActive) return;
          currentStageIdx = 2;
          showBubble(pick(stateCopyPool("thinking", 2)), 0);
        }, 55000)
      );
      scheduleSingIfEnabled();
      return;
    }
    if (state === "waiting") {
      const pool = stateCopyPool("waiting", 0);
      if (pool) showBubble(pick(pool), 0);
      stageTimers.push(
        setTimeout(() => {
          if (lastState !== "waiting") return;
          currentStageIdx = 1;
          showBubble(pick(stateCopyPool("waiting", 1)), 0);
        }, 30000),
        setTimeout(() => {
          if (lastState !== "waiting") return;
          currentStageIdx = 2;
          showBubble(pick(stateCopyPool("waiting", 2)), 0);
        }, 90000)
      );
      void startMotionGroup(STATE_MOTION_MAP.waiting, 3, {
        kind: "state",
        slot: "waiting",
      });
      return;
    }
    const pool = stateCopyPool(state, 0);
    if (pool) {
      showBubble(pick(pool), 3500);
    }
    void startMotionGroup(STATE_MOTION_MAP[state] || ["Idle"], 3, {
      kind: "state",
      slot: state,
    });
  }

  function applyIncomingSettings(raw) {
    if (!raw || typeof raw !== "object") return;
    const prevPersona = settings.persona;
    const prevFps = settings.maxFps;
    const prevEnableSing = settings.enableSing;
    const prevSingDelay = settings.singDelaySec;

    if (typeof raw.persona === "string" && PERSONA_MAP[raw.persona]) {
      settings.persona = raw.persona;
      activeCopy = PERSONA_MAP[raw.persona];
    }
    if (raw.maxFps === 60 || raw.maxFps === 30) {
      settings.maxFps = raw.maxFps;
    }
    if (typeof raw.enableSing === "boolean") {
      settings.enableSing = raw.enableSing;
    }
    if (typeof raw.singDelaySec === "number" && Number.isFinite(raw.singDelaySec)) {
      settings.singDelaySec = Math.max(0, Math.min(180, Math.round(raw.singDelaySec)));
    }
    if (
      raw.badgeVisibility === "off" ||
      raw.badgeVisibility === "hover" ||
      raw.badgeVisibility === "always"
    ) {
      settings.badgeVisibility = raw.badgeVisibility;
    }

    if (settings.maxFps !== prevFps) {
      syncRenderTickers();
    }
    syncBadgeVisibility();

    if (
      settings.persona !== prevPersona &&
      (lastState === "thinking" || lastState === "waiting") &&
      !thinkingSingActive &&
      !scriptedMotion?.script?.lyrics
    ) {
      const pool = stateCopyPool(lastState, currentStageIdx);
      if (pool) showBubble(pick(pool), 0);
    }

    if (
      lastState === "thinking" &&
      model &&
      (settings.enableSing !== prevEnableSing || settings.singDelaySec !== prevSingDelay)
    ) {
      if (!settings.enableSing && thinkingSingActive) {
        thinkingSingActive = false;
        clearScriptedMotion();
        const pool = stateCopyPool("thinking", currentStageIdx);
        if (pool) showBubble(pick(pool), 0);
        void startMotionGroup(["Thinking", "Idle"], 3, {
          kind: "state",
          slot: "thinking",
        });
      } else if (settings.enableSing && !thinkingSingActive) {
        scheduleSingIfEnabled();
      }
    }
  }

  function applyState(next) {
    if (next && typeof next === "object") {
      lastPayload = next;
    }
    if (next?.settings) {
      applyIncomingSettings(next.settings);
    }
    const state = next && typeof next.state === "string" ? next.state : "idle";
    workspaceName = next && typeof next.workspace_name === "string" ? next.workspace_name : "";
    displayLabel =
      next && typeof next.display_label === "string" ? next.display_label : workspaceName;
    targetMode = next && next.target_mode === "session" ? "session" : "workspace";
    pinnedSessionId =
      next && typeof next.pinned_session_id === "string" ? next.pinned_session_id : "";
    if (Array.isArray(next?.sessions)) {
      sessionList = next.sessions;
      if (menuOpen && !menuPointerDown && menuSignatureOf() !== lastMenuSignature) {
        renderContextMenu();
      }
    }
    const nextTargetKey =
      next && typeof next.target_key === "string"
        ? next.target_key
        : `${targetMode}:${workspaceName}`;
    const targetSwitched = Boolean(lastTargetKey && nextTargetKey && nextTargetKey !== lastTargetKey);
    lastTargetKey = nextTargetKey;

    badgeMode = modeLabelOf(next);
    badgeEl.textContent = displayLabel
      ? `${displayLabel} · ${state} · ${badgeMode}`
      : `${state} · ${badgeMode}`;
    syncBadgeVisibility();

    if (!model) return;

    if (state !== lastState) {
      lastState = state;
      enterStateBehavior(state);
    } else if (targetSwitched) {
      const toastLabel = displayLabel || workspaceName || "当前目标";
      if (state === "done" && targetMode === "session") {
        enterStateBehavior("done");
      } else if (!thinkingSingActive && !scriptedMotion?.script?.lyrics) {
        const prefix = targetMode === "session" ? "已锁定" : "已切到";
        showBubble(`${prefix}「${toastLabel}」(${state})~`, state === "thinking" || state === "waiting" ? 0 : 2800);
      }
    }
  }

  window.__syncZoomPct = (pct) => {
    if (typeof pct === "number" && Number.isFinite(pct)) {
      currentZoomPct = Math.round(pct);
      if (menuOpen) renderContextMenu();
    }
  };

  window.__onZoomChanged = (_zoom, pct) => {
    if (typeof pct === "number" && Number.isFinite(pct)) {
      currentZoomPct = Math.round(pct);
    }
    showToast(`${pct}%`, 850);
    resizeStageToViewport();
  };

  let resizeTimer = 0;
  function resizeStageToViewport() {
    if (!app || !model || !canvas) return;
    const w = Math.max(120, Math.round(window.innerWidth));
    const h = Math.max(140, Math.round(window.innerHeight));
    if (canvas.width === w && canvas.height === h) return;
    canvas.width = w;
    canvas.height = h;
    try {
      app.renderer.resize(w, h);
    } catch {}
    fitModelToCanvas();
  }
  window.addEventListener("resize", () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resizeStageToViewport, 24);
  });

  window.__onOrcaState = (data) => {
    applyState(data);
  };

  function closeContextMenu({ notifyHost = true } = {}) {
    menuPointerDown = false;
    if (!menuOpen) return;
    menuOpen = false;
    menuView = "root";
    lastHit = false;
    syncBadgeVisibility();
    if (ctxMenuEl) ctxMenuEl.classList.remove("visible");
    if (notifyHost) {
      postIpc({ cmd: "menu-state", open: false });
    }
  }

  window.__closeContextMenu = () => {
    closeContextMenu({ notifyHost: false });
  };

  window.__onCursorLeave = () => {
    if (!menuOpen) {
      lastHit = false;
      syncBadgeVisibility();
    }
  };

  window.__setPetActive = (active) => {
    isActive = Boolean(active);
    if (!isActive) {
      pauseScriptedMotion();
      closeContextMenu();
    }
    syncRenderTickers();
  };

  window.__onGlobalCursor = (nx, ny) => {
    gazeX = nx;
    gazeY = ny;
    hasGaze = true;
    if (!isActive || !model || focusSuppressed || Date.now() < suppressFocusUntil) return;
    try {
      const fc = model.internalModel?.focusController;
      if (fc && typeof fc.focus === "function") {
        fc.focus(gazeX, gazeY, false);
      }
    } catch {}
  };

  window.__probeHit = (lx, ly) => {
    if (!app || !canvas || !model) return;
    if (menuOpen) {
      if (!lastHit) {
        lastHit = true;
        postIpc({ cmd: "hit-state", hit: true });
      }
      return;
    }
    const gl = app.renderer?.gl;
    if (!gl || typeof gl.readPixels !== "function") return;
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return;
    const vx = lx * window.innerWidth;
    const vy = ly * window.innerHeight;
    const cx = ((vx - rect.left) / rect.width) * canvas.width;
    const cy = ((vy - rect.top) / rect.height) * canvas.height;
    let hit = false;
    if (cx >= 0 && cy >= 0 && cx < canvas.width && cy < canvas.height) {
      const py = canvas.height - 1 - cy;
      const x0 = Math.max(0, Math.min(canvas.width - 1, Math.floor(cx) - HIT_PROBE_RADIUS));
      const y0 = Math.max(0, Math.min(canvas.height - 1, Math.floor(py) - HIT_PROBE_RADIUS));
      const w = Math.min(HIT_PROBE_RADIUS * 2 + 1, canvas.width - x0);
      const h = Math.min(HIT_PROBE_RADIUS * 2 + 1, canvas.height - y0);
      if (w > 0 && h > 0) {
        try {
          const px = new Uint8Array(w * h * 4);
          gl.readPixels(x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
          for (let i = 3; i < px.length; i += 4) {
            if (px[i] > ALPHA_VISIBLE) {
              hit = true;
              break;
            }
          }
        } catch {}
      }
    }
    if (hit !== lastHit) {
      lastHit = hit;
      syncBadgeVisibility();
      postIpc({ cmd: "hit-state", hit });
    }
  };

  function classifyTap(localX, localY) {
    if (!model) return "body";
    try {
      const internal = model.internalModel;
      const core = internal?.coreModel;
      const getOpacity = core?.getDrawableOpacity || core?.getDrawOpacity;
      const hits = (model.hitTest ? model.hitTest(localX, localY) : []).filter((name) => {
        const idx = internal?.hitAreas?.[name]?.index;
        return !getOpacity || idx === undefined || getOpacity.call(core, idx) > 0;
      });
      for (const name of hits) {
        if (/head/i.test(name)) return "head";
        if (/leg/i.test(name)) return "leg";
        if (/arm|hand/i.test(name)) return "arm";
        if (/body/i.test(name)) return "body";
      }
      const b = model.getBounds && model.getBounds();
      if (b && b.width > 0 && b.height > 0) {
        const nx = (localX - b.x) / b.width;
        const ny = (localY - b.y) / b.height;
        if (ny < SPATIAL_TAP.headMaxNy && nx >= 0.25 && nx <= 0.75) return "head";
        if (ny >= SPATIAL_TAP.legMinNy) return "leg";
        if (ny >= SPATIAL_TAP.armMinNy && (nx < 0.34 || nx > 0.66)) return "arm";
      }
    } catch {}
    return "body";
  }

  function fitModelToCanvas() {
    if (!model || !app) return;
    if (artBoundsLocal) {
      const w = canvas.width;
      const h = canvas.height;
      const newScale = Math.min(
        (w * 0.86) / artBoundsLocal.w,
        (h * 0.82) / artBoundsLocal.h
      );
      model.scale.set(newScale);
      model.x = w * 0.5 - artBoundsLocal.centerX * newScale;
      model.y = h - 8 - artBoundsLocal.bottomY * newScale;
      app.render();
      return;
    }
    const w = model.width || 1;
    const h = model.height || 1;
    // Reset scale to measure raw natural size before fitting
    const rawScaleX = model.scale?.x || 1;
    const rawW = w / rawScaleX;
    const rawH = h / rawScaleX;
    const targetScale = Math.min((canvas.width * 0.90) / rawW, (canvas.height * 0.86) / rawH);
    model.scale.set(targetScale);
    model.x = (canvas.width - rawW * targetScale) / 2;
    model.y = canvas.height - rawH * targetScale;
    // Tighten canvas to drawn alpha bounds after initial render
    app.render();
  }

  function measureAndRefitVisibleArt() {
    if (!model || !app) return;
    const gl = app.renderer?.gl;
    if (!gl || typeof gl.readPixels !== "function") return;
    try {
      const w = canvas.width;
      const h = canvas.height;
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let minX = w, minY = h, maxX = -1, maxY = -1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const a = px[(y * w + x) * 4 + 3];
          if (a > ALPHA_VISIBLE) {
            const cy = h - 1 - y;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (cy < minY) minY = cy;
            if (cy > maxY) maxY = cy;
          }
        }
      }
      if (maxX <= minX || maxY <= minY) return;
      const artW = maxX - minX + 1;
      const artH = maxY - minY + 1;
      // Scale up gently if the model's transparent canvas padding made her too small.
      const zoom = Math.min((w * 0.86) / artW, (h * 0.82) / artH);
      if (zoom > 1.08 && zoom < 3.0) {
        const curScale = model.scale.x || 1;
        artBoundsLocal = {
          w: artW / curScale,
          h: artH / curScale,
          centerX: ((minX + maxX) * 0.5 - model.x) / curScale,
          bottomY: (maxY - model.y) / curScale,
        };
        fitModelToCanvas();
      }
    } catch (err) {
      log("warn", `refit failed: ${err}`);
    }
  }

  async function boot() {
    const checks = {
      hasPIXI: typeof window.PIXI === "object",
      hasLive2DModel: Boolean(window.PIXI?.live2d?.Live2DModel),
      hasCubismCore: typeof window.Live2DCubismCore === "object",
      hasLive2D2: typeof window.Live2D === "function",
    };
    const tempGl = document.createElement("canvas").getContext("webgl2");
    checks.hasWebGL2 = Boolean(tempGl);
    log("info", `runtime checks: ${JSON.stringify(checks)}`);

    if (!checks.hasPIXI || !checks.hasLive2DModel || !checks.hasCubismCore) {
      postIpc({ cmd: "probe-result", ok: false, detail: JSON.stringify(checks) });
      return;
    }

    if (PIXI.settings && PIXI.ENV?.WEBGL2 !== undefined) {
      PIXI.settings.PREFER_ENV = PIXI.ENV.WEBGL2;
    }

    app = new PIXI.Application({
      view: canvas,
      width: canvas.width,
      height: canvas.height,
      backgroundAlpha: 0,
      antialias: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: true,
    });
    app.ticker.maxFPS = 30;
    app.ticker.add(() => {
      if (!isActive || !model) {
        pauseScriptedMotion();
        return;
      }
      if (hasGaze && !focusSuppressed && Date.now() >= suppressFocusUntil) {
        try {
          const fc = model.internalModel?.focusController;
          if (fc && typeof fc.focus === "function") fc.focus(gazeX, gazeY, false);
        } catch {}
      }
      syncScriptedMotion();
    });

    document.addEventListener("pointerdown", (e) => {
      if (!menuOpen) return;
      if (ctxMenuEl && ctxMenuEl.contains(e.target)) return;
      closeContextMenu();
    });

    let downPos = null;
    canvas.addEventListener("pointerdown", (e) => {
      if (menuOpen) {
        closeContextMenu();
        return;
      }
      if (e.button === 0) downPos = { x: e.clientX, y: e.clientY };
    });
    canvas.addEventListener("pointercancel", () => {
      downPos = null;
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!downPos) return;
      if (!(e.buttons & 1)) {
        downPos = null;
        return;
      }
      if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 6) {
        downPos = null;
        postIpc({ cmd: "start-drag" });
      }
    });
    canvas.addEventListener("pointerup", (e) => {
      if (!downPos) return;
      const dist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
      downPos = null;
      if (dist <= 6) {
        const rect = canvas.getBoundingClientRect();
        const part = classifyTap(e.clientX - rect.left, e.clientY - rect.top);
        const key =
          part === "head" ? "tapHead" : part === "arm" ? "tapArm" : part === "leg" ? "tapLeg" : "tapBody";
        showBubble(pick(activeCopy[key]), 2800);
        suppressFocusUntil = Date.now() + 1800;
        void startMotionGroup(TAP_MOTION_MAP[part] || ["TapBody"], 3, {
          kind: "interaction",
          slot: part,
        });
      }
    });

    canvas.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey) {
          e.preventDefault();
          postIpc({ cmd: "wheel-zoom", delta: e.deltaY });
        }
      },
      { passive: false }
    );

    canvas.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      downPos = null;
      if (!ctxMenuEl) return;
      menuView = "root";
      postIpc({ cmd: "refresh-sessions" });
      renderContextMenu();
      ctxMenuEl.style.left = "6px";
      ctxMenuEl.style.top = "6px";
      ctxMenuEl.classList.add("visible");
      const menuRect = ctxMenuEl.getBoundingClientRect();
      const menuW = Math.ceil(menuRect.width) || 168;
      const menuH = Math.ceil(menuRect.height) || 110;
      const x = Math.max(6, Math.min(window.innerWidth - menuW - 6, e.clientX));
      const y = Math.max(6, Math.min(window.innerHeight - menuH - 6, e.clientY));
      ctxMenuEl.style.left = `${x}px`;
      ctxMenuEl.style.top = `${y}px`;
      menuOpen = true;
      lastHit = true;
      syncBadgeVisibility();
      postIpc({ cmd: "menu-state", open: true });
    });

    let lastMenuActAt = 0;
    function triggerMenuAction(btn) {
      if (!btn || !menuOpen) return;
      const now = Date.now();
      if (now - lastMenuActAt < 140) return;
      lastMenuActAt = now;
      const action = btn.getAttribute("data-action");
      const sid = btn.getAttribute("data-session-id") || "";
      if (action === "open-sessions") {
        menuView = "sessions";
        renderContextMenu();
        return;
      }
      if (action === "back-root") {
        menuView = "root";
        renderContextMenu();
        return;
      }
      closeContextMenu();
      if (action === "follow-workspace") {
        postIpc({ cmd: "select-target", mode: "workspace", session_id: "" });
      } else if (action === "pin-session" && sid) {
        postIpc({ cmd: "select-target", mode: "session", session_id: sid });
      } else if (action === "reset-zoom") {
        currentZoomPct = 100;
        postIpc({ cmd: "reset-zoom" });
      } else if (action === "quit") {
        postIpc({ cmd: "quit" });
      }
    }

    if (ctxMenuEl) {
      ctxMenuEl.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      ctxMenuEl.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        menuPointerDown = true;
      });
      ctxMenuEl.addEventListener("pointercancel", () => {
        menuPointerDown = false;
      });
      ctxMenuEl.addEventListener("pointerup", (e) => {
        e.stopPropagation();
        menuPointerDown = false;
        if (e.button !== 0) return;
        const btn = e.target && e.target.closest ? e.target.closest("button[data-action]") : null;
        if (btn) triggerMenuAction(btn);
      });
      ctxMenuEl.addEventListener("click", (e) => {
        e.stopPropagation();
        if (e.detail !== 0) return; // Keyboard activation only; pointer handled on pointerup
        const btn = e.target && e.target.closest ? e.target.closest("button[data-action]") : null;
        if (btn) triggerMenuAction(btn);
      });
    }
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeContextMenu();
    });

    let modelLoaded = false;
    let modelError = null;
    try {
      const resp = await fetch(DEFAULT_MODEL_URL);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${DEFAULT_MODEL_URL}`);
      const json = await resp.json();
      motionDefs = (json.FileReferences && json.FileReferences.Motions) || {};
      const M = PIXI.live2d.Live2DModel;
      const loaded = await new Promise((resolve, reject) => {
        const pending = M.fromSync(DEFAULT_MODEL_URL, {
          autoInteract: false,
          autoUpdate: true,
          onLoad: () => resolve(pending),
          onError: (err) => reject(err),
        });
      });
      model = loaded;
      app.stage.addChild(loaded);
      const vw = Math.max(120, Math.round(window.innerWidth));
      const vh = Math.max(140, Math.round(window.innerHeight));
      canvas.width = vw;
      canvas.height = vh;
      try {
        app.renderer.resize(vw, vh);
      } catch {}
      fitModelToCanvas();
      // Wait a couple ticks for initial pose before tightening visible framing.
      setTimeout(() => measureAndRefitVisibleArt(), 250);
      const mm = loaded.internalModel?.motionManager;
      if (mm && typeof mm.on === "function") {
        mm.on("motionStart", handleMotionStart);
        mm.on("motionFinish", handleMotionFinish);
      }
      modelLoaded = true;
      syncRenderTickers();
      showBubble("大肥鱼（ds-h-v3）上线啦喵~", 3500);
      // Apply state if Orca already pushed one before model finished loading
      if (lastPayload) {
        const prev = lastPayload;
        lastState = null;
        lastTargetKey = "";
        applyState(prev);
      }
    } catch (err) {
      modelError = String(err && err.message ? err.message : err);
      log("warn", `ds-h-v3 model load failed: ${modelError}`);
    }

    let alphaReadbackOk = false;
    let transparentRatio = -1;
    try {
      const gl = app.renderer.gl;
      if (gl && typeof gl.readPixels === "function") {
        const px = new Uint8Array(canvas.width * canvas.height * 4);
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let transparent = 0;
        for (let i = 3; i < px.length; i += 4) {
          if (px[i] <= ALPHA_VISIBLE) transparent++;
        }
        transparentRatio = +(transparent / (canvas.width * canvas.height)).toFixed(3);
        alphaReadbackOk = true;
      }
    } catch (err) {
      log("warn", `readPixels failed: ${err}`);
    }

    postIpc({
      cmd: "probe-result",
      ok: checks.hasPIXI && checks.hasLive2DModel && checks.hasCubismCore && checks.hasWebGL2 && alphaReadbackOk && modelLoaded,
      detail: JSON.stringify({
        model: "ds-h-v3",
        motionGroups: Object.keys(motionDefs),
        checks,
        renderer: app.renderer.type,
        webglVersion: app.renderer.gl?.getParameter?.(app.renderer.gl.VERSION),
        modelLoaded,
        modelError,
        alphaReadbackOk,
        transparentRatio,
      }),
    });
  }

  boot().catch((err) => {
    log("error", err && err.stack ? err.stack : String(err));
    postIpc({ cmd: "probe-result", ok: false, detail: String(err) });
  });
})();
