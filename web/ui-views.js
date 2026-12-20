(() => {
  const ns = (window.Live2DPet = window.Live2DPet || {});

  /**
   * Encapsulates WebView2 <-> Rust host IPC messaging and global window callback registration.
   */
  class HostBridge {
    post(cmd, extra = {}) {
      try {
        if (window.ipc && typeof window.ipc.postMessage === "function") {
          window.ipc.postMessage(JSON.stringify({ cmd, ...extra }));
        }
      } catch (err) {
        console.error("ipc failed", err);
      }
    }

    log(level, message) {
      this.post("log", { level, message: String(message) });
    }

    bindWindowHooks(handlers) {
      window.__onOrcaState = handlers.onOrcaState;
      window.__setPetActive = handlers.onSetActive;
      window.__onGlobalCursor = handlers.onGlobalCursor;
      window.__probeHit = handlers.onProbeHit;
      window.__onZoomChanged = handlers.onZoomChanged;
      window.__syncZoomPct = handlers.onSyncZoomPct;
      window.__closeContextMenu = handlers.onCloseContextMenu;
      window.__onCursorLeave = handlers.onCursorLeave;
    }
  }

  /**
   * Manages the top speech/lyric bubble above the Live2D character.
   */
  class BubbleView {
    constructor(element) {
      this.el = element;
      this.timer = 0;
      this.lyricMode = false;
    }

    get isLyric() {
      return this.lyricMode;
    }

    hide() {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = 0;
      }
      this.lyricMode = false;
      if (this.el) this.el.classList.remove("visible");
    }

    show(text, durationMs = 3200, { isLyric = false } = {}) {
      if (!this.el || !text) return;
      this.lyricMode = Boolean(isLyric);
      this.el.textContent = text;
      this.el.classList.add("visible");
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = 0;
      }
      if (durationMs > 0) {
        this.timer = setTimeout(() => {
          this.timer = 0;
          this.lyricMode = false;
          this.el.classList.remove("visible");
        }, durationMs);
      }
    }
  }

  /**
   * Manages the status badge pill and transient Ctrl+Wheel zoom toast.
   */
  class OverlayHudView {
    constructor(badgeElement, zoomTipElement) {
      this.badgeEl = badgeElement;
      this.zoomTipEl = zoomTipElement;
      this.zoomTimer = 0;
    }

    setBadgeText(text) {
      if (this.badgeEl) {
        this.badgeEl.textContent = text;
      }
    }

    syncBadgeVisibility(visibilityMode, isHovered, isMenuOpen) {
      if (!this.badgeEl) return;
      const show =
        visibilityMode === "always" ||
        (visibilityMode === "hover" && isHovered && !isMenuOpen);
      this.badgeEl.classList.toggle("visible", Boolean(show));
    }

    showZoomToast(pct, durationMs = 850) {
      if (!this.zoomTipEl) return;
      this.zoomTipEl.textContent = `${pct}%`;
      this.zoomTipEl.classList.add("visible");
      if (this.zoomTimer) clearTimeout(this.zoomTimer);
      this.zoomTimer = setTimeout(() => {
        this.zoomTimer = 0;
        this.zoomTipEl.classList.remove("visible");
      }, durationMs);
    }
  }

  /**
   * Renders an interactive fallback card when model assets are absent (e.g. fresh clone 404)
   * or when WebGL context recovery is permanently unavailable.
   */
  class FallbackCardView {
    constructor(cardElement, canvasElement) {
      this.cardEl = cardElement;
      this.canvasEl = canvasElement;
      this.titleEl = cardElement ? cardElement.querySelector(".fb-title") : null;
      this.hintEl = cardElement ? cardElement.querySelector(".fb-hint") : null;
      this.detailEl = cardElement ? cardElement.querySelector(".fb-detail") : null;
      this.hideBtn = cardElement ? cardElement.querySelector("[data-fallback-hide]") : null;
      this.visible = false;
    }

    isVisible() {
      return this.visible;
    }

    show({ title, hint, detail = "" }) {
      if (!this.cardEl) return;
      if (this.titleEl && title) this.titleEl.textContent = title;
      if (this.hintEl && hint) this.hintEl.textContent = hint;
      if (this.detailEl) this.detailEl.textContent = detail;
      if (this.canvasEl) this.canvasEl.style.display = "none";
      this.cardEl.classList.add("visible");
      this.visible = true;
    }

    hide() {
      if (!this.cardEl) return;
      this.cardEl.classList.remove("visible");
      if (this.canvasEl) this.canvasEl.style.display = "block";
      this.visible = false;
    }

    containsPoint(clientX, clientY) {
      if (!this.visible || !this.cardEl) return false;
      const rect = this.cardEl.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      );
    }

    bindInteractions({ onHide, onStartDrag, onContextMenu }) {
      if (!this.cardEl) return;
      if (this.hideBtn) {
        this.hideBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
        this.hideBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          onHide();
        });
      }
      let downPos = null;
      this.cardEl.addEventListener("pointerdown", (e) => {
        if (e.button === 0) downPos = { x: e.clientX, y: e.clientY };
      });
      this.cardEl.addEventListener("pointercancel", () => {
        downPos = null;
      });
      this.cardEl.addEventListener("pointermove", (e) => {
        if (!downPos) return;
        if (!(e.buttons & 1)) {
          downPos = null;
          return;
        }
        if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 6) {
          downPos = null;
          onStartDrag();
        }
      });
      this.cardEl.addEventListener("pointerup", () => {
        downPos = null;
      });
      this.cardEl.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        downPos = null;
        onContextMenu(e.clientX, e.clientY);
      });
    }
  }

  /**
   * Minimalist two-level context menu (`root` / `sessions`) with DOM signature diffing
   * and click-through lock coordination.
   */
  class ContextMenuController {
    constructor(menuElement, bridge, callbacks) {
      this.el = menuElement;
      this.bridge = bridge;
      this.callbacks = callbacks;
      this.open = false;
      this.view = "root";
      this.pointerDown = false;
      this.lastSignature = "";
      this.lastActAt = 0;

      this.model = {
        targetMode: "workspace",
        pinnedSessionId: "",
        workspaceName: "",
        sessions: [],
        zoomPct: 100,
      };

      this.bindDomEvents();
    }

    isOpen() {
      return this.open;
    }

    syncModel(partial) {
      Object.assign(this.model, partial);
      if (this.open && !this.pointerDown && this.computeSignature() !== this.lastSignature) {
        this.render();
      }
    }

    computeSignature() {
      const m = this.model;
      const items = Array.isArray(m.sessions)
        ? m.sessions
            .map((s) => `${s?.id || ""}:${s?.state || ""}:${s?.title || ""}:${s?.workspaceName || ""}`)
            .join("|")
        : "";
      return `${this.view}#${m.zoomPct}#${m.targetMode}#${m.pinnedSessionId}#${m.workspaceName}#${items}`;
    }

    clampInViewport() {
      if (!this.el || !this.el.classList.contains("visible")) return;
      const curLeft = parseFloat(this.el.style.left) || 6;
      const curTop = parseFloat(this.el.style.top) || 6;
      const rect = this.el.getBoundingClientRect();
      const menuW = Math.ceil(rect.width) || 168;
      const menuH = Math.ceil(rect.height) || 110;
      const x = Math.max(6, Math.min(window.innerWidth - menuW - 6, curLeft));
      const y = Math.max(6, Math.min(window.innerHeight - menuH - 6, curTop));
      this.el.style.left = `${x}px`;
      this.el.style.top = `${y}px`;
    }

    appendRow(action, label, { checked = false, sub = "", dotState = "", sessionId = "" } = {}) {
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

      this.el.appendChild(btn);
    }

    render() {
      if (!this.el) return;
      this.lastSignature = this.computeSignature();
      this.el.textContent = "";
      const m = this.model;

      if (this.view === "sessions") {
        this.appendRow("back-root", "‹ 返回");
        const sepTop = document.createElement("div");
        sepTop.className = "menu-sep";
        this.el.appendChild(sepTop);

        const validSessions = Array.isArray(m.sessions)
          ? m.sessions.filter((s) => s && s.id)
          : [];
        if (validSessions.length === 0) {
          const empty = document.createElement("div");
          empty.className = "menu-empty";
          empty.textContent = "暂无可锁定会话";
          this.el.appendChild(empty);
        } else {
          for (const s of validSessions) {
            const isPinned = m.targetMode === "session" && m.pinnedSessionId === s.id;
            const shortTitle = (s.title || s.id.slice(0, 8)).replace(
              /\s*\(\d{4}-\d{2}-\d{2}\)\s*$/,
              ""
            );
            const label = s.agent ? `${s.agent} · ${shortTitle}` : shortTitle;
            const otherWs =
              s.workspaceName && s.workspaceName !== m.workspaceName ? s.workspaceName : "";
            this.appendRow("pin-session", label, {
              checked: isPinned,
              dotState: s.state || "idle",
              sub: otherWs,
              sessionId: s.id,
            });
          }
        }
        this.clampInViewport();
        return;
      }

      this.appendRow("follow-workspace", "跟随工作区", {
        checked: m.targetMode !== "session",
        sub: m.workspaceName || "",
      });

      const sesCount = Array.isArray(m.sessions) ? m.sessions.filter((s) => s && s.id).length : 0;
      this.appendRow("open-sessions", "锁定会话", {
        checked: m.targetMode === "session",
        sub: sesCount > 0 ? `${sesCount} ›` : "›",
      });

      const sep = document.createElement("div");
      sep.className = "menu-sep";
      this.el.appendChild(sep);

      if (m.zoomPct !== 100) {
        this.appendRow("reset-zoom", "重置大小", {
          sub: `${m.zoomPct}%`,
        });
      }

      this.appendRow("quit", "隐藏桌宠");
      this.clampInViewport();
    }

    openAt(clientX, clientY) {
      if (!this.el) return;
      this.view = "root";
      this.bridge.post("refresh-sessions");
      this.render();
      this.el.style.left = "6px";
      this.el.style.top = "6px";
      this.el.classList.add("visible");
      const rect = this.el.getBoundingClientRect();
      const menuW = Math.ceil(rect.width) || 168;
      const menuH = Math.ceil(rect.height) || 110;
      const x = Math.max(6, Math.min(window.innerWidth - menuW - 6, clientX));
      const y = Math.max(6, Math.min(window.innerHeight - menuH - 6, clientY));
      this.el.style.left = `${x}px`;
      this.el.style.top = `${y}px`;
      this.open = true;
      this.callbacks.onMenuStateChanged(true);
      this.bridge.post("menu-state", { open: true });
    }

    close({ notifyHost = true } = {}) {
      this.pointerDown = false;
      if (!this.open) return;
      this.open = false;
      this.view = "root";
      if (this.el) this.el.classList.remove("visible");
      this.callbacks.onMenuStateChanged(false);
      if (notifyHost) {
        this.bridge.post("menu-state", { open: false });
      }
    }

    triggerAction(btn) {
      if (!btn || !this.open) return;
      const now = Date.now();
      if (now - this.lastActAt < 140) return;
      this.lastActAt = now;
      const action = btn.getAttribute("data-action");
      const sid = btn.getAttribute("data-session-id") || "";

      if (action === "open-sessions") {
        this.view = "sessions";
        this.render();
        return;
      }
      if (action === "back-root") {
        this.view = "root";
        this.render();
        return;
      }
      this.close();
      if (action === "follow-workspace") {
        this.bridge.post("select-target", { mode: "workspace", session_id: "" });
      } else if (action === "pin-session" && sid) {
        this.bridge.post("select-target", { mode: "session", session_id: sid });
      } else if (action === "reset-zoom") {
        this.model.zoomPct = 100;
        this.callbacks.onResetZoom();
        this.bridge.post("reset-zoom");
      } else if (action === "quit") {
        this.bridge.post("quit");
      }
    }

    bindDomEvents() {
      document.addEventListener("pointerdown", (e) => {
        if (!this.open) return;
        if (this.el && this.el.contains(e.target)) return;
        this.close();
      });

      window.addEventListener("keydown", (e) => {
        if (e.key === "Escape") this.close();
      });

      if (!this.el) return;
      this.el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      this.el.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        this.pointerDown = true;
      });
      this.el.addEventListener("pointercancel", () => {
        this.pointerDown = false;
      });
      this.el.addEventListener("pointerup", (e) => {
        e.stopPropagation();
        this.pointerDown = false;
        if (e.button !== 0) return;
        const btn = e.target?.closest ? e.target.closest("button[data-action]") : null;
        if (btn) this.triggerAction(btn);
      });
      this.el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (e.detail !== 0) return; // Keyboard activation only; pointer handled on pointerup.
        const btn = e.target?.closest ? e.target.closest("button[data-action]") : null;
        if (btn) this.triggerAction(btn);
      });
    }
  }

  ns.HostBridge = HostBridge;
  ns.BubbleView = BubbleView;
  ns.OverlayHudView = OverlayHudView;
  ns.FallbackCardView = FallbackCardView;
  ns.ContextMenuController = ContextMenuController;
})();
