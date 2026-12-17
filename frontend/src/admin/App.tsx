import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { relaunch } from "@tauri-apps/plugin-process";
import { check as checkAppUpdate, type Update } from "@tauri-apps/plugin-updater";
import {
  ClipboardCheck,
  Download,
  FileText,
  Menu,
  Monitor,
  Moon,
  Radio,
  SlidersHorizontal,
  Sun,
  Users,
  X,
} from "lucide-react";
import { api, getErrorMessage } from "./api";
import { ClassesView } from "./views/ClassesView";
import { ExamsView } from "./views/ExamsView";
import { GradingView } from "./views/GradingView";
import { LiveSessionView } from "./views/LiveSessionView";
import { SettingsView } from "./views/SettingsView";
import { OnboardingModal } from "./components/OnboardingModal";
import type { AppSettings, SessionRecord } from "../shared/types";

type TabId = "classes" | "exams" | "live" | "grading" | "settings";

const NAV_ITEMS: { id: TabId; label: string; icon: typeof Users }[] = [
  { id: "classes", label: "Classi", icon: Users },
  { id: "exams", label: "Verifiche", icon: FileText },
  { id: "live", label: "Sessione Live", icon: Radio },
  { id: "grading", label: "Correzioni", icon: ClipboardCheck },
  { id: "settings", label: "Impostazioni", icon: SlidersHorizontal },
];

const THEME_OPTIONS: {
  id: AppSettings["theme"];
  label: string;
  icon: typeof Monitor;
}[] = [
  { id: "system", label: "Tema sistema", icon: Monitor },
  { id: "dark", label: "Tema scuro", icon: Moon },
  { id: "light", label: "Tema chiaro", icon: Sun },
];

function detectUiPlatform(): "macos" | "windows" | "linux" | "other" {
  if (typeof navigator === "undefined") return "macos";
  const ua = `${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
  if (ua.includes("mac")) return "macos";
  if (ua.includes("win")) return "windows";
  if (ua.includes("linux")) return "linux";
  return "other";
}

function applyThemeMode(theme: AppSettings["theme"]) {
  try {
    if (theme === "system") {
      delete document.documentElement.dataset.mode;
      localStorage.removeItem("safegrade_theme");
    } else {
      document.documentElement.dataset.mode = theme;
      localStorage.setItem("safegrade_theme", theme);
    }
  } catch {
    // Ignore storage unavailability
  }
}

export function App() {
  const [activeTab, setActiveTab] = useState<TabId>("classes");
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeSession, setActiveSession] = useState<SessionRecord | null>(null);
  const [theme, setTheme] = useState<AppSettings["theme"]>("system");
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [currentAppVersion, setCurrentAppVersion] = useState<string>("");
  const [availableUpdateVersion, setAvailableUpdateVersion] = useState<string | null>(null);
  const [startupUpdate, setStartupUpdate] = useState<Update | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateProgressPct, setUpdateProgressPct] = useState<number | null>(null);
  const [updateStatusText, setUpdateStatusText] = useState("");
  const [editorDirty, setEditorDirty] = useState(false);
  const [pendingTab, setPendingTab] = useState<TabId | null>(null);
  const [savingBeforeTabSwitch, setSavingBeforeTabSwitch] = useState(false);

  const dockRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const unsavedDialogRef = useRef<HTMLDialogElement | null>(null);
  const updateDialogRef = useRef<HTMLDialogElement | null>(null);
  const editorSaveHandlerRef = useRef<(() => Promise<boolean>) | null>(null);
  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    classes: null,
    exams: null,
    live: null,
    grading: null,
    settings: null,
  });
  const [pillRect, setPillRect] = useState<{
    left: number;
    width: number;
    ready: boolean;
  }>({ left: 0, width: 0, ready: false });

  useEffect(() => {
    void getVersion()
      .then((v) => setCurrentAppVersion(v))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void checkAppUpdate()
        .then((update) => {
          if (!cancelled && update?.available) {
            setAvailableUpdateVersion(update.version);
            setStartupUpdate(update);
            setUpdateModalOpen(true);
          }
        })
        .catch(() => {
          // Offline or no published latest.json yet — stay silent
        });
    }, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const dlg = updateDialogRef.current;
    if (!dlg) return;
    if (updateModalOpen && startupUpdate && !onboardingOpen && !dlg.open) {
      dlg.showModal();
    } else if ((!updateModalOpen || !startupUpdate || onboardingOpen) && dlg.open) {
      dlg.close();
    }
  }, [updateModalOpen, startupUpdate, onboardingOpen]);

  async function handleInstallStartupUpdate() {
    if (!startupUpdate || activeSession || installingUpdate) return;
    setInstallingUpdate(true);
    setUpdateProgressPct(0);
    setUpdateStatusText("Download e verifica firma Ed25519 in corso…");
    let totalBytes = 0;
    let downloadedBytes = 0;
    try {
      await startupUpdate.downloadAndInstall((event) => {
        if (event.event === "Started") {
          totalBytes = event.data.contentLength ?? 0;
          downloadedBytes = 0;
        } else if (event.event === "Progress") {
          downloadedBytes += event.data.chunkLength;
          if (totalBytes > 0) {
            setUpdateProgressPct(
              Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
            );
          }
        } else if (event.event === "Finished") {
          setUpdateProgressPct(100);
          setUpdateStatusText("Aggiornamento verificato. Riavvio di SafeGrade…");
        }
      });
      await relaunch();
    } catch (err) {
      setUpdateStatusText(
        `Installazione non riuscita: ${getErrorMessage(err, "verifica firma o download fallito.")}`
      );
      setInstallingUpdate(false);
    }
  }

  const refreshActiveSession = useCallback(async () => {
    try {
      const liveSession = await api.getActiveSession();
      setActiveSession(liveSession);
    } catch {
      // Views render explicit error state when IPC is unavailable
    }
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.platform = detectUiPlatform();
  }, []);

  useEffect(() => {
    let mounted = true;
    async function bootstrapHeader() {
      try {
        const [loadedSettings, liveSession] = await Promise.all([
          api.getSettings(),
          api.getActiveSession(),
        ]);
        if (!mounted) return;
        setTheme(loadedSettings.theme);
        applyThemeMode(loadedSettings.theme);
        setActiveSession(liveSession);
        if (loadedSettings.onboarding_completed === "0") {
          setOnboardingOpen(true);
        }
      } catch {
        // Views render explicit error state when IPC is unavailable
      }
    }
    void bootstrapHeader();
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<string>("session-updated", () => {
      if (!disposed) {
        void refreshActiveSession();
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Ignore in plain browser preview
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [refreshActiveSession]);

  const measureIndicator = useCallback(() => {
    const el = tabRefs.current[activeTab];
    const dock = dockRef.current;
    if (!el || !dock) return;
    setPillRect({
      left: el.offsetLeft,
      width: el.offsetWidth,
      ready: el.offsetWidth > 0,
    });
  }, [activeTab]);

  useLayoutEffect(() => {
    measureIndicator();
    const dock = dockRef.current;
    if (!dock || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measureIndicator());
    ro.observe(dock);
    return () => ro.disconnect();
  }, [measureIndicator]);

  useEffect(() => {
    if (!menuOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setMenuOpen(false);
    }
    function onPointerDown(e: MouseEvent) {
      const target = e.target as Node | null;
      if (
        drawerRef.current &&
        target &&
        !drawerRef.current.contains(target) &&
        !(target instanceof Element && target.closest(".nav-menu-btn"))
      ) {
        setMenuOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [menuOpen]);

  async function handleThemeChange(nextTheme: AppSettings["theme"]) {
    setTheme(nextTheme);
    applyThemeMode(nextTheme);
    try {
      const current = await api.getSettings();
      await api.updateSettings({ ...current, theme: nextTheme });
    } catch {
      // Theme still applied locally in WebView
    }
  }

  useEffect(() => {
    const dialog = unsavedDialogRef.current;
    if (!dialog) return;
    if (pendingTab && !dialog.open) {
      dialog.showModal();
    } else if (!pendingTab && dialog.open) {
      dialog.close();
    }
  }, [pendingTab]);

  useEffect(() => {
    if (!(activeTab === "exams" && editorDirty)) return;
    function onBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [activeTab, editorDirty]);

  const handleRegisterEditorSaveHandler = useCallback(
    (fn: (() => Promise<boolean>) | null) => {
      editorSaveHandlerRef.current = fn;
    },
    []
  );

  function handleSelectTab(tab: TabId) {
    if (tab === activeTab) {
      setMenuOpen(false);
      return;
    }
    if (activeTab === "exams" && editorDirty) {
      setPendingTab(tab);
      setMenuOpen(false);
      return;
    }
    setActiveTab(tab);
    setMenuOpen(false);
  }

  function handleDiscardAndSwitchTab() {
    const next = pendingTab;
    setEditorDirty(false);
    editorSaveHandlerRef.current = null;
    setPendingTab(null);
    if (next) {
      setActiveTab(next);
    }
  }

  async function handleSaveAndSwitchTab() {
    const next = pendingTab;
    const saveFn = editorSaveHandlerRef.current;
    if (!saveFn) {
      handleDiscardAndSwitchTab();
      return;
    }
    setSavingBeforeTabSwitch(true);
    try {
      const ok = await saveFn();
      setPendingTab(null);
      if (ok && next) {
        setEditorDirty(false);
        editorSaveHandlerRef.current = null;
        setActiveTab(next);
      }
    } finally {
      setSavingBeforeTabSwitch(false);
    }
  }

  function handleTopbarMouseDown(e: ReactMouseEvent<HTMLElement>) {
    if (e.button !== 0) return;
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return;
    }
    if (
      e.target instanceof Element &&
      e.target.closest("button, a, input, select, textarea, [role='button']")
    ) {
      return;
    }
    e.preventDefault();
    const win = getCurrentWindow();
    if (e.detail === 2) {
      void win.toggleMaximize().catch(() => {});
    } else if (e.detail === 1) {
      void win.startDragging().catch(() => {});
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar" onMouseDown={handleTopbarMouseDown}>
        <div className="topbar-left">
          <button
            type="button"
            className="btn btn--quiet icon-btn nav-menu-btn"
            aria-label={menuOpen ? "Chiudi menu" : "Apri menu"}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            {menuOpen ? (
              <X size={18} aria-hidden="true" />
            ) : (
              <Menu size={18} aria-hidden="true" />
            )}
          </button>

          <div className="brand-pill">
            <span className="brand-mark" aria-hidden="true">
              <svg
                className="brand-mark-svg"
                viewBox="0 0 24 24"
                width="24"
                height="24"
                fill="none"
                aria-hidden="true"
              >
                <path
                  className="brand-mark-shield"
                  d="M12 1.8Q16.8 4.2 21 5.2C21 15 16.8 19.8 12 22.2C7.2 19.8 3 15 3 5.2Q7.2 4.2 12 1.8Z"
                />
                <path
                  className="brand-mark-prompt"
                  d="M6.8 8.0L9.6 10.2L6.8 12.4M10.4 12.4H13.0"
                />
                <path
                  className="brand-mark-check"
                  d="M10.0 15.8L12.6 18.2L17.6 12.8"
                />
              </svg>
            </span>
            <span className="wordmark">SafeGrade</span>
          </div>

          <nav aria-label="Navigazione principale">
            <div ref={dockRef} className="nav-dock">
              <span
                className="nav-indicator"
                aria-hidden="true"
                style={{
                  width: `${pillRect.width}px`,
                  transform: `translateX(${pillRect.left}px)`,
                  opacity: pillRect.ready ? 1 : 0,
                }}
              />
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    ref={(node) => {
                      tabRefs.current[item.id] = node;
                    }}
                    type="button"
                    className="nav-link"
                    aria-current={activeTab === item.id ? "page" : undefined}
                    onClick={() => handleSelectTab(item.id)}
                  >
                    <Icon size={15} aria-hidden="true" />
                    <span>{item.label}</span>
                    {item.id === "live" && activeSession && (
                      <span className="live-dot" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          </nav>
        </div>

        <div className="topbar-right">
          {activeSession && (
            <button
              type="button"
              className="btn chip chip--cool"
              onClick={() => handleSelectTab("live")}
            >
              Sessione live
            </button>
          )}
          <div className="theme-switch" role="group" aria-label="Tema interfaccia">
            {THEME_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className="theme-btn"
                  aria-label={opt.label}
                  title={opt.label}
                  aria-pressed={theme === opt.id}
                  onClick={() => void handleThemeChange(opt.id)}
                >
                  <Icon size={15} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {menuOpen && (
        <nav
          ref={drawerRef}
          className="nav-drawer"
          aria-label="Menu compatto"
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className="nav-link"
                aria-current={activeTab === item.id ? "page" : undefined}
                onClick={() => handleSelectTab(item.id)}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{item.label}</span>
                {item.id === "live" && activeSession && (
                  <span className="live-dot" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </nav>
      )}

      <main className="main-workspace">
        <div key={activeTab} className="view-stage">
          {activeTab === "classes" && <ClassesView />}
          {activeTab === "exams" && (
            <ExamsView
              onOpenSettings={() => handleSelectTab("settings")}
              onEditorDirtyChange={setEditorDirty}
              registerEditorSaveHandler={handleRegisterEditorSaveHandler}
            />
          )}
          {activeTab === "live" && <LiveSessionView />}
          {activeTab === "grading" && (
            <GradingView onOpenSettings={() => handleSelectTab("settings")} />
          )}
          {activeTab === "settings" && (
            <SettingsView
              hasActiveLiveSession={Boolean(activeSession)}
              initialUpdateVersion={availableUpdateVersion}
              onUpdateVersionDetected={setAvailableUpdateVersion}
              onOpenOnboarding={() => setOnboardingOpen(true)}
              onThemeSaved={(savedTheme) => {
                setTheme(savedTheme);
                applyThemeMode(savedTheme);
              }}
            />
          )}
        </div>
      </main>

      <OnboardingModal
        isOpen={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        onOpenSettings={() => handleSelectTab("settings")}
      />

      <dialog
        ref={updateDialogRef}
        className="modal-dialog"
        aria-labelledby="startup-update-title"
        onCancel={(e) => {
          e.preventDefault();
          if (!installingUpdate) setUpdateModalOpen(false);
        }}
      >
        <div className="stack-md">
          <div className="stack-xs">
            <h2 id="startup-update-title">Aggiornamento disponibile</h2>
            <p className="view-subtitle">
              {startupUpdate
                ? currentAppVersion
                  ? `È disponibile SafeGrade v${startupUpdate.version} (versione attuale v${currentAppVersion}).`
                  : `È disponibile SafeGrade v${startupUpdate.version}.`
                : ""}
            </p>
          </div>

          {startupUpdate?.body && (
            <div className="panel-inset">
              <p className="field-helper">{startupUpdate.body}</p>
            </div>
          )}

          <p className="field-helper">
            Il pacchetto viene scaricato da GitHub Releases e verificato con firma crittografica Ed25519 prima dell’installazione.
          </p>

          {activeSession && (
            <div className="lan-security-note" role="alert">
              <span>
                Sessione Live attiva: chiudi la verifica in aula prima di installare l’aggiornamento.
              </span>
            </div>
          )}

          {updateStatusText && (
            <p className="field-helper measured" role="status">
              {updateStatusText}
              {updateProgressPct !== null && installingUpdate
                ? ` (${updateProgressPct}%)`
                : ""}
            </p>
          )}

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn--quiet"
              disabled={installingUpdate}
              onClick={() => setUpdateModalOpen(false)}
            >
              Più tardi
            </button>
            <button
              type="button"
              className={`btn btn--primary ${installingUpdate ? "is-loading" : ""}`}
              disabled={installingUpdate || Boolean(activeSession)}
              onClick={() => void handleInstallStartupUpdate()}
            >
              <Download size={15} aria-hidden="true" />
              Scarica e installa
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={unsavedDialogRef}
        className="modal-dialog"
        aria-labelledby="unsaved-tab-title"
        onCancel={(e) => {
          e.preventDefault();
          if (!savingBeforeTabSwitch) setPendingTab(null);
        }}
      >
        <h2 id="unsaved-tab-title">Modifiche non salvate</h2>
        <p>
          Ci sono modifiche non ancora salvate nella verifica aperta. Vuoi salvarle prima di cambiare sezione?
        </p>
        <div className="modal-actions">
          <button
            type="button"
            className="btn btn--quiet"
            disabled={savingBeforeTabSwitch}
            onClick={() => setPendingTab(null)}
          >
            Annulla
          </button>
          <button
            type="button"
            className="btn btn--danger"
            disabled={savingBeforeTabSwitch}
            onClick={handleDiscardAndSwitchTab}
          >
            Scarta modifiche
          </button>
          <button
            type="button"
            className={`btn btn--primary ${savingBeforeTabSwitch ? "is-loading" : ""}`}
            disabled={savingBeforeTabSwitch}
            onClick={() => void handleSaveAndSwitchTab()}
          >
            Salva e prosegui
          </button>
        </div>
      </dialog>
    </div>
  );
}
