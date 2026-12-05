import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { installDirectoryPickerBridge } from "./directoryPickerBridge";
import appIcon from "./assets/app-icon.png";
import EnvPanel, { type EnvInfo } from "./EnvPanel";
import {
  LocaleContext,
  loadLocaleSettings,
  applyHtmlLang,
  guessFromNavigator,
  isLocale,
  makeT,
  useI18n,
  type I18n,
  type Locale,
  type LocalePref,
} from "./i18n";
import { watchSystemSkin } from "./theme";
import "./App.css";
import "./Settings.css";
import "./Appearance.css";

/** Rust→frontend lifecycle payloads emitted on the `dsh-status` channel. */
type DshStatus =
  | { status: "starting"; method?: string; phase?: string; elapsed?: number; budget?: number }
  | { status: "ready"; attached: boolean; method?: string }
  | { status: "notfound" }
  | { status: "error"; message: string };

/** Rust→frontend payloads emitted on the `app-update` channel by update.rs.
 *  `pending` is the frontend-only state before the first event arrives. */
type AppUpdate =
  | { state: "pending" }
  | { state: "checking" }
  | { state: "downloading"; from?: string; to?: string }
  | { state: "done"; from?: string; to?: string }
  | { state: "none" }
  | { state: "failed"; message?: string };

const WEBCHAT_URL = "http://127.0.0.1:3080/";
const REGISTRY_OFFICIAL = "https://registry.npmjs.org";
const REGISTRY_MIRROR = "https://registry.npmmirror.com";

/** Rust-side parallel speed probe of the two npm registries (ms, null=unreachable). */
type NpmProbe = { npmjsMs: number | null; npmmirrorMs: number | null; fastest: string | null };

/** Which tab of the environment-manager panel is open; null = closed. */
type Overlay = null | "env" | "log" | "settings";

/** The persistent shell. The window is undecorated; the app's own title bar
 *  rides on top for the whole session. The webchat loads in a same-site
 *  iframe — the shell never navigates away, so the name button and the
 *  blurred environment-manager panel are always one click away without
 *  losing chat state. Env facts are prefetched at startup so the panel opens
 *  instantly. */
function App() {
  const nativeWebchat = Boolean(window.__DSH_NATIVE_WEBCHAT__);
  const webchatRef = useRef<HTMLIFrameElement>(null);
  const webchatSlotRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (nativeWebchat) return;
    return installDirectoryPickerBridge(() => webchatRef.current);
  }, [nativeWebchat]);
  const [status, setStatus] = useState<DshStatus>({ status: "starting" });
  // Locale: paint an instant navigator-based guess, then override with the
  // Rust-resolved locale ("system" = Windows UI language, single source of
  // truth). setLocale persists via app_set_ui_locale (which also rebuilds
  // the tray menu and returns the resolved locale).
  const [locale, setLocaleState] = useState<Locale>(guessFromNavigator());
  const [localePref, setLocalePrefState] = useState<LocalePref>("system");
  const [customPath, setCustomPath] = useState("");
  const [pathError, setPathError] = useState("");
  const [update, setUpdate] = useState<AppUpdate>({ state: "pending" });
  const [checkVisible, setCheckVisible] = useState(false);
  const [npmProbe, setNpmProbe] = useState<NpmProbe | null>(null);
  /** The iframe mounts on the first `ready` and stays mounted for the rest of
   *  the session; boot regressions (restart / crash heal) only hide it. */
  const [webchatMounted, setWebchatMounted] = useState(false);
  /** iframe URL: plain 3080 for legacy dsh; `?token=` appended when the
   *  backend enforces BrowserAuth (issue #10) — refreshed on every ready. */
  const [webchatSrc, setWebchatSrc] = useState(WEBCHAT_URL);
  /** Whether the webchat is on screen (boot/error/update-wait views cover it). */
  const chatVisible = status.status === "ready" && webchatMounted;
  /** Bumped on every ready *transition* after the first mount — remounts the
   *  iframe so a restarted backend gets a fresh webchat instead of a dead page. */
  const [reloadKey, setReloadKey] = useState(0);
  /** The backend could not be authenticated (attached new-dsh instance with
   *  no usable cookie) — a thin explainer bar rides above the iframe. */
  const [authHint, setAuthHint] = useState(false);
  const [webOpenStatus, setWebOpenStatus] = useState("idle");
  const [overlay, setOverlay] = useState<Overlay>(null);
  const nativeWebchatVisible = chatVisible && overlay === null;
  /** Env facts, prefetched at startup (and re-fetched on ready transitions) so
   *  the panel opens with data already in hand — no per-open loading spin. */
  const [envInfo, setEnvInfo] = useState<EnvInfo | null>(null);
  const [envError, setEnvError] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  // Collapse emit_ready's 10× re-emit into transitions: only a fresh
  // starting→ready edge (re)mounts or reloads the webchat iframe.
  const wasReady = useRef(false);
  const mountedRef = useRef(false);
  /** A real `dsh-status` event has been applied since mount. The mount-time
   *  pull is a point-in-time snapshot, so once an event has landed that pull
   *  is stale by definition and must not be applied. */
  const sawStatusEvent = useRef(false);
  // Focus returns here when the panel closes (spec: keyboard flow).
  const nameBtnRef = useRef<HTMLButtonElement>(null);

  const refreshEnv = useCallback(() => {
    setRefreshing(true);
    setEnvError("");
    invoke<EnvInfo>("env_info")
      .then(setEnvInfo)
      .catch((e: string) => setEnvError(String(e)))
      .finally(() => setRefreshing(false));
  }, []);

  /// Final webchat URL for the freshly-ready backend (v1.6.49): the Rust side
  /// adapts to the dsh version's auth model — plain URL (pre-0.1.2), token
  /// exchange + WebView2 cookie plant (0.1.2+ BrowserAuth), or `?token=` URL
  /// (interim builds). The 12s race cap means a wedged resolver degrades to
  /// the plain URL instead of holding the iframe hostage.
  const resolveWebchatUrl = useCallback(async (): Promise<string> => {
    try {
      return await Promise.race([
        invoke<string>("dsh_webchat_url"),
        new Promise<string>((resolve) => setTimeout(() => resolve(WEBCHAT_URL), 12_000)),
      ]);
    } catch {
      return WEBCHAT_URL;
    }
  }, []);

  /** The single owner of the `dsh-status` transition. Both the event listener
   *  and the mount-time `dsh_current_status` pull land here, so a reloaded
   *  page reconciles against the shell's last known status instead of
   *  depending on one more push. `fromEvent` marks a push as applied, which
   *  is what makes a later pull stale. */
  const applyStatus = useCallback(
    async (next: DshStatus, fromEvent: boolean) => {
      if (fromEvent) sawStatusEvent.current = true;
      setStatus(next);
      if (next.status === "ready") {
        if (!wasReady.current) {
          wasReady.current = true;
          setAuthHint(false);
          // Adapt to the backend's auth model BEFORE the iframe loads
          // (v1.6.49): pre-0.1.2 dsh serves the plain URL, BrowserAuth
          // builds (0.1.2+) need the Rust-side token exchange + WebView2
          // cookie plant first — mounting early would land on their 401
          // page. Resolved per ready edge so a restarted backend's fresh
          // token is picked up; the race cap keeps a wedged resolver from
          // ever holding the handoff.
          const url = await resolveWebchatUrl();
          setWebchatSrc(url);
          if (mountedRef.current) {
            setReloadKey((key) => key + 1);
          } else {
            mountedRef.current = true;
            setWebchatMounted(true);
          }
          // The port owner / pid facts only mean something once DSH is up.
          refreshEnv();
        }
      } else {
        wasReady.current = false;
      }
    },
    [refreshEnv, resolveWebchatUrl],
  );

  // Prefetch once on mount.
  useEffect(() => {
    refreshEnv();
  }, [refreshEnv]);

  // The initial theme is applied before React renders. Reveal only once the
  // shell DOM has committed; native code ignores repeats and page reloads.
  useEffect(() => {
    void invoke("window_shell_ready").catch(() => {});
    return watchSystemSkin();
  }, []);

  // Locale: load persisted preference, then wrap everything in LocaleContext.
  // setLocale persists via app_set_ui_locale (which also rebuilds the tray
  // menu Rust-side and returns the resolved locale); local state flips only
  // after that succeeds.
  useEffect(() => {
    loadLocaleSettings().then(({ pref, resolved }) => {
      setLocalePrefState(pref);
      setLocaleState(resolved);
      applyHtmlLang(resolved);
    });
  }, []);
  const i18n: I18n = useMemo(() => {
    const setLocale = (pref: LocalePref) => {
      invoke<string>("app_set_ui_locale", { locale: pref })
        .then((resolved) => {
          const r = isLocale(resolved) ? resolved : guessFromNavigator();
          setLocalePrefState(pref);
          setLocaleState(r);
          applyHtmlLang(r);
        })
        .catch(() => {});
    };
    return { t: makeT(locale), locale, localePref, setLocale };
  }, [locale, localePref]);
  const { t } = i18n;


  // Registry speed probe runs once when the notfound chooser appears; the
  // faster source becomes the primary install button, the other stays as an
  // explicit alternative. A failed probe leaves the plain default button.
  useEffect(() => {
    if (status.status !== "notfound" || npmProbe !== null) return;
    invoke<NpmProbe>("dsh_npm_probe")
      .then(setNpmProbe)
      .catch(() => {});
  }, [status.status, npmProbe]);

  useEffect(() => {
    let unlistenStatus: UnlistenFn | undefined;
    let unlistenUpdate: UnlistenFn | undefined;
    let unlistenShowEnv: UnlistenFn | undefined;
    let unlistenAuthHint: UnlistenFn | undefined;
    let unlistenWebOpen: UnlistenFn | undefined;
    let cancelled = false;

    (async () => {
      unlistenStatus = await listen<DshStatus>("dsh-status", (event) => {
        void applyStatus(event.payload, true);
      });
      unlistenUpdate = await listen<AppUpdate>("app-update", (event) => {
        setUpdate(event.payload);
      });
      unlistenShowEnv = await listen("show-env", () => {
        setOverlay("env");
      });
      // Rust could not authenticate the attached backend (no launch token,
      // no valid planted cookie) — explain the dead iframe instead of
      // leaving a bare 401 page. Cleared on the next ready edge.
      unlistenAuthHint = await listen("webchat-auth-hint", () => {
        setAuthHint(true);
      });
      unlistenWebOpen = await listen<string>("web-open-status", event => setWebOpenStatus(event.payload));
      // Reload reconciliation: the shell re-pushes the status once per page
      // load, fire-and-forget with no ack. When that one push is lost, a
      // reloaded page sits on 「正在启动 DSH…」 forever while a healthy
      // backend sits behind it. Pull the last status instead of betting on
      // the push — but only while no event has landed, so a slow answer can
      // never clobber a newer one. Registered-after-listen is what makes the
      // pull safe; a null/rejected answer simply keeps the current state.
      const pulled = await invoke<DshStatus | null>("dsh_current_status").catch(() => null);
      if (!cancelled && pulled && !sawStatusEvent.current) {
        await applyStatus(pulled, false);
      }
      const webStatus = await invoke<string>("app_web_open_status").catch(() => "idle");
      if (!cancelled) setWebOpenStatus(webStatus || "idle");
      if (cancelled) {
        unlistenWebOpen();
        unlistenStatus();
        unlistenUpdate();
        unlistenShowEnv();
        unlistenAuthHint();
      }
    })();

    return () => {
      cancelled = true;
      unlistenStatus?.();
      unlistenUpdate?.();
      unlistenShowEnv?.();
      unlistenAuthHint?.();
      unlistenWebOpen?.();
    };
  }, [applyStatus, refreshEnv, resolveWebchatUrl]);

  // Fuse: if the update events never arrive (very old build, IPC hiccup),
  // stop holding the handoff on `pending` — startup must never hang.
  useEffect(() => {
    if (update.state !== "pending") return;
    const timer = setTimeout(() => setUpdate({ state: "none" }), 10_000);
    return () => clearTimeout(timer);
  }, [update.state]);

  // The green check appears when the update lands and fades out by itself.
  useEffect(() => {
    if (update.state === "done") {
      setCheckVisible(true);
      const timer = setTimeout(() => setCheckVisible(false), 1_800);
      return () => clearTimeout(timer);
    }
    setCheckVisible(false);
  }, [update]);

  // Desktop update checks run independently. A ready, authenticated chat
  // must never wait for GitHub or an update event that may have been missed.

  // Native child-webview mode: load/reload http://127.0.0.1:3080/ directly in
  // the top-level `webchat` child webview so DSH's Sec-Fetch-Site fence never
  // sees a cross-site iframe.
  useEffect(() => {
    if (!nativeWebchat || !webchatMounted) return;
    void invoke("webchat_load", { url: webchatSrc, reload: reloadKey > 0 }).catch(() => {});
  }, [nativeWebchat, webchatMounted, webchatSrc, reloadKey]);

  // Synchronize the native child webview's visibility and top Y inset with
  // the top chrome height (TitleBar + any visible hint bar) so the sibling
  // child webviews stay non-overlapping and overlays expand `main` full-size.
  useEffect(() => {
    if (!nativeWebchat) return;
    const sync = () => {
      const titlebar = document.querySelector<HTMLElement>(".titlebar");
      const hint = document.querySelector<HTMLElement>(".auth-hint-bar");
      const measured =
        (titlebar ? titlebar.getBoundingClientRect().height : 41) +
        (hint ? hint.getBoundingClientRect().height : 0);
      const top = Number.isFinite(measured) && measured > 0 ? Math.ceil(measured) : 41;
      void invoke("webchat_layout", { visible: nativeWebchatVisible, top }).catch(() => {});
    };
    sync();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    if (ro) {
      const titlebar = document.querySelector(".titlebar");
      const hint = document.querySelector(".auth-hint-bar");
      if (titlebar) ro.observe(titlebar);
      if (hint) ro.observe(hint);
    }
    window.addEventListener("resize", sync);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [nativeWebchat, nativeWebchatVisible, webchatMounted, webOpenStatus, authHint]);

  const closePanel = useCallback(() => {
    setOverlay(null);
    nameBtnRef.current?.focus();
  }, []);

  const updateBusy =
    update.state === "pending" ||
    update.state === "checking" ||
    update.state === "downloading";

  return (
    <LocaleContext.Provider value={i18n}>
      <main className="shell">
      <TitleBar
        updateState={update.state}
        checkVisible={checkVisible}
        updateBusy={updateBusy}
        panelOpen={overlay !== null}
        onTogglePanel={() => setOverlay((o) => (o === null ? "settings" : null))}
        nameBtnRef={nameBtnRef}
      />

      <div className="content">
        {webOpenStatus !== "idle" && (
          <div className="auth-hint-bar" role="status">
            {t(webOpenStatus === "waiting" ? "web.waiting" : webOpenStatus === "auth" ? "web.auth" : webOpenStatus === "timeout" ? "web.timeout" : "web.failed")}
            <button type="button" className="web-hint-dismiss" aria-label={t("web.dismiss")} onClick={() => setWebOpenStatus("idle")}>×</button>
          </div>
        )}
        {authHint && webOpenStatus === "idle" && (
          <div className="auth-hint-bar" role="status">{t("auth.hint")}</div>
        )}
        {webchatMounted &&
          (nativeWebchat ? (
            <div
              ref={webchatSlotRef}
              className="webchat"
              aria-label="DSH webchat"
              style={{ display: chatVisible || overlay !== null ? "block" : "none" }}
            />
          ) : (
            <iframe
              ref={webchatRef}
              key={reloadKey}
              src={webchatSrc}
              className="webchat"
              title="DSH webchat"
              tabIndex={overlay === null ? 0 : -1}
              aria-hidden={overlay !== null}
              allow="clipboard-read; clipboard-write; fullscreen"
              style={{ display: chatVisible || overlay !== null ? "block" : "none" }}
            />
          ))}

        {!chatVisible && (
          <div className="boot-wrap">
            {status.status === "starting" && (
              <div className="state">
                <div className="spinner" aria-hidden="true" />
                <div className="text">
                  {t("boot.starting")}
                  {status.method ? `(${status.method})` : ""}
                </div>
                {status.elapsed !== undefined && status.budget !== undefined && (
                  <div className="detail" role="status">{t("boot.startupProgress", { elapsed: status.elapsed, budget: status.budget })}</div>
                )}
                {status.method?.includes("npx") && (
                  <div className="detail">{t("boot.npxFirstRun")}</div>
                )}
                {update.state === "downloading" && (
                  <div className="detail">
                    {t("boot.updateDownloading", { version: update.to ?? "" })}
                  </div>
                )}
                {update.state === "done" && (
                  <div className="detail">{t("boot.updateDoneRestarting", { version: update.to ?? "" })}</div>
                )}
                {update.state === "failed" && (
                  <div className="detail">{t("boot.updateFailedSkipped")}</div>
                )}
                <button
                  type="button"
                  className="boot-log-link"
                  onClick={() => setOverlay("log")}
                >
                  {t("boot.viewLog")}
                </button>
              </div>
            )}

            {status.status === "ready" && (
              <div className="state">
                <div className="spinner" aria-hidden="true" />
                <div className="text">
                  {update.state === "downloading"
                    ? t("boot.waitingUpdate")
                    : update.state === "done"
                      ? t("boot.newReadyRestarting")
                      : t("boot.opening")}
                </div>
                {update.state === "downloading" && (
                  <div className="detail">{t("boot.updateDownloading", { version: update.to ?? "" })}</div>
                )}
                {update.state === "done" && (
                  <div className="detail">{t("boot.newVersionReady", { version: update.to ?? "" })}</div>
                )}
                {update.state === "failed" && update.message !== undefined && (
                  <div className="detail">{t("boot.updateFailedSkipped")}</div>
                )}
                <button
                  type="button"
                  className="boot-log-link"
                  onClick={() => setOverlay("log")}
                >
                  {t("boot.viewLog")}
                </button>
              </div>
            )}

            {status.status === "notfound" && (
              <div className="state">
                <div className="text error">{t("nf.title")}</div>
                <div className="detail">{t("nf.detail")}</div>
                {(() => {
                  const mirrorFastest = npmProbe?.fastest === "npmmirror";
                  const ms = (v: number | null) =>
                    v === null ? t("nf.msUnreachable") : `${v}ms`;
                  const primaryRegistry: string | null = mirrorFastest
                    ? REGISTRY_MIRROR
                    : npmProbe?.fastest === "npmjs"
                      ? REGISTRY_OFFICIAL
                      : null; // probe pending/failed: plain npm default
                  const secondaryRegistry = mirrorFastest ? REGISTRY_OFFICIAL : REGISTRY_MIRROR;
                  const primaryLabel = mirrorFastest
                    ? t("nf.installFastest", {
                        source: t("nf.sourceMirror"),
                        ms: ms(npmProbe?.npmmirrorMs ?? null),
                      })
                    : npmProbe?.fastest === "npmjs"
                      ? t("nf.installFastest", {
                          source: t("nf.sourceOfficial"),
                          ms: ms(npmProbe.npmjsMs),
                        })
                      : t("nf.installPlain");
                  const secondaryLabel = mirrorFastest
                    ? t("nf.switchInstall", {
                        source: t("nf.sourceOfficial"),
                        ms: ms(npmProbe?.npmjsMs ?? null),
                      })
                    : t("nf.switchInstall", {
                        source: t("nf.sourceMirror"),
                        ms: ms(npmProbe?.npmmirrorMs ?? null),
                      });
                  return (
                    <>
                      <button type="button" onClick={() => invoke("dsh_install_npm", { registry: primaryRegistry })}>
                        {primaryLabel}
                      </button>
                      {npmProbe !== null && (
                        <button className="btn-secondary" type="button" onClick={() => invoke("dsh_install_npm", { registry: secondaryRegistry })}>
                          {secondaryLabel}
                        </button>
                      )}
                    </>
                  );
                })()}
                <button type="button" onClick={() => invoke("dsh_download")}>
                  {t("nf.downloadNpx")}
                </button>
                <input
                  className="path-input"
                  value={customPath}
                  placeholder={t("nf.pathPlaceholder")}
                  onChange={(event) => { setCustomPath(event.target.value); setPathError("") }}
                />
                <button
                  type="button"
                  onClick={() => {
                    invoke("dsh_custom_path", { path: customPath })
                      .catch((error: string) => { setPathError(String(error)) })
                  }}
                >
                  {t("nf.usePath")}
                </button>
                {pathError !== "" && <div className="detail">{pathError}</div>}
                <button type="button" onClick={() => invoke("dsh_retry")}>
                  {t("nf.reScan")}
                </button>
                <button type="button" onClick={() => invoke("dsh_exit")}>
                  {t("nf.exit")}
                </button>
                <div className="detail">
                  {t("nf.globalHint")}
                </div>
              </div>
            )}

            {status.status === "error" && (
              <div className="state">
                <div className="text error">{t("err.title")}</div>
                <div className="detail">{status.message}</div>
                <button type="button" onClick={() => invoke("dsh_retry")}>
                  {t("err.retry")}
                </button>
                <button type="button" onClick={() => invoke("dsh_download")}>
                  {t("err.npxFallback")}
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => invoke<string>("dsh_rollback_dsh").then(() => invoke("dsh_retry")).catch(() => {})}
                >
                  {t("err.rollback")}
                </button>
                <button
                  type="button"
                  className="boot-log-link"
                  onClick={() => setOverlay("log")}
                >
                  {t("boot.viewLog")}
                </button>
              </div>
            )}
          </div>
        )}

        {overlay !== null && (
          <EnvPanel
            initialTab={overlay}
            info={envInfo}
            error={envError}
            refreshing={refreshing}
            onRefresh={refreshEnv}
            onClose={closePanel}
          />
        )}
      </div>
      </main>
    </LocaleContext.Provider>
  );
}

/** The app's own title bar (window is undecorated): whale icon + name
 *  (click → environment-manager panel) centered, drag regions flanking it,
 *  and native minimize / maximize-restore / close buttons. Window operations
 *  go through app commands (Rust-side calls) — the frontend window-plugin
 *  path silently no-op'd here. Close hides to tray via the Rust
 *  CloseRequested handler. */
function TitleBar({
  updateState,
  checkVisible,
  updateBusy,
  panelOpen,
  onTogglePanel,
  nameBtnRef,
}: {
  updateState: AppUpdate["state"];
  checkVisible: boolean;
  updateBusy: boolean;
  panelOpen: boolean;
  onTogglePanel: () => void;
  nameBtnRef: React.RefObject<HTMLButtonElement>;
}) {
  const { t } = useI18n();
  const [maximized, setMaximized] = useState(false);
  const [hoveredControl, setHoveredControl] = useState<string | null>(null);

  useEffect(() => {
    const clear = () => setHoveredControl(null);
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clear);
    };
  }, []);

  const controlProps = (command: string) => ({
    // WebView2 can retain CSS :hover while hidden. Clear before the native
    // operation; only fresh pointer input may highlight the control again.
    onPointerEnter: () => setHoveredControl(command),
    onPointerMove: () => setHoveredControl(command),
    onPointerLeave: () => setHoveredControl(null),
    onPointerCancel: () => setHoveredControl(null),
    onClick: () => {
      flushSync(() => setHoveredControl(null));
      invoke(command).catch(() => {});
    },
  });


  useEffect(() => {
    const sync = () => {
      invoke<boolean>("window_is_maximized")
        .then(setMaximized)
        .catch(() => {});
    };
    sync();
    const timer = window.setInterval(sync, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const dragHandlers = {
    // Left-drag anywhere in the strip (except on a button) moves the window;
    // double-click toggles maximize — both via Rust commands.
    onMouseDown: (event: MouseEvent) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest("button")) return;
      invoke("window_start_drag").catch(() => {});
    },
    onDoubleClick: (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest("button")) return;
      invoke("window_toggle_maximize").catch(() => {});
    },
  };

  return (
    <header className="titlebar">
      <div className="titlebar-drag" {...dragHandlers} />

      {/* Comfy-style capsule control: icon + name + chevron, whole pill
          toggles the environment panel. Update status rides as a transient
          ring/check inside the pill (no version text in the bar). */}
      <div className="tb-identity">
        <button
          type="button"
          ref={nameBtnRef}
          className={`tb-pill${panelOpen ? " open" : ""}`}
          title={t("tb.manage")}
          onClick={onTogglePanel}
        >
          <img className="tb-pill-icon" src={appIcon} alt="" draggable={false} />
          <span className="tb-pill-name">DeepSeek Harness</span>
          {updateBusy && (
            <svg className="update-ring tb-pill-status" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="6" />
            </svg>
          )}
          {updateState === "done" && (
            <svg
              className={`check tb-pill-status${checkVisible ? " show" : ""}`}
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path d="M3 8.5 6.5 12 13 4.5" />
            </svg>
          )}
          {!updateBusy && updateState !== "done" && (
            <svg
              className={`tb-pill-chevron${panelOpen ? " up" : ""}`}
              width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"
            >
              <path d="M1 3.5 5 7.5 9 3.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          )}
        </button>
      </div>

      <div className="titlebar-drag" {...dragHandlers} />

      <button
        type="button"
        className={`tb-btn${hoveredControl === "window_minimize" ? " is-hovered" : ""}`}
        title={t("tb.minimize")}
        {...controlProps("window_minimize")}
      >
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <rect x="0.5" y="4.75" width="9" height="1" fill="currentColor" />
        </svg>
      </button>
      <button
        type="button"
        className={`tb-btn${hoveredControl === "window_toggle_maximize" ? " is-hovered" : ""}`}
        title={maximized ? t("tb.restore") : t("tb.maximize")}
        {...controlProps("window_toggle_maximize")}
      >
        {maximized ? (
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1" />
            <path d="M2.8 2.2V0.8h6.4v6.4H7.8" fill="none" stroke="currentColor" strokeWidth="1" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" />
          </svg>
        )}
      </button>
      <button
        type="button"
        className={`tb-btn tb-close${hoveredControl === "window_close" ? " is-hovered" : ""}`}
        title={t("tb.closeHint")}
        {...controlProps("window_close")}
      >
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0.8 0.8 9.2 9.2 M9.2 0.8 0.8 9.2" stroke="currentColor" strokeWidth="1.1" fill="none" />
        </svg>
      </button>
    </header>
  );
}

export default App;
