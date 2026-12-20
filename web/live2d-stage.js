(() => {
  const ns = (window.Live2DPet = window.Live2DPet || {});

  const ALPHA_VISIBLE = 16;
  const HIT_PROBE_RADIUS = 8;
  const SPATIAL_TAP = { headMaxNy: 0.32, legMinNy: 0.82, armMinNy: 0.28 };
  const RECOVERY_STORAGE_KEY = "orca_live2d_webgl_recoveries";
  const RECOVERY_WINDOW_MS = 20000;
  const RECOVERY_MAX_ATTEMPTS = 2;

  /**
   * Self-heals transient WebGL context losses (GPU driver reset / sleep-wake) with a
   * bounded reload budget so permanent GPU failures degrade gracefully instead of looping.
   */
  class WebGLRecoveryGuard {
    constructor(canvas, bridge, onPermanentFailure) {
      this.canvas = canvas;
      this.bridge = bridge;
      this.onPermanentFailure = onPermanentFailure;
      this.recoverTimer = 0;
    }

    readRecentAttempts(now) {
      try {
        const raw = window.sessionStorage.getItem(RECOVERY_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((ts) => typeof ts === "number" && now - ts < RECOVERY_WINDOW_MS);
      } catch {
        return [];
      }
    }

    recordAttempt(attempts) {
      try {
        window.sessionStorage.setItem(RECOVERY_STORAGE_KEY, JSON.stringify(attempts));
      } catch {
        // Ignore private/disabled storage errors.
      }
    }

    install() {
      if (!this.canvas) return;
      this.canvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        const now = Date.now();
        const recent = this.readRecentAttempts(now);
        if (recent.length >= RECOVERY_MAX_ATTEMPTS) {
          this.bridge.log("error", "webglcontextlost exceeded retry budget; showing fallback card");
          this.onPermanentFailure("WebGL 渲染上下文多次丢失，已停止自动重载");
          return;
        }
        recent.push(now);
        this.recordAttempt(recent);
        this.bridge.log(
          "warn",
          `webglcontextlost detected (attempt ${recent.length}/${RECOVERY_MAX_ATTEMPTS}); reloading stage`
        );
        if (!this.recoverTimer) {
          this.recoverTimer = setTimeout(() => {
            window.location.reload();
          }, 800);
        }
      });
    }
  }

  /**
   * Coordinates Live2D motion group resolution, priority interruption, singing clip looping,
   * and CCGUI lyric cue synchronization.
   */
  class MotionDirector {
    constructor(bridge, callbacks) {
      this.bridge = bridge;
      this.callbacks = callbacks;
      this.model = null;
      this.motionDefs = {};
      this.motionSeq = 0;
      this.lastRequest = null;
      this.currentMotion = null;
      this.scriptedMotion = null;
      this.focusSuppressed = false;
    }

    static parseScript(def) {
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

    bindModel(model, motionDefs) {
      this.model = model;
      this.motionDefs = motionDefs || {};
      const mm = model?.internalModel?.motionManager;
      if (mm && typeof mm.on === "function") {
        mm.on("motionStart", (group, index) => this.handleMotionStart(group, index));
        mm.on("motionFinish", () => this.handleMotionFinish());
      }
    }

    resolveMotion(candidates) {
      const defs =
        this.model?.internalModel?.motionManager?.definitions || this.motionDefs || {};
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

    hasMotionGroup(candidates) {
      return Boolean(this.resolveMotion(candidates));
    }

    hasActiveLyrics() {
      return Boolean(this.scriptedMotion?.script?.lyrics);
    }

    isPlayingInteraction() {
      return Boolean(
        this.lastRequest?.kind === "interaction" && this.lastRequest.phase === "playing"
      );
    }

    pauseScript() {
      if (!this.scriptedMotion || this.scriptedMotion.tickAt === null) return;
      this.scriptedMotion.elapsedMs += performance.now() - this.scriptedMotion.tickAt;
      this.scriptedMotion.tickAt = null;
    }

    clearScript() {
      this.scriptedMotion = null;
      this.callbacks.onClearLyricBubble();
    }

    syncLyrics(isActive) {
      const pb = this.scriptedMotion;
      if (!pb) return;
      const playingSame =
        isActive &&
        this.currentMotion &&
        this.currentMotion.phase === "playing" &&
        this.currentMotion.req === this.lastRequest &&
        this.currentMotion.group === pb.group &&
        this.currentMotion.index === pb.index;
      if (!playingSame) {
        this.pauseScript();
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
        this.callbacks.onLyricCue(lyrics.cues[idx].Text);
      }
    }

    async startGroup(
      candidates,
      { index, kind = "state", slot = "", resume = false } = {}
    ) {
      if (!this.model) return false;
      const found = this.resolveMotion(candidates);
      if (!found) return false;
      const pickedIndex =
        typeof index === "number" && index >= 0 && index < found.count
          ? index
          : Math.floor(Math.random() * found.count);
      this.pauseScript();
      if (kind !== "interaction" && !resume) {
        this.clearScript();
      }
      const req = {
        seq: ++this.motionSeq,
        kind,
        slot,
        group: found.group,
        index: pickedIndex,
        resume,
        phase: "pending",
      };
      this.lastRequest = req;
      this.currentMotion = null;
      try {
        const mm = this.model.internalModel?.motionManager;
        if (mm && typeof mm.stopAllMotions === "function") {
          mm.stopAllMotions();
        }
        const isSingingClip = /^working$/i.test(found.group);
        this.focusSuppressed = kind === "interaction" || isSingingClip;
        if (this.focusSuppressed) {
          this.model.internalModel?.focusController?.focus?.(0, 0, true);
        }
        const ok = await this.model.motion(found.group, pickedIndex, 3);
        if (req.seq !== this.motionSeq) return false;
        if (!ok) {
          req.phase = "failed";
          this.focusSuppressed = false;
          if (kind === "interaction" && this.scriptedMotion) {
            void this.startGroup([this.scriptedMotion.group], {
              index: this.scriptedMotion.index,
              kind: "state",
              slot: this.callbacks.getCurrentState() || "",
              resume: true,
            });
          }
        }
        return Boolean(ok);
      } catch (err) {
        if (req.seq === this.motionSeq) {
          req.phase = "failed";
          this.focusSuppressed = false;
        }
        this.bridge.log("warn", `motion play failed (${found.group}[${pickedIndex}]): ${err}`);
        return false;
      }
    }

    handleMotionStart(group, index) {
      const pending = this.lastRequest;
      const matched =
        pending &&
        pending.phase === "pending" &&
        pending.group === group &&
        pending.index === index
          ? pending
          : null;
      if (matched) matched.phase = "playing";
      this.currentMotion = { group, index, phase: "playing", req: matched };
      if (matched && matched.kind === "state") {
        if (!matched.resume) {
          const rawList = this.motionDefs[group] || [];
          const script = MotionDirector.parseScript(rawList[index]);
          this.scriptedMotion = script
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
        if (this.scriptedMotion) {
          this.scriptedMotion.cueIndex = -1;
          this.syncLyrics(this.callbacks.isActive());
        }
      }
    }

    handleMotionFinish() {
      const finished = this.currentMotion;
      if (!finished || finished.phase !== "playing") return;
      this.pauseScript();
      finished.phase = "finished";
      const req = finished.req;
      if (!req || req !== this.lastRequest || req.phase !== "playing") return;
      req.phase = "finished";
      // Defer past pixi-live2d-display's synchronous post-finish auto-Idle reservation.
      queueMicrotask(() => {
        if (!this.model || req.seq !== this.motionSeq || req !== this.lastRequest) return;
        this.focusSuppressed = false;
        this.callbacks.onMotionFinished(req);
      });
    }
  }

  /**
   * Encapsulates the PixiJS WebGL2 renderer, Live2D model framing, ticker throttling,
   * alpha-channel hit probing, and spatial tap classification.
   */
  class Live2DStage {
    constructor(canvas, bridge) {
      this.canvas = canvas;
      this.bridge = bridge;
      this.app = null;
      this.model = null;
      this.motionDefs = {};
      this.artBoundsLocal = null;
      this.gazeAnchorNdc = { x: 0.5, y: 0.48 };
      this.gazeParameterIds = null;
      this.resizeTimer = 0;
    }

    get isReady() {
      return Boolean(this.app && this.model && this.canvas);
    }

    static checkRuntimeCapabilities() {
      const checks = {
        hasPIXI: typeof window.PIXI === "object",
        hasLive2DModel: Boolean(window.PIXI?.live2d?.Live2DModel),
        hasCubismCore: typeof window.Live2DCubismCore === "object",
        hasLive2D2: typeof window.Live2D === "function",
        hasWebGL2: false,
      };
      try {
        const probeCanvas = document.createElement("canvas");
        const gl = probeCanvas.getContext("webgl2");
        checks.hasWebGL2 = Boolean(gl);
      } catch {
        checks.hasWebGL2 = false;
      }
      return checks;
    }

    initPixi(onFrameTick) {
      if (window.PIXI.settings && window.PIXI.ENV?.WEBGL2 !== undefined) {
        window.PIXI.settings.PREFER_ENV = window.PIXI.ENV.WEBGL2;
      }
      this.app = new window.PIXI.Application({
        view: this.canvas,
        width: this.canvas.width,
        height: this.canvas.height,
        backgroundAlpha: 0,
        antialias: false,
        powerPreference: "low-power",
        preserveDrawingBuffer: true,
      });
      this.app.ticker.maxFPS = 30;
      this.app.ticker.add(onFrameTick);

      window.addEventListener("resize", () => {
        if (this.resizeTimer) clearTimeout(this.resizeTimer);
        this.resizeTimer = setTimeout(() => this.resizeToViewport(), 24);
      });
    }

    async loadModel(modelUrl, director) {
      const resp = await fetch(modelUrl);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} loading ${modelUrl}`);
      }
      const json = await resp.json();
      this.motionDefs = (json.FileReferences && json.FileReferences.Motions) || {};
      const Live2DModel = window.PIXI.live2d.Live2DModel;
      const loaded = await new Promise((resolve, reject) => {
        const pending = Live2DModel.fromSync(modelUrl, {
          autoInteract: false,
          autoUpdate: true,
          onLoad: () => resolve(pending),
          onError: (err) => reject(err),
        });
      });
      if (this.model) {
        try {
          this.app.stage.removeChild(this.model);
          this.model.destroy();
        } catch {}
        this.model = null;
      }
      this.artBoundsLocal = null;
      this.model = loaded;
      this.app.stage.addChild(loaded);

      const vw = Math.max(120, Math.round(window.innerWidth));
      const vh = Math.max(140, Math.round(window.innerHeight));
      this.canvas.width = vw;
      this.canvas.height = vh;
      try {
        this.app.renderer.resize(vw, vh);
      } catch {}
      this.fitModelToCanvas();
      setTimeout(() => this.measureAndRefitVisibleArt(), 250);

      director.bindModel(loaded, this.motionDefs);
      this.installModelGazeBridge(loaded);
      this.computeGazeAnchorFromModel(loaded);
      return this.motionDefs;
    }

    /**
     * Locates the true screen-space normalized anchor `(nx, ny)` in `[0..1]` of the character's
     * irises/face so left/right/up/down cursor tracking is centered on the eyes rather than
     * the outer window border (eliminating left/right asymmetry when docked at corners).
     */
    computeGazeAnchorFromModel(model) {
      try {
        const internal = model?.internalModel;
        const core = internal?.coreModel;
        const raw = core?.getModel?.();
        const d = raw?.drawables;
        const ppu = Number(internal?.pixelsPerUnit) || 0;
        const origW = Number(internal?.originalWidth) || 0;
        const origH = Number(internal?.originalHeight) || 0;
        if (!d || !(ppu > 0) || !(origW > 0) || !(origH > 0)) return;

        let sx = 0;
        let sy = 0;
        let count = 0;
        const matchOrder = [
          /eye.*iris|pupil|eyeball/i,
          /head_face|face/i,
        ];
        for (const re of matchOrder) {
          for (let i = 0; i < d.count; i++) {
            if (d.opacities[i] <= 0.01 || !re.test(d.ids[i])) continue;
            const vp = d.vertexPositions[i];
            for (let j = 0; j < vp.length; j += 2) {
              sx += vp[j] * ppu + origW * 0.5;
              sy += -vp[j + 1] * ppu + origH * 0.5;
              count += 1;
            }
          }
          if (count > 0) break;
        }
        if (count === 0) return;

        this.eyeLocalPos = { x: sx / count, y: sy / count };
        this.refreshGazeAnchorNdc();
      } catch {}
    }

    refreshGazeAnchorNdc() {
      if (!this.model || !this.canvas || !this.eyeLocalPos) return;
      const w = this.canvas.width || 1;
      const h = this.canvas.height || 1;
      const scale = this.model.scale?.x || 1;
      const ex = (this.model.x + this.eyeLocalPos.x * scale) / w;
      const ey = (this.model.y + this.eyeLocalPos.y * scale) / h;
      if (Number.isFinite(ex) && Number.isFinite(ey)) {
        this.gazeAnchorNdc = {
          x: Math.max(0.15, Math.min(0.85, ex)),
          y: Math.max(0.15, Math.min(0.85, ey)),
        };
      }
    }

    /**
     * Converts window-relative cursor coordinates `(lx, ly)` into proximity-gated, gentle
     * `[-1..1]` gaze inputs centered on the character's eyes.
     *
     * When the cursor moves outside the near-field halo around the pet (`distNorm >= 1`),
     * `atten` smoothly decays to `0` so the pet returns to facing straight ahead instead
     * of staring sideways while you work elsewhere on screen.
     */
    computeSymmetricGaze(fallbackGx, fallbackGy, lx, ly) {
      if (
        typeof lx !== "number" ||
        typeof ly !== "number" ||
        !Number.isFinite(lx) ||
        !Number.isFinite(ly)
      ) {
        return { x: fallbackGx, y: fallbackGy };
      }
      const ax = this.gazeAnchorNdc?.x ?? 0.5;
      const ay = this.gazeAnchorNdc?.y ?? 0.48;
      const dx = lx - ax;
      const dy = ay - ly;

      // Outer proximity halo (~1.35x window width, ~1.25x window height from eyes):
      // beyond this ellipse the pet ignores the cursor and faces forward (0, 0).
      const outerRx = 1.35;
      const outerRy = 1.25;
      const distNorm = Math.hypot(dx / outerRx, dy / outerRy);
      if (distNorm >= 1.0) {
        return { x: 0, y: 0 };
      }

      // Inner full-attention zone (`distNorm <= 0.48`), then smoothstep fade-out to `0` at `1.0`.
      let atten = 1.0;
      if (distNorm > 0.48) {
        const t = (distNorm - 0.48) / (1.0 - 0.48);
        atten = 1.0 - t * t * (3.0 - 2.0 * t);
      }

      const rawX = Math.max(-1, Math.min(1, dx / 0.72));
      const rawY = Math.max(-1, Math.min(1, dy / 0.68));
      return { x: rawX * atten, y: rawY * atten };
    }

    /**
     * Bridges models that omit standard `ParamAngleX`/`ParamAngleY` (such as `ds-h-v3`,
     * which rigs `ParamAngleZ`, `ParamBodyAngleZ`, `ParamV3HeadTilt`, `ParamV3BodyTilt`)
     * so `focusController` produces visible head, body, hair-physics, and eye tracking.
     */
    installModelGazeBridge(model) {
      const internal = model?.internalModel;
      const core = internal?.coreModel;
      const rawParams = core?.getModel?.()?.parameters;
      if (!internal || !core || !rawParams || typeof internal.updateFocus !== "function") {
        this.bridge.log("warn", "gaze bridge skipped: internalModel/coreModel missing");
        return;
      }
      const existingIds = new Set(Array.isArray(rawParams.ids) ? rawParams.ids : []);
      const hasStandardXY =
        existingIds.has("ParamAngleX") && existingIds.has("ParamAngleY");
      if (hasStandardXY) {
        const origUpdateFocus = internal.updateFocus.bind(internal);
        internal.updateFocus = () => {
          const fc = internal.focusController;
          if (!fc) return;
          const savedX = fc.x;
          const savedY = fc.y;
          // Tone down default +/-30 deg swing to a gentler +/-13.5 deg.
          fc.x = savedX * 0.45;
          fc.y = savedY * 0.45;
          try {
            origUpdateFocus();
          } finally {
            fc.x = savedX;
            fc.y = savedY;
          }
        };
        this.bridge.log("info", "gaze bridge: damped standard ParamAngleX/Y");
        return;
      }

      // Note: `core.getParameterIndex()` expects a `CubismId` handle (same object returned by
      // `core.getParameterId(i)`), NOT a plain JS string! Look up index from `rawParams.ids` first.
      const resolveId = (name) => {
        if (!Array.isArray(rawParams.ids)) return null;
        const idx = rawParams.ids.indexOf(name);
        if (idx < 0 || idx >= rawParams.count) return null;
        return typeof core.getParameterId === "function" ? core.getParameterId(idx) : null;
      };

      const idEyeX = resolveId("ParamEyeBallX");
      const idEyeY = resolveId("ParamEyeBallY");
      const idAngleX = resolveId("ParamAngleX");
      const idAngleY = resolveId("ParamAngleY");
      const idAngleZ = resolveId("ParamAngleZ");
      const idBodyX = resolveId("ParamBodyAngleX");
      const idBodyZ = resolveId("ParamBodyAngleZ");
      const idV3HeadTilt = resolveId("ParamV3HeadTilt");
      const idV3BodyTilt = resolveId("ParamV3BodyTilt");
      const idV3Wait = resolveId("ParamV3Wait");
      const idV3ThinkB = resolveId("ParamV3ThinkB");
      const hasV3Rig = Boolean(idV3HeadTilt || idV3BodyTilt);

      // Vertex deformation ground truth measured from `ds-h-v3.moc3`:
      //   +ParamEyeBallX  -> iris moves RIGHT (+dx)
      //   +ParamAngleZ    -> head tilts RIGHT (+dx)
      //   +ParamBodyAngleZ-> upper body leans RIGHT (+dx)
      //   +ParamV3HeadTilt-> head moves LEFT (-dx = -0.112) & DOWN (-dy)! (inverted sign!)
      //   +ParamV3BodyTilt-> body leans LEFT (-dx = -0.062)! (inverted sign!)
      //   Waiting motion sets ParamV3HeadTilt = +17.3 (tilts head LEFT); dampen gaze tilt when active.
      this.bridge.log(
        "info",
        `gaze bridge bound: eyeX=${Boolean(idEyeX)} eyeY=${Boolean(idEyeY)} angleZ=${Boolean(idAngleZ)} headTilt=${Boolean(idV3HeadTilt)} bodyZ=${Boolean(idBodyZ)}`
      );

      internal.updateFocus = () => {
        const fc = internal.focusController;
        if (!fc) return;
        const fx = Number(fc.x) || 0;
        const fy = Number(fc.y) || 0;
        if (Math.abs(fx) < 0.001 && Math.abs(fy) < 0.001) return;

        const waitWeight = idV3Wait ? Number(core.getParameterValueById?.(idV3Wait)) || 0 : 0;
        const thinkWeight = idV3ThinkB ? Number(core.getParameterValueById?.(idV3ThinkB)) || 0 : 0;
        const poseDamp = waitWeight > 0.2 ? 0.35 : thinkWeight > 0.2 ? 0.65 : 1.0;

        if (idEyeX) core.addParameterValueById(idEyeX, fx * 0.72);
        if (idEyeY) core.addParameterValueById(idEyeY, fy * 0.72);

        if (idAngleX) {
          core.addParameterValueById(idAngleX, fx * 12);
        } else if (idAngleZ) {
          core.addParameterValueById(idAngleZ, fx * 5.5 * poseDamp);
        }

        if (idAngleY) {
          core.addParameterValueById(idAngleY, fy * 10);
        } else if (idV3HeadTilt) {
          // Gentle head turn/nod (`ParamV3HeadTilt` has large mesh displacement per unit).
          core.addParameterValueById(idV3HeadTilt, (-fx * 3.0 - fy * 1.8) * poseDamp);
        }

        if (idBodyX) {
          core.addParameterValueById(idBodyX, fx * 4);
        } else if (idBodyZ) {
          core.addParameterValueById(idBodyZ, fx * 1.8 * poseDamp);
        }

        if (hasV3Rig && idV3BodyTilt && !idBodyX) {
          core.addParameterValueById(idV3BodyTilt, -fx * 0.8 * poseDamp);
        }
      };
    }

    syncTickers(isActive, maxFps) {
      const fps = maxFps === 60 ? 60 : 30;
      const shared = window.PIXI?.Ticker?.shared;
      if (this.app?.ticker) {
        try {
          this.app.ticker.maxFPS = fps;
        } catch {}
      }
      if (shared) {
        try {
          shared.maxFPS = fps;
        } catch {}
      }
      if (this.model && this.model.autoUpdate !== isActive) {
        this.model.autoUpdate = isActive;
      }
      if (this.app?.ticker) {
        try {
          if (isActive) this.app.ticker.start();
          else this.app.ticker.stop();
        } catch {}
      }
      if (shared) {
        try {
          if (isActive) shared.start();
          else shared.stop();
        } catch {}
      }
    }

    resizeToViewport() {
      if (!this.isReady) return;
      const w = Math.max(120, Math.round(window.innerWidth));
      const h = Math.max(140, Math.round(window.innerHeight));
      if (this.canvas.width === w && this.canvas.height === h) return;
      this.canvas.width = w;
      this.canvas.height = h;
      try {
        this.app.renderer.resize(w, h);
      } catch {}
      this.fitModelToCanvas();
    }

    fitModelToCanvas() {
      if (!this.isReady) return;
      if (this.artBoundsLocal) {
        const w = this.canvas.width;
        const h = this.canvas.height;
        const newScale = Math.min(
          (w * 0.86) / this.artBoundsLocal.w,
          (h * 0.82) / this.artBoundsLocal.h
        );
        this.model.scale.set(newScale);
        this.model.x = w * 0.5 - this.artBoundsLocal.centerX * newScale;
        this.model.y = h - 8 - this.artBoundsLocal.bottomY * newScale;
        this.refreshGazeAnchorNdc();
        this.app.render();
        return;
      }
      const w = this.model.width || 1;
      const h = this.model.height || 1;
      const rawScaleX = this.model.scale?.x || 1;
      const rawW = w / rawScaleX;
      const rawH = h / rawScaleX;
      const targetScale = Math.min(
        (this.canvas.width * 0.9) / rawW,
        (this.canvas.height * 0.86) / rawH
      );
      this.model.scale.set(targetScale);
      this.model.x = (this.canvas.width - rawW * targetScale) / 2;
      this.model.y = this.canvas.height - rawH * targetScale;
      this.refreshGazeAnchorNdc();
      this.app.render();
    }

    measureAndRefitVisibleArt() {
      if (!this.isReady) return;
      const gl = this.app.renderer?.gl;
      if (!gl || typeof gl.readPixels !== "function") return;
      try {
        const w = this.canvas.width;
        const h = this.canvas.height;
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let minX = w,
          minY = h,
          maxX = -1,
          maxY = -1;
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
        const zoom = Math.min((w * 0.86) / artW, (h * 0.82) / artH);
        if (zoom > 1.08 && zoom < 3.0) {
          const curScale = this.model.scale.x || 1;
          this.artBoundsLocal = {
            w: artW / curScale,
            h: artH / curScale,
            centerX: ((minX + maxX) * 0.5 - this.model.x) / curScale,
            bottomY: (maxY - this.model.y) / curScale,
          };
          this.fitModelToCanvas();
        }
      } catch (err) {
        this.bridge.log("warn", `refit failed: ${err}`);
      }
    }

    applyGaze(nx, ny) {
      if (!this.model) return;
      try {
        const fc = this.model.internalModel?.focusController;
        if (fc && typeof fc.focus === "function") {
          fc.focus(nx, ny, false);
        }
      } catch {}
    }

    probeAlphaAt(vx, vy) {
      if (!this.isReady) return false;
      const gl = this.app.renderer?.gl;
      if (!gl || typeof gl.readPixels !== "function") return false;
      const rect = this.canvas.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return false;
      const cx = ((vx - rect.left) / rect.width) * this.canvas.width;
      const cy = ((vy - rect.top) / rect.height) * this.canvas.height;
      if (cx < 0 || cy < 0 || cx >= this.canvas.width || cy >= this.canvas.height) {
        return false;
      }
      const py = this.canvas.height - 1 - cy;
      const x0 = Math.max(0, Math.min(this.canvas.width - 1, Math.floor(cx) - HIT_PROBE_RADIUS));
      const y0 = Math.max(0, Math.min(this.canvas.height - 1, Math.floor(py) - HIT_PROBE_RADIUS));
      const w = Math.min(HIT_PROBE_RADIUS * 2 + 1, this.canvas.width - x0);
      const h = Math.min(HIT_PROBE_RADIUS * 2 + 1, this.canvas.height - y0);
      if (!(w > 0 && h > 0)) return false;
      try {
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        for (let i = 3; i < px.length; i += 4) {
          if (px[i] > ALPHA_VISIBLE) return true;
        }
      } catch {}
      return false;
    }

    classifyTap(localX, localY) {
      if (!this.model) return "body";
      try {
        const internal = this.model.internalModel;
        const core = internal?.coreModel;
        const getOpacity = core?.getDrawableOpacity || core?.getDrawOpacity;
        const hits = (this.model.hitTest ? this.model.hitTest(localX, localY) : []).filter(
          (name) => {
            const idx = internal?.hitAreas?.[name]?.index;
            return !getOpacity || idx === undefined || getOpacity.call(core, idx) > 0;
          }
        );
        for (const name of hits) {
          if (/head/i.test(name)) return "head";
          if (/leg/i.test(name)) return "leg";
          if (/arm|hand/i.test(name)) return "arm";
          if (/body/i.test(name)) return "body";
        }
        const b = this.model.getBounds && this.model.getBounds();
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

    measureAlphaDiagnostics() {
      let alphaReadbackOk = false;
      let transparentRatio = -1;
      try {
        const gl = this.app?.renderer?.gl;
        if (gl && typeof gl.readPixels === "function") {
          const px = new Uint8Array(this.canvas.width * this.canvas.height * 4);
          gl.readPixels(0, 0, this.canvas.width, this.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
          let transparent = 0;
          for (let i = 3; i < px.length; i += 4) {
            if (px[i] <= ALPHA_VISIBLE) transparent++;
          }
          transparentRatio = +(
            transparent /
            (this.canvas.width * this.canvas.height)
          ).toFixed(3);
          alphaReadbackOk = true;
        }
      } catch (err) {
        this.bridge.log("warn", `readPixels failed: ${err}`);
      }
      return {
        alphaReadbackOk,
        transparentRatio,
        renderer: this.app?.renderer?.type ?? 0,
        webglVersion: this.app?.renderer?.gl?.getParameter?.(this.app.renderer.gl.VERSION) ?? null,
      };
    }
  }

  ns.WebGLRecoveryGuard = WebGLRecoveryGuard;
  ns.MotionDirector = MotionDirector;
  ns.Live2DStage = Live2DStage;
})();
