(() => {
  const {
    PersonaCatalog,
    HostBridge,
    BubbleView,
    OverlayHudView,
    FallbackCardView,
    ContextMenuController,
    WebGLRecoveryGuard,
    MotionDirector,
    Live2DStage,
  } = window.Live2DPet;

  const DEFAULT_MODEL_URL =
    "https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Hiyori/Hiyori.model3.json";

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

  /**
   * Top-level frontend OOP application orchestrating the Live2D stage, motion director,
   * persona lines, HUD views, fallback card, and host IPC synchronization.
   */
  class PetApplication {
    constructor() {
      this.canvas = document.getElementById("stage");
      this.bridge = new HostBridge();
      this.personas = new PersonaCatalog("healing");
      this.bubble = new BubbleView(document.getElementById("bubble"));
      this.hud = new OverlayHudView(
        document.getElementById("badge"),
        document.getElementById("zoom-tip")
      );
      this.fallbackCard = new FallbackCardView(
        document.getElementById("fallback-card"),
        this.canvas
      );

      this.currentModelUrl = DEFAULT_MODEL_URL;
      this.currentModelId = "hiyori";
      this.modelReloadBusy = false;
      this.pendingModelUrl = null;

      this.settings = {
        persona: "healing",
        maxFps: 30,
        enableSing: true,
        singDelaySec: 15,
        badgeVisibility: "off",
      };

      this.isActive = true;
      this.lastHit = false;
      this.gazeX = 0;
      this.gazeY = 0;
      this.hasGaze = false;
      this.suppressFocusUntil = 0;
      this.currentZoomPct = 100;

      this.lastState = null;
      this.lastPayload = null;
      this.workspaceName = "";
      this.displayLabel = "";
      this.targetMode = "workspace";
      this.pinnedSessionId = "";
      this.lastTargetKey = "";
      this.badgeMode = "智能";

      this.stageTimers = [];
      this.currentStageIdx = 0;
      this.thinkingSingTimer = 0;
      this.thinkingSingActive = false;
      this.thinkingSingPending = false;

      this.contextMenu = new ContextMenuController(
        document.getElementById("ctx-menu"),
        this.bridge,
        {
          onMenuStateChanged: (open) => {
            this.lastHit = open;
            this.syncBadge();
          },
          onResetZoom: () => {
            this.currentZoomPct = 100;
          },
        }
      );

      this.director = new MotionDirector(this.bridge, {
        isActive: () => this.isActive,
        getCurrentState: () => this.lastState,
        onLyricCue: (text) => this.bubble.show(text, 0, { isLyric: true }),
        onClearLyricBubble: () => {
          if (this.bubble.isLyric) this.bubble.hide();
        },
        onMotionFinished: (req) => this.handleMotionFinished(req),
      });

      this.stage = new Live2DStage(this.canvas, this.bridge);
      this.webglGuard = new WebGLRecoveryGuard(this.canvas, this.bridge, (reason) => {
        this.fallbackCard.show({
          title: "WebGL 渲染不可用",
          hint: "显卡驱动重置后未能恢复渲染，可重载插件重试",
          detail: reason,
        });
      });
    }

    static modeLabelOf(data) {
      const mode = data?.click_mode;
      if (mode === "always") return "全穿透";
      if (mode === "never") return "拖动";
      return "智能";
    }

    syncBadge() {
      this.hud.syncBadgeVisibility(
        this.settings.badgeVisibility,
        this.lastHit,
        this.contextMenu.isOpen()
      );
    }

    clearThinkingTimers() {
      if (this.thinkingSingTimer) {
        clearTimeout(this.thinkingSingTimer);
        this.thinkingSingTimer = 0;
      }
      for (const t of this.stageTimers) clearTimeout(t);
      this.stageTimers = [];
      this.currentStageIdx = 0;
      this.thinkingSingActive = false;
      this.thinkingSingPending = false;
    }

    showResidentStateLine(state, stageIdx = 0) {
      const pool = this.personas.getStatePool(state, stageIdx);
      if (pool) {
        this.bubble.show(this.personas.pickLine(pool), 0);
      }
    }

    scheduleSingIfEnabled() {
      if (this.thinkingSingTimer) {
        clearTimeout(this.thinkingSingTimer);
        this.thinkingSingTimer = 0;
      }
      if (
        this.lastState !== "thinking" ||
        !this.settings.enableSing ||
        !this.director.hasMotionGroup(["Working"])
      ) {
        return;
      }
      const delayMs = Math.max(0, (Number(this.settings.singDelaySec) || 0) * 1000);
      const triggerSing = () => {
        this.thinkingSingTimer = 0;
        if (this.lastState !== "thinking" || !this.stage.isReady || !this.settings.enableSing) {
          return;
        }
        if (this.director.isPlayingInteraction()) {
          this.thinkingSingPending = true;
          return;
        }
        this.thinkingSingActive = true;
        void this.director.startGroup(["Working", "Thinking"], {
          kind: "state",
          slot: "thinking",
        });
      };
      if (delayMs === 0) {
        triggerSing();
      } else {
        this.thinkingSingTimer = setTimeout(triggerSing, delayMs);
      }
    }

    enterStateBehavior(state) {
      this.clearThinkingTimers();
      this.director.clearScript();

      if (state === "thinking") {
        this.showResidentStateLine("thinking", 0);
        if (
          this.settings.enableSing &&
          Number(this.settings.singDelaySec) === 0 &&
          this.director.hasMotionGroup(["Working"])
        ) {
          this.scheduleSingIfEnabled();
          return;
        }
        void this.director.startGroup(["Thinking", "Idle"], {
          kind: "state",
          slot: "thinking",
        });
        this.stageTimers.push(
          setTimeout(() => {
            if (this.lastState !== "thinking" || this.thinkingSingActive) return;
            this.currentStageIdx = 1;
            this.showResidentStateLine("thinking", 1);
          }, 28000),
          setTimeout(() => {
            if (this.lastState !== "thinking" || this.thinkingSingActive) return;
            this.currentStageIdx = 2;
            this.showResidentStateLine("thinking", 2);
          }, 55000)
        );
        this.scheduleSingIfEnabled();
        return;
      }

      if (state === "waiting") {
        this.showResidentStateLine("waiting", 0);
        this.stageTimers.push(
          setTimeout(() => {
            if (this.lastState !== "waiting") return;
            this.currentStageIdx = 1;
            this.showResidentStateLine("waiting", 1);
          }, 30000),
          setTimeout(() => {
            if (this.lastState !== "waiting") return;
            this.currentStageIdx = 2;
            this.showResidentStateLine("waiting", 2);
          }, 90000)
        );
        void this.director.startGroup(STATE_MOTION_MAP.waiting, {
          kind: "state",
          slot: "waiting",
        });
        return;
      }

      const pool = this.personas.getStatePool(state, 0);
      if (pool) {
        this.bubble.show(this.personas.pickLine(pool), 3500);
      }
      void this.director.startGroup(STATE_MOTION_MAP[state] || ["Idle"], {
        kind: "state",
        slot: state,
      });
    }

    handleMotionFinished(req) {
      if (this.thinkingSingPending && this.lastState === "thinking") {
        this.thinkingSingPending = false;
        this.thinkingSingActive = true;
        void this.director.startGroup(["Working", "Thinking"], {
          kind: "state",
          slot: "thinking",
        });
        return;
      }

      const sm = this.director.scriptedMotion;
      if (sm && (req.kind === "interaction" || sm.script?.loop)) {
        if (
          req.kind === "interaction" &&
          !sm.script?.lyrics &&
          (this.lastState === "thinking" || this.lastState === "waiting")
        ) {
          this.showResidentStateLine(this.lastState, this.currentStageIdx);
        }
        void this.director.startGroup([sm.group], {
          index: sm.index,
          kind: "state",
          slot: this.lastState || "",
          resume: true,
        });
        return;
      }

      if (req.kind === "interaction" && this.lastState) {
        if (this.lastState === "thinking" || this.lastState === "waiting") {
          this.showResidentStateLine(this.lastState, this.currentStageIdx);
        }
        if (this.lastState !== "idle") {
          void this.director.startGroup(STATE_MOTION_MAP[this.lastState] || ["Idle"], {
            kind: "state",
            slot: this.lastState,
          });
        }
      }
    }

    applyIncomingSettings(raw) {
      if (!raw || typeof raw !== "object") return;
      const prevFps = this.settings.maxFps;
      const prevEnableSing = this.settings.enableSing;
      const prevSingDelay = this.settings.singDelaySec;
      let personaChanged = false;

      if (typeof raw.persona === "string" && this.personas.has(raw.persona)) {
        personaChanged = this.personas.setPersona(raw.persona);
        this.settings.persona = raw.persona;
      }
      if (raw.maxFps === 60 || raw.maxFps === 30) {
        this.settings.maxFps = raw.maxFps;
      }
      if (typeof raw.enableSing === "boolean") {
        this.settings.enableSing = raw.enableSing;
      }
      if (typeof raw.singDelaySec === "number" && Number.isFinite(raw.singDelaySec)) {
        this.settings.singDelaySec = Math.max(0, Math.min(180, Math.round(raw.singDelaySec)));
      }
      if (
        raw.badgeVisibility === "off" ||
        raw.badgeVisibility === "hover" ||
        raw.badgeVisibility === "always"
      ) {
        this.settings.badgeVisibility = raw.badgeVisibility;
      }

      if (this.settings.maxFps !== prevFps) {
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
      }
      this.syncBadge();

      if (
        personaChanged &&
        (this.lastState === "thinking" || this.lastState === "waiting") &&
        !this.thinkingSingActive &&
        !this.director.hasActiveLyrics()
      ) {
        this.showResidentStateLine(this.lastState, this.currentStageIdx);
      }

      if (
        this.lastState === "thinking" &&
        this.stage.isReady &&
        (this.settings.enableSing !== prevEnableSing ||
          this.settings.singDelaySec !== prevSingDelay)
      ) {
        if (!this.settings.enableSing && this.thinkingSingActive) {
          this.thinkingSingActive = false;
          this.director.clearScript();
          this.showResidentStateLine("thinking", this.currentStageIdx);
          void this.director.startGroup(["Thinking", "Idle"], {
            kind: "state",
            slot: "thinking",
          });
        } else if (this.settings.enableSing && !this.thinkingSingActive) {
          this.scheduleSingIfEnabled();
        }
      }
    }

    async switchModelUrl(nextUrl) {
      const targetUrl = typeof nextUrl === "string" && nextUrl.trim() ? nextUrl.trim() : DEFAULT_MODEL_URL;
      if (targetUrl === this.currentModelUrl && this.stage.isReady) return;
      if (this.modelReloadBusy) {
        this.pendingModelUrl = targetUrl;
        return;
      }
      this.modelReloadBusy = true;
      try {
        await this.stage.loadModel(targetUrl, this.director);
        this.currentModelUrl = targetUrl;
        this.fallbackCard.hide();
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
        if (this.lastState) {
          this.enterStateBehavior(this.lastState);
        }
      } catch (err) {
        const msg = String(err?.message || err);
        this.bridge.log("warn", `model switch failed (${targetUrl}): ${msg}`);
        this.fallbackCard.show({
          title: "Live2D 模型加载失败",
          hint: "可在设置中切换内置 CDN 模型、填写镜像前缀后重试，或指定本地 .model3.json",
          detail: msg,
        });
      } finally {
        this.modelReloadBusy = false;
        if (this.pendingModelUrl && this.pendingModelUrl !== this.currentModelUrl) {
          const queued = this.pendingModelUrl;
          this.pendingModelUrl = null;
          void this.switchModelUrl(queued);
        } else {
          this.pendingModelUrl = null;
        }
      }
    }

    applyState(next) {
      if (next && typeof next === "object") {
        this.lastPayload = next;
      }
      if (next?.settings) {
        this.applyIncomingSettings(next.settings);
      }
      if (typeof next?.model_id === "string" && next.model_id.trim()) {
        this.currentModelId = next.model_id.trim();
      }
      if (typeof next?.model_url === "string" && next.model_url.trim()) {
        const incomingUrl = next.model_url.trim();
        if (this.stage.app && incomingUrl !== this.currentModelUrl) {
          void this.switchModelUrl(incomingUrl);
        } else if (!this.stage.app) {
          this.currentModelUrl = incomingUrl;
        }
      }
      const state = typeof next?.state === "string" ? next.state : "idle";
      this.workspaceName = typeof next?.workspace_name === "string" ? next.workspace_name : "";
      this.displayLabel =
        typeof next?.display_label === "string" ? next.display_label : this.workspaceName;
      this.targetMode = next?.target_mode === "session" ? "session" : "workspace";
      this.pinnedSessionId =
        typeof next?.pinned_session_id === "string" ? next.pinned_session_id : "";

      this.contextMenu.syncModel({
        targetMode: this.targetMode,
        pinnedSessionId: this.pinnedSessionId,
        workspaceName: this.workspaceName,
        sessions: Array.isArray(next?.sessions) ? next.sessions : this.contextMenu.model.sessions,
        zoomPct: this.currentZoomPct,
      });

      const nextTargetKey =
        typeof next?.target_key === "string"
          ? next.target_key
          : `${this.targetMode}:${this.workspaceName}`;
      const targetSwitched = Boolean(
        this.lastTargetKey && nextTargetKey && nextTargetKey !== this.lastTargetKey
      );
      this.lastTargetKey = nextTargetKey;

      this.badgeMode = PetApplication.modeLabelOf(next);
      this.hud.setBadgeText(
        this.displayLabel
          ? `${this.displayLabel} · ${state} · ${this.badgeMode}`
          : `${state} · ${this.badgeMode}`
      );
      this.syncBadge();

      if (!this.stage.isReady) return;

      if (state !== this.lastState) {
        this.lastState = state;
        this.enterStateBehavior(state);
      } else if (targetSwitched) {
        const toastLabel = this.displayLabel || this.workspaceName || "当前目标";
        if (state === "done" && this.targetMode === "session") {
          this.enterStateBehavior("done");
        } else if (!this.thinkingSingActive && !this.director.hasActiveLyrics()) {
          const prefix = this.targetMode === "session" ? "已锁定" : "已切到";
          this.bubble.show(
            `${prefix}「${toastLabel}」(${state})~`,
            state === "thinking" || state === "waiting" ? 0 : 2800
          );
        }
      }
    }

    bindHostCallbacks() {
      this.bridge.bindWindowHooks({
        onOrcaState: (data) => this.applyState(data),
        onSetActive: (active) => {
          this.isActive = Boolean(active);
          if (!this.isActive) {
            this.director.pauseScript();
            this.contextMenu.close();
          }
          this.stage.syncTickers(this.isActive, this.settings.maxFps);
        },
        onGlobalCursor: (nx, ny, lx, ly) => {
          const sym = this.stage.computeSymmetricGaze(nx, ny, lx, ly);
          this.gazeX = sym.x;
          this.gazeY = sym.y;
          this.hasGaze = true;
          if (
            !this.isActive ||
            !this.stage.isReady ||
            this.director.focusSuppressed ||
            Date.now() < this.suppressFocusUntil
          ) {
            return;
          }
          this.stage.applyGaze(this.gazeX, this.gazeY);
        },
        onProbeHit: (lx, ly) => {
          if (this.contextMenu.isOpen()) {
            if (!this.lastHit) {
              this.lastHit = true;
              this.bridge.post("hit-state", { hit: true });
            }
            return;
          }
          const vx = lx * window.innerWidth;
          const vy = ly * window.innerHeight;
          const hit = this.fallbackCard.isVisible()
            ? this.fallbackCard.containsPoint(vx, vy)
            : this.stage.probeAlphaAt(vx, vy);
          if (hit !== this.lastHit) {
            this.lastHit = hit;
            this.syncBadge();
            this.bridge.post("hit-state", { hit });
          }
        },
        onZoomChanged: (_zoom, pct) => {
          if (typeof pct === "number" && Number.isFinite(pct)) {
            this.currentZoomPct = Math.round(pct);
            this.contextMenu.syncModel({ zoomPct: this.currentZoomPct });
          }
          this.hud.showZoomToast(this.currentZoomPct, 850);
          this.stage.resizeToViewport();
        },
        onSyncZoomPct: (pct) => {
          if (typeof pct === "number" && Number.isFinite(pct)) {
            this.currentZoomPct = Math.round(pct);
            this.contextMenu.syncModel({ zoomPct: this.currentZoomPct });
          }
        },
        onCloseContextMenu: () => {
          this.contextMenu.close({ notifyHost: false });
        },
        onCursorLeave: () => {
          if (!this.contextMenu.isOpen()) {
            this.lastHit = false;
            this.syncBadge();
          }
        },
      });
    }

    bindCanvasInteractions() {
      this.fallbackCard.bindInteractions({
        onHide: () => this.bridge.post("quit"),
        onStartDrag: () => this.bridge.post("start-drag"),
        onContextMenu: (x, y) => this.contextMenu.openAt(x, y),
      });

      if (!this.canvas) return;
      let downPos = null;

      this.canvas.addEventListener("pointerdown", (e) => {
        if (this.contextMenu.isOpen()) {
          this.contextMenu.close();
          return;
        }
        if (e.button === 0) downPos = { x: e.clientX, y: e.clientY };
      });

      this.canvas.addEventListener("pointercancel", () => {
        downPos = null;
      });

      this.canvas.addEventListener("pointermove", (e) => {
        if (!downPos) return;
        if (!(e.buttons & 1)) {
          downPos = null;
          return;
        }
        if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 6) {
          downPos = null;
          this.bridge.post("start-drag");
        }
      });

      this.canvas.addEventListener("pointerup", (e) => {
        if (!downPos) return;
        const dist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
        downPos = null;
        if (dist <= 6 && this.stage.isReady) {
          const rect = this.canvas.getBoundingClientRect();
          const part = this.stage.classifyTap(e.clientX - rect.left, e.clientY - rect.top);
          const pool = this.personas.getTapPool(part);
          this.bubble.show(this.personas.pickLine(pool), 2800);
          this.suppressFocusUntil = Date.now() + 1800;
          void this.director.startGroup(TAP_MOTION_MAP[part] || ["TapBody"], {
            kind: "interaction",
            slot: part,
          });
        }
      });

      this.canvas.addEventListener(
        "wheel",
        (e) => {
          if (e.ctrlKey) {
            e.preventDefault();
            this.bridge.post("wheel-zoom", { delta: e.deltaY });
          }
        },
        { passive: false }
      );

      this.canvas.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        downPos = null;
        this.contextMenu.openAt(e.clientX, e.clientY);
      });
    }

    async boot() {
      this.bindHostCallbacks();
      this.bindCanvasInteractions();
      this.webglGuard.install();

      const checks = Live2DStage.checkRuntimeCapabilities();
      this.bridge.log("info", `runtime checks: ${JSON.stringify(checks)}`);

      if (!checks.hasPIXI || !checks.hasLive2DModel || !checks.hasCubismCore) {
        this.fallbackCard.show({
          title: "Live2D 运行时缺失",
          hint: "请检查 web/vendor/ 下的 Pixi 与 Cubism 运行时文件",
          detail: JSON.stringify(checks),
        });
        this.bridge.post("probe-result", { ok: false, detail: JSON.stringify(checks) });
        return;
      }

      try {
        this.stage.initPixi(() => {
          if (!this.isActive || !this.stage.isReady) {
            this.director.pauseScript();
            return;
          }
          if (
            this.hasGaze &&
            !this.director.focusSuppressed &&
            Date.now() >= this.suppressFocusUntil
          ) {
            this.stage.applyGaze(this.gazeX, this.gazeY);
          }
          this.director.syncLyrics(this.isActive);
        });
      } catch (err) {
        const msg = String(err?.message || err);
        this.fallbackCard.show({
          title: "WebGL 初始化失败",
          hint: "当前环境无法创建透明 WebGL 画布",
          detail: msg,
        });
        this.bridge.post("probe-result", { ok: false, detail: msg });
        return;
      }

      let modelLoaded = false;
      let modelError = null;
      let motionGroups = [];
      try {
        const defs = await this.stage.loadModel(this.currentModelUrl, this.director);
        motionGroups = Object.keys(defs);
        modelLoaded = true;
        this.fallbackCard.hide();
        this.stage.syncTickers(this.isActive, this.settings.maxFps);
        this.bubble.show("Live2D 桌宠上线啦喵~", 3200);
        if (this.lastPayload) {
          const cached = this.lastPayload;
          this.lastState = null;
          this.lastTargetKey = "";
          this.applyState(cached);
        }
      } catch (err) {
        modelError = String(err?.message || err);
        this.bridge.log("warn", `model load failed (${this.currentModelUrl}): ${modelError}`);
        this.fallbackCard.show({
          title: "Live2D 模型加载失败",
          hint: "请在 Orca 设置 → 插件 → Live2D Pet 切换模型，或运行命令下载所选模型包",
          detail: modelError,
        });
      }

      const diag = this.stage.measureAlphaDiagnostics();
      this.bridge.post("probe-result", {
        ok:
          checks.hasPIXI &&
          checks.hasLive2DModel &&
          checks.hasCubismCore &&
          checks.hasWebGL2 &&
          diag.alphaReadbackOk &&
          modelLoaded,
        detail: JSON.stringify({
          model: this.currentModelId,
          modelUrl: this.currentModelUrl,
          motionGroups,
          checks,
          renderer: diag.renderer,
          webglVersion: diag.webglVersion,
          modelLoaded,
          modelError,
          alphaReadbackOk: diag.alphaReadbackOk,
          transparentRatio: diag.transparentRatio,
        }),
      });
    }
  }

  window.Live2DPet.PetApplication = PetApplication;

  const app = new PetApplication();
  app.boot().catch((err) => {
    app.bridge.log("error", err?.stack || String(err));
    app.bridge.post("probe-result", { ok: false, detail: String(err) });
  });
})();
