(() => {
  const DEFAULT_MODEL_URL = "./models/ds-h-v3/ds-h-v3.model3.json";

  const COPY = {
    idle: ["一直陪着你哦~", "大肥鱼待机中，随时叫我~"],
    thinking: ["认真思考中…", "让我想想方案哦~"],
    waiting: ["等你拍板呢~", "需要你确认一下！"],
    done: ["搞定啦！辛苦了~", "完成！要投喂白米饭吗？"],
    error: ["哎呀出错了…一起看看？", "遇到点小问题~"],
    tapHead: ["摸头好舒服~", "嗯~ 再摸一下下！", "再摸…也不是不行啦~"],
    tapArm: ["牵手手出发~", "击掌！耶！"],
    tapLeg: ["痒痒痒，别碰腿啦~", "再挠就站不稳咯~"],
    tapBody: ["嘿嘿，跳一个给你看~", "在陪着你呢！", "收到你的戳戳啦~"],
  };

  // ds-h-v3 calibrated animation & tap config (from ccgui-plugin-live2d-pets README)
  const STATE_MOTION_MAP = {
    idle: ["Idle"],
    thinking: ["Working", "Thinking"],
    waiting: ["Waiting"],
    done: ["Done"],
    error: ["Failed"],
  };
  const TAP_MOTION_MAP = {
    head: ["TapHead", "TapBody"],
    arm: ["TapArm", "TapBody"],
    leg: ["TapLeg", "TapBody"],
    body: ["TapJump", "TapBody"],
  };
  const SPATIAL_TAP = { headMaxNy: 0.32, legMinNy: 0.82, armMinNy: 0.28 };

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
  let zoomTipTimer = 0;
  let workspaceName = "";
  let menuOpen = false;

  function showBubble(text, ms = 3200) {
    if (!bubbleEl) return;
    bubbleEl.textContent = text;
    bubbleEl.classList.add("visible");
    if (bubbleTimer) clearTimeout(bubbleTimer);
    if (ms > 0) {
      bubbleTimer = setTimeout(() => bubbleEl.classList.remove("visible"), ms);
    }
  }

  function pick(list) {
    return list[Math.floor(Math.random() * list.length)];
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
  let suppressFocusUntil = 0;
  let badgeMode = "智能";
  let activeLoop = null; // { group, index, script, elapsedMs, cueIndex }
  let pendingResume = null;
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

  function playMotionGroup(candidates, priority, { index, resumeAfter, isState } = {}) {
    if (!model) return false;
    const found = resolveMotion(candidates);
    if (!found) return false;
    const pickedIndex =
      typeof index === "number" && index >= 0 && index < found.count
        ? index
        : Math.floor(Math.random() * found.count);
    const rawList = motionDefs[found.group] || [];
    const script = parseScript(rawList[pickedIndex]);
    try {
      const mm = model.internalModel?.motionManager;
      const effectivePriority = isState ? 3 : priority;
      if (mm && typeof mm.stopAllMotions === "function" && (isState || effectivePriority >= 3)) {
        mm.stopAllMotions();
      }
      if (isState) {
        activeLoop = script?.loop
          ? {
              group: found.group,
              index: pickedIndex,
              script,
              elapsedMs: 0,
              cueIndex: -1,
            }
          : null;
        pendingResume = null;
      } else if (resumeAfter && activeLoop) {
        pendingResume = { ...activeLoop };
      }
      void model.motion(found.group, pickedIndex, effectivePriority);
      if (isState && script?.lyrics?.cues?.[0]) {
        activeLoop.cueIndex = 0;
        showBubble(script.lyrics.cues[0].Text, 0);
      }
      return true;
    } catch (err) {
      log("warn", `motion play failed (${found.group}[${pickedIndex}]): ${err}`);
      return false;
    }
  }

  function modeLabelOf(data) {
    const mode = data && data.click_mode;
    if (mode === "always") return "全穿透";
    if (mode === "never") return "拖动";
    return "智能";
  }

  function applyState(next) {
    if (next && typeof next === "object") {
      lastPayload = next;
    }
    const state = next && typeof next.state === "string" ? next.state : "idle";
    workspaceName = next && typeof next.workspace_name === "string" ? next.workspace_name : "";
    badgeMode = modeLabelOf(next);
    badgeEl.textContent = workspaceName
      ? `${workspaceName} · ${state} · ${badgeMode}`
      : `${state} · ${badgeMode}`;
    if (state !== lastState && model) {
      lastState = state;
      const pool = COPY[state];
      const priority = state === "idle" ? 1 : 2;
      const played = playMotionGroup(STATE_MOTION_MAP[state] || ["Idle"], priority, {
        isState: true,
      });
      // For Working lyrics motions, let the lyric cue own the bubble.
      if (!(played && activeLoop?.script?.lyrics) && pool) {
        showBubble(pick(pool), state === "thinking" || state === "waiting" ? 0 : 3500);
      }
    }
  }

  window.__onZoomChanged = (_zoom, pct) => {
    if (zoomTipEl) {
      zoomTipEl.textContent = `${pct}%`;
      zoomTipEl.classList.add("visible");
      if (zoomTipTimer) clearTimeout(zoomTipTimer);
      zoomTipTimer = setTimeout(() => zoomTipEl.classList.remove("visible"), 850);
    }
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

  function closeContextMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    if (ctxMenuEl) ctxMenuEl.classList.remove("visible");
  }

  window.__setPetActive = (active) => {
    isActive = Boolean(active);
    if (!isActive) closeContextMenu();
    if (!app || !app.ticker) return;
    try {
      if (isActive) app.ticker.start();
      else app.ticker.stop();
    } catch {}
  };

  window.__onGlobalCursor = (nx, ny) => {
    gazeX = nx;
    gazeY = ny;
    hasGaze = true;
    if (!isActive || !model || Date.now() < suppressFocusUntil) return;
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
      if (!isActive || !model) return;
      if (hasGaze && Date.now() >= suppressFocusUntil) {
        try {
          const fc = model.internalModel?.focusController;
          if (fc && typeof fc.focus === "function") fc.focus(gazeX, gazeY, false);
        } catch {}
      }
      // Advance lyric cues for looping CCGUI motions (e.g. ds-h-v3 Working songs)
      if (activeLoop?.script?.lyrics && !pendingResume) {
        const dt = app.ticker.elapsedMS || 33;
        activeLoop.elapsedMs += dt;
        const { duration, cues } = activeLoop.script.lyrics;
        const sec = (activeLoop.elapsedMs / 1000) % duration;
        let idx = 0;
        for (let i = 0; i < cues.length; i++) {
          if (cues[i].Time <= sec) idx = i;
          else break;
        }
        if (idx !== activeLoop.cueIndex) {
          activeLoop.cueIndex = idx;
          showBubble(cues[idx].Text, 0);
        }
      }
    });

    let downPos = null;
    canvas.addEventListener("pointerdown", (e) => {
      closeContextMenu();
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
        showBubble(pick(COPY[key]), 2800);
        suppressFocusUntil = Date.now() + 1800;
        playMotionGroup(TAP_MOTION_MAP[part] || ["TapBody"], 3, { resumeAfter: true });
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
      const menuW = 136;
      const menuH = 98;
      const x = Math.max(6, Math.min(window.innerWidth - menuW - 6, e.clientX));
      const y = Math.max(6, Math.min(window.innerHeight - menuH - 6, e.clientY));
      ctxMenuEl.style.left = `${x}px`;
      ctxMenuEl.style.top = `${y}px`;
      ctxMenuEl.classList.add("visible");
      menuOpen = true;
      lastHit = true;
      postIpc({ cmd: "hit-state", hit: true });
    });

    if (ctxMenuEl) {
      ctxMenuEl.addEventListener("click", (e) => {
        const btn = e.target && e.target.closest ? e.target.closest("button[data-action]") : null;
        if (!btn) return;
        const action = btn.getAttribute("data-action");
        closeContextMenu();
        if (action === "reset-zoom") {
          postIpc({ cmd: "reset-zoom" });
        } else if (action === "quit") {
          postIpc({ cmd: "quit" });
        }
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
        mm.on("motionFinish", () => {
          if (pendingResume) {
            const r = pendingResume;
            pendingResume = null;
            activeLoop = r;
            try {
              void model.motion(r.group, r.index, 2);
            } catch {}
          } else if (activeLoop?.script?.loop) {
            try {
              void model.motion(activeLoop.group, activeLoop.index, 2);
            } catch {}
          }
        });
      }
      modelLoaded = true;
      showBubble("大肥鱼（ds-h-v3）上线啦喵~", 4500);
      // Apply state if Orca already pushed one before model finished loading
      if (lastPayload) {
        const prev = lastPayload;
        lastState = null;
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
