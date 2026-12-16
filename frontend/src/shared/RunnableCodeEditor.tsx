import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Code2,
  Database,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointerClick,
  Play,
  Plus,
  RotateCcw,
  Smartphone,
  Square,
  Tablet,
  Trash2,
} from "lucide-react";
import { CodeEditor } from "./CodeEditor";
import { DomInspectorPanel } from "./runner/DomInspectorPanel";
import {
  buildSandboxedHtmlSrcdoc,
  generateCsprngRunId,
  validateIframeMessage,
} from "./runner/htmlCssRunner";
import type {
  DomTreeNode,
  InspectedNodeDetail,
  InspectorCommandPayload,
} from "./runner/inspectorTypes";
import {
  startCodeRun,
  type ActiveRunHandle,
  type TranscriptChunk,
} from "./runner/runnerManager";
import type {
  ConsoleLogEntry,
  PhpHttpRequestInput,
  RunResult,
  RunnerProgress,
  RunnerSurface,
} from "./runner/types";
import type { CodeLanguage } from "./types";

type OutputTab = "preview" | "console" | "sql" | "params" | "schema";
type PreviewViewport = "full" | "tablet" | "mobile";

interface ParamRow {
  id: number;
  key: string;
  value: string;
}

function appendTerminalChunk(
  prev: TranscriptChunk[],
  kind: TranscriptChunk["kind"],
  text: string
): TranscriptChunk[] {
  if (!text) return prev;
  if (prev.length > 0 && prev[prev.length - 1].kind === kind) {
    const next = prev.slice(0, -1);
    next.push({ kind, text: prev[prev.length - 1].text + text });
    return next;
  }
  return prev.length >= 400 ? [...prev.slice(-399), { kind, text }] : [...prev, { kind, text }];
}

export interface RunnableCodeEditorProps {
  value: string;
  onChange?: (next: string) => void;
  language: CodeLanguage;
  onLanguageChange?: (next: CodeLanguage) => void;
  readOnly?: boolean;
  minHeight?: string;
  ariaLabel?: string;
  placeholder?: string;
  resetValue?: string;
  enableAutocomplete?: boolean;
  allowFullscreen?: boolean;
  disableClipboard?: boolean;
  onClipboardBlocked?: () => void;
  onPasteEvent?: (chars: number) => void;
  canRun: boolean;
  surface: RunnerSurface;
  contextKey?: string;
  setupSql?: string;
  sampleStdin?: string;
  /** When true (GradingView), HTML/PHP preview defaults to `sandbox=""` (JS off) with explicit opt-in. */
  teacherReviewMode?: boolean;
}

function resolvePreviewHostUrl(surface: RunnerSurface): string | null {
  if (surface.kind === "exam") {
    return "/exam-assets/preview-host.html";
  }
  if (typeof window === "undefined") return null;
  if (window.location.protocol === "tauri:") {
    return "sgpreview://localhost/host.html";
  }
  if (window.location.hostname === "tauri.localhost") {
    return `${window.location.protocol}//sgpreview.localhost/host.html`;
  }
  return null;
}

function defaultTabForLanguage(lang: CodeLanguage): OutputTab {
  if (lang === "html_css" || lang === "php") return "preview";
  if (lang === "sql") return "sql";
  return "console";
}

export function RunnableCodeEditor({
  value,
  onChange,
  language,
  onLanguageChange,
  readOnly = false,
  minHeight = "14rem",
  ariaLabel = "Editor di codice",
  placeholder = "Scrivi qui il codice…",
  resetValue,
  enableAutocomplete = true,
  allowFullscreen = true,
  disableClipboard = false,
  onClipboardBlocked,
  onPasteEvent,
  canRun,
  surface,
  contextKey,
  setupSql = "",
  teacherReviewMode = false,
}: RunnableCodeEditorProps) {
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<RunnerProgress | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [activeTab, setActiveTab] = useState<OutputTab>(() =>
    defaultTabForLanguage(language)
  );
  const [liveChunks, setLiveChunks] = useState<TranscriptChunk[]>([]);
  const [waitingForStdin, setWaitingForStdin] = useState(false);
  const [stdinPromptValue, setStdinPromptValue] = useState("");
  const [phpMethod, setPhpMethod] = useState<"GET" | "POST">("GET");
  const [phpParams, setPhpParams] = useState<ParamRow[]>([]);
  const [iframeLogs, setIframeLogs] = useState<ConsoleLogEntry[]>([]);
  const [previewRunId, setPreviewRunId] = useState<string>("");
  const [previewSrcDoc, setPreviewSrcDoc] = useState<string | null>(null);
  const [teacherAllowJs, setTeacherAllowJs] = useState(false);

  // Result fullscreen, viewport presets, and Chrome-like Mini-Inspector state
  const [resultExpanded, setResultExpanded] = useState(false);
  const [previewViewport, setPreviewViewport] = useState<PreviewViewport>("full");
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [pickerActive, setPickerActive] = useState(false);
  const [outlinesActive, setOutlinesActive] = useState(false);
  const [domTree, setDomTree] = useState<DomTreeNode | null>(null);
  const [inspectedNode, setInspectedNode] = useState<InspectedNodeDetail | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<number | null>(null);

  const activeHandleRef = useRef<ActiveRunHandle | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const stdinInputRef = useRef<HTMLInputElement | null>(null);
  const consoleEndRef = useRef<HTMLDivElement | null>(null);
  const renderedRunIdRef = useRef<string>("");
  const nextParamIdRef = useRef(1);
  const outlinesRef = useRef(outlinesActive);
  outlinesRef.current = outlinesActive;

  const latestRunArgsRef = useRef({
    value,
    language,
    surface,
    contextKey,
    setupSql,
    phpMethod,
    phpParams,
    teacherReviewMode,
    teacherAllowJs,
  });

  latestRunArgsRef.current = {
    value,
    language,
    surface,
    contextKey,
    setupSql,
    phpMethod,
    phpParams,
    teacherReviewMode,
    teacherAllowJs,
  };

  const sendInspectorCmd = useCallback(
    (cmd: InspectorCommandPayload) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || !previewRunId) return;
      win.postMessage(
        {
          sgInspectCmd: true,
          runId: previewRunId,
          ...cmd,
        },
        "*"
      );
    },
    [previewRunId]
  );

  // Reset per-question transient output & JS opt-in when switching question/submission or language
  useEffect(() => {
    activeHandleRef.current?.cancel();
    activeHandleRef.current = null;
    setRunning(false);
    setProgress(null);
    setResult(null);
    setLiveChunks([]);
    setWaitingForStdin(false);
    setStdinPromptValue("");
    setIframeLogs([]);
    setPreviewSrcDoc(null);
    setPreviewRunId("");
    setTeacherAllowJs(false);
    setResultExpanded(false);
    setPreviewViewport("full");
    setInspectorOpen(false);
    setPickerActive(false);
    setOutlinesActive(false);
    setDomTree(null);
    setInspectedNode(null);
    setHoveredNodeId(null);
    setActiveTab(defaultTabForLanguage(language));
  }, [contextKey, language]);

  // Escape cancels picker first; otherwise exits fullscreen result dialog
  useEffect(() => {
    if (!resultExpanded && !pickerActive) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (pickerActive) {
        setPickerActive(false);
        sendInspectorCmd({ action: "set-picker", enabled: false });
      } else if (resultExpanded) {
        setResultExpanded(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [resultExpanded, pickerActive, sendInspectorCmd]);

  // Cancel any running worker immediately if teacher disables execution live or component unmounts
  useEffect(() => {
    if (!canRun && activeHandleRef.current) {
      activeHandleRef.current.cancel();
      activeHandleRef.current = null;
      setRunning(false);
      setProgress(null);
    }
  }, [canRun]);

  useEffect(() => {
    return () => {
      activeHandleRef.current?.cancel();
      activeHandleRef.current = null;
    };
  }, []);

  const hasDatabase =
    language === "sql" ||
    language === "php" ||
    (language === "python" && setupSql.trim().length > 0);
  const hasStdin =
    language === "python" ||
    language === "c" ||
    language === "c_posix" ||
    language === "cpp" ||
    language === "java" ||
    language === "javascript";
  const hasSchemaTab =
    setupSql.trim().length > 0 &&
    (language === "sql" || language === "php" || language === "python");
  const isHtmlPreviewLang = language === "html_css" || language === "php";

  const executeRun = useCallback(
    async (opts?: { resetDb?: boolean; phpRequestOverride?: PhpHttpRequestInput }) => {
      const cur = latestRunArgsRef.current;
      if (!canRun) return;

      activeHandleRef.current?.cancel();
      activeHandleRef.current = null;

      if (cur.language === "html_css") {
        const allowScripts = !cur.teacherReviewMode || cur.teacherAllowJs;
        const rid = generateCsprngRunId();
        const doc = buildSandboxedHtmlSrcdoc(cur.value, {
          runId: rid,
          allowScripts,
          capturePhpForms: false,
        });
        setIframeLogs([]);
        setDomTree(null);
        setInspectedNode(null);
        setHoveredNodeId(null);
        setPickerActive(false);
        setPreviewRunId(rid);
        setPreviewSrcDoc(doc);
        setResult({
          ok: true,
          stdout: "",
          stderr: "",
          exitCode: 0,
          durationMs: 0,
          htmlPreview: cur.value,
        });
        setActiveTab("preview");
        return;
      }

      let phpRequest: PhpHttpRequestInput | undefined = opts?.phpRequestOverride;
      if (cur.language === "php" && !phpRequest) {
        const paramsObj: Record<string, string> = {};
        for (const row of cur.phpParams) {
          const k = row.key.trim();
          if (k) paramsObj[k] = row.value;
        }
        phpRequest = { method: cur.phpMethod, params: paramsObj };
      }

      setRunning(true);
      setResult(null);
      setLiveChunks([]);
      setWaitingForStdin(false);
      setStdinPromptValue("");
      if (
        cur.language === "python" ||
        cur.language === "c" ||
        cur.language === "c_posix" ||
        cur.language === "cpp" ||
        cur.language === "java" ||
        cur.language === "javascript"
      ) {
        setActiveTab("console");
      }
      setProgress({ stage: "loading", message: "Preparazione ambiente…" });

      const handle = startCodeRun(
        cur.surface,
        {
          language: cur.language,
          code: cur.value,
          contextKey: cur.contextKey,
          stdin: "",
          interactive: true,
          setupSql: cur.setupSql,
          resetDb: Boolean(opts?.resetDb),
          phpRequest,
        },
        {
          onProgress: (p) => setProgress(p),
          onStdoutChunk: (chunk) => {
            setLiveChunks((prev) => appendTerminalChunk(prev, "stdout", chunk));
          },
          onStderrChunk: (chunk) => {
            setLiveChunks((prev) => appendTerminalChunk(prev, "stderr", chunk));
          },
          onReplaceTranscript: (chunks) => {
            setLiveChunks(chunks);
          },
          onStdinRequest: () => {
            setWaitingForStdin(true);
            setProgress(null);
            setActiveTab("console");
            window.requestAnimationFrame(() => {
              stdinInputRef.current?.focus();
              consoleEndRef.current?.scrollIntoView({ block: "nearest" });
            });
          },
        }
      );
      activeHandleRef.current = handle;

      const res = await handle.promise;
      if (activeHandleRef.current === handle) {
        activeHandleRef.current = null;
        setRunning(false);
        setWaitingForStdin(false);
        setProgress(null);
        setResult(res);

        if (cur.language === "php") {
          const allowScripts = !cur.teacherReviewMode || cur.teacherAllowJs;
          const rid = generateCsprngRunId();
          const html = res.htmlPreview ?? res.stdout ?? "";
          setIframeLogs([]);
          setDomTree(null);
          setInspectedNode(null);
          setHoveredNodeId(null);
          setPickerActive(false);
          setPreviewRunId(rid);
          setPreviewSrcDoc(
            buildSandboxedHtmlSrcdoc(html, {
              runId: rid,
              allowScripts,
              capturePhpForms: allowScripts,
            })
          );
          if (!res.ok && !html.trim()) {
            setActiveTab("console");
          } else {
            setActiveTab("preview");
          }
        } else if (cur.language === "sql") {
          setActiveTab("sql");
        } else {
          setActiveTab("console");
        }
      }
    },
    [canRun]
  );

  // Re-render preview iframe cleanly if teacher toggles JS opt-in on existing preview
  useEffect(() => {
    if (!teacherReviewMode || !result?.htmlPreview) return;
    if (language !== "html_css" && language !== "php") return;
    const rid = generateCsprngRunId();
    setIframeLogs([]);
    setDomTree(null);
    setInspectedNode(null);
    setHoveredNodeId(null);
    setPickerActive(false);
    setPreviewRunId(rid);
    setPreviewSrcDoc(
      buildSandboxedHtmlSrcdoc(result.htmlPreview, {
        runId: rid,
        allowScripts: teacherAllowJs,
        capturePhpForms: language === "php" && teacherAllowJs,
      })
    );
  }, [teacherAllowJs, teacherReviewMode, language, result?.htmlPreview]);

  // Strict validated postMessage listener for opaque preview iframe (`I20`)
  useEffect(() => {
    if (!previewRunId) return;
    function onMessage(event: MessageEvent) {
      const parsed = validateIframeMessage(
        event,
        iframeRef.current?.contentWindow ?? null,
        previewRunId
      );
      if (!parsed) return;

      if (parsed.kind === "console") {
        setIframeLogs((prev) =>
          prev.length >= 200 ? prev : [...prev, parsed.entry]
        );
      } else if (parsed.kind === "php-form" && language === "php") {
        setPhpMethod(parsed.request.method);
        const rows: ParamRow[] = Object.entries(parsed.request.params).map(
          ([key, val]) => ({
            id: nextParamIdRef.current++,
            key,
            value: val,
          })
        );
        setPhpParams(rows);
        void executeRun({
          phpRequestOverride: parsed.request,
        });
      } else if (parsed.kind === "dom-tree") {
        setDomTree(parsed.tree);
      } else if (parsed.kind === "node-selected") {
        setInspectedNode(parsed.detail);
        setInspectorOpen(true);
      } else if (parsed.kind === "picker-state") {
        setPickerActive(parsed.enabled);
      } else if (parsed.kind === "inspector-hover") {
        setHoveredNodeId(parsed.nodeId);
      }
    }

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [previewRunId, language, executeRun]);

  useEffect(() => {
    if (liveChunks.length > 0 || waitingForStdin) {
      consoleEndRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [liveChunks.length, waitingForStdin]);

  function handleSendInteractiveLine() {
    if (!running || !waitingForStdin || !activeHandleRef.current) return;
    const line = stdinPromptValue;
    setLiveChunks((prev) => appendTerminalChunk(prev, "stdin", `${line}\n`));
    setStdinPromptValue("");
    setWaitingForStdin(false);
    activeHandleRef.current.sendInput(line);
  }

  function handleSendInteractiveEof() {
    if (!running || !waitingForStdin || !activeHandleRef.current) return;
    setWaitingForStdin(false);
    activeHandleRef.current.sendEof();
  }

  function handleStop() {
    activeHandleRef.current?.cancel();
    activeHandleRef.current = null;
    setRunning(false);
    setWaitingForStdin(false);
    setProgress(null);
  }

  function handleClear() {
    setResult(null);
    setLiveChunks([]);
    setWaitingForStdin(false);
    setStdinPromptValue("");
    setIframeLogs([]);
    setPreviewSrcDoc(null);
    setPreviewRunId("");
    setDomTree(null);
    setInspectedNode(null);
    setHoveredNodeId(null);
    setPickerActive(false);
    setInspectorOpen(false);
    setResultExpanded(false);
  }

  function handleTogglePicker() {
    const next = !pickerActive;
    setPickerActive(next);
    if (next) {
      setActiveTab("preview");
      setInspectorOpen(true);
      sendInspectorCmd({ action: "refresh-tree" });
    }
    sendInspectorCmd({ action: "set-picker", enabled: next });
  }

  function handleToggleOutlines() {
    const next = !outlinesActive;
    setOutlinesActive(next);
    sendInspectorCmd({ action: "set-outlines", enabled: next });
  }

  function handleToggleInspector() {
    const next = !inspectorOpen;
    setInspectorOpen(next);
    if (next) {
      setActiveTab("preview");
      sendInspectorCmd({ action: "refresh-tree" });
    } else if (pickerActive) {
      setPickerActive(false);
      sendInspectorCmd({ action: "set-picker", enabled: false });
    }
  }

  function addPhpParam() {
    setPhpParams((prev) => [
      ...prev,
      { id: nextParamIdRef.current++, key: "", value: "" },
    ]);
  }

  function updatePhpParam(id: number, field: "key" | "value", val: string) {
    setPhpParams((prev) =>
      prev.map((row) => (row.id === id ? { ...row, [field]: val } : row))
    );
  }

  function removePhpParam(id: number) {
    setPhpParams((prev) => prev.filter((row) => row.id !== id));
  }

  const allTabs = useMemo(() => {
    const list: Array<{ id: OutputTab; label: string }> = [];
    if (language === "html_css") {
      list.push({ id: "preview", label: "Anteprima" });
      list.push({
        id: "console",
        label: iframeLogs.length > 0 ? `Console (${iframeLogs.length})` : "Console",
      });
    } else if (language === "php") {
      list.push({ id: "preview", label: "Anteprima" });
      list.push({ id: "console", label: "Output PHP" });
      list.push({ id: "params", label: "Parametri" });
      if (hasSchemaTab) list.push({ id: "schema", label: "Schema DB" });
    } else if (language === "sql") {
      list.push({ id: "sql", label: "Risultati" });
      if (hasSchemaTab) list.push({ id: "schema", label: "Schema DB" });
    } else {
      list.push({ id: "console", label: "Console" });
      if (hasSchemaTab) list.push({ id: "schema", label: "Schema DB" });
    }
    return list;
  }, [language, iframeLogs.length, hasSchemaTab]);

  const showRunnerPane =
    canRun &&
    (running ||
      result !== null ||
      activeTab === "params" ||
      activeTab === "schema" ||
      hasStdin ||
      hasSchemaTab ||
      language === "php");

  const toolbarActions = canRun ? (
    <>
      {running ? (
        <button
          type="button"
          className="btn btn--danger btn--compact"
          onClick={handleStop}
        >
          <Square size={13} aria-hidden="true" />
          Interrompi
        </button>
      ) : (
        <button
          type="button"
          className="btn btn--primary btn--compact"
          title="Esegui codice (Ctrl/Cmd+Invio)"
          onClick={() => void executeRun()}
        >
          <Play size={13} aria-hidden="true" />
          Esegui
        </button>
      )}
      {hasDatabase && !running && (
        <button
          type="button"
          className="btn btn--quiet btn--compact"
          title="Ripristina il database allo stato iniziale"
          onClick={() => void executeRun({ resetDb: true })}
        >
          <RotateCcw size={13} aria-hidden="true" />
          Reset DB
        </button>
      )}
      {result && !running && (
        <button
          type="button"
          className="btn btn--quiet btn--compact"
          title="Pulisci output"
          onClick={handleClear}
        >
          <Trash2 size={13} aria-hidden="true" />
          Pulisci
        </button>
      )}
    </>
  ) : undefined;

  const allowIframeScripts = !teacherReviewMode || teacherAllowJs;
  const inspectorAvailable =
    isHtmlPreviewLang && previewSrcDoc !== null && allowIframeScripts;
  const previewHostUrl = useMemo(
    () => (allowIframeScripts ? resolvePreviewHostUrl(surface) : null),
    [allowIframeScripts, surface]
  );

  const handlePreviewFrameLoad = useCallback(() => {
    if (!previewHostUrl || !previewSrcDoc || !previewRunId) return;
    if (renderedRunIdRef.current === previewRunId) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    renderedRunIdRef.current = previewRunId;
    win.postMessage(
      {
        sgRender: true,
        runId: previewRunId,
        html: previewSrcDoc,
      },
      "*"
    );
    window.setTimeout(() => {
      if (outlinesRef.current) {
        win.postMessage(
          { sgInspectCmd: true, runId: previewRunId, action: "set-outlines", enabled: true },
          "*"
        );
      }
      win.postMessage(
        { sgInspectCmd: true, runId: previewRunId, action: "refresh-tree" },
        "*"
      );
    }, 100);
  }, [previewHostUrl, previewSrcDoc, previewRunId]);

  const previewFrameClass = `runner-preview-frame ${
    previewViewport === "tablet"
      ? "runner-preview-frame--tablet"
      : previewViewport === "mobile"
        ? "runner-preview-frame--mobile"
        : ""
  }`;

  const bottomPane = showRunnerPane ? (
    <div
      className={`runner-pane ${resultExpanded ? "runner-pane--fullscreen" : ""} ${
        disableClipboard ? "exam-no-select" : ""
      }`}
      role={resultExpanded ? "dialog" : undefined}
      aria-label={resultExpanded ? "Risultato a schermo intero" : undefined}
      onCopy={(e) => {
        if (!disableClipboard) return;
        e.preventDefault();
        onClipboardBlocked?.();
      }}
      onCut={(e) => {
        if (!disableClipboard) return;
        e.preventDefault();
        onClipboardBlocked?.();
      }}
      onDragStart={(e) => {
        if (disableClipboard) e.preventDefault();
      }}
      onContextMenu={(e) => {
        if (disableClipboard) e.preventDefault();
      }}
    >
      <div className="runner-header">
        <div className="runner-tabs" role="tablist" aria-label="Pannello esecuzione">
          {allTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`runner-tab ${activeTab === tab.id ? "runner-tab--active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="row-gap-xs">
          {resultExpanded && !running && (
            <button
              type="button"
              className="btn btn--primary btn--compact"
              onClick={() => void executeRun()}
            >
              <Play size={13} aria-hidden="true" />
              Riesegui
            </button>
          )}

          {isHtmlPreviewLang && previewSrcDoc !== null && activeTab === "preview" && (
            <div className="runner-viewport-group" role="group" aria-label="Larghezza anteprima">
              <button
                type="button"
                className="runner-vp-btn"
                title="Larghezza completa (100%)"
                aria-label="Anteprima Desktop 100%"
                aria-pressed={previewViewport === "full"}
                onClick={() => setPreviewViewport("full")}
              >
                <Monitor size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="runner-vp-btn"
                title="Tablet (768px)"
                aria-label="Anteprima Tablet 768px"
                aria-pressed={previewViewport === "tablet"}
                onClick={() => setPreviewViewport("tablet")}
              >
                <Tablet size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="runner-vp-btn"
                title="Mobile (390px)"
                aria-label="Anteprima Mobile 390px"
                aria-pressed={previewViewport === "mobile"}
                onClick={() => setPreviewViewport("mobile")}
              >
                <Smartphone size={13} aria-hidden="true" />
              </button>
            </div>
          )}

          {inspectorAvailable && activeTab === "preview" && (
            <>
              <button
                type="button"
                className={`btn btn--compact ${pickerActive ? "btn--primary" : "btn--quiet"}`}
                aria-pressed={pickerActive}
                title="Seleziona un elemento nella pagina per vedere blocchi e stili"
                onClick={handleTogglePicker}
              >
                <MousePointerClick size={13} aria-hidden="true" />
                Ispeziona
              </button>
              <button
                type="button"
                className={`btn btn--compact ${outlinesActive ? "btn--primary" : "btn--quiet"}`}
                aria-pressed={outlinesActive}
                title="Mostra i bordi tratteggiati di tutti i contenitori HTML"
                onClick={handleToggleOutlines}
              >
                <LayoutGrid size={13} aria-hidden="true" />
                Bordi blocchi
              </button>
              <button
                type="button"
                className={`btn btn--compact ${inspectorOpen ? "btn--primary" : "btn--quiet"}`}
                aria-pressed={inspectorOpen}
                title="Apri o chiudi il pannello Elements / Styles / Box Model"
                onClick={handleToggleInspector}
              >
                <Code2 size={13} aria-hidden="true" />
                Ispettore
              </button>
            </>
          )}

          {teacherReviewMode &&
            isHtmlPreviewLang &&
            previewSrcDoc !== null && (
              <label className="runner-js-toggle">
                <input
                  type="checkbox"
                  checked={teacherAllowJs}
                  onChange={(e) => setTeacherAllowJs(e.target.checked)}
                />
                <span>Abilita JS in anteprima</span>
              </label>
            )}

          {result && !running && (
            <span
              className={`chip measured ${
                result.ok ? "chip--ok" : "chip--bad"
              }`}
            >
              {result.timedOut
                ? "Timeout"
                : result.ok
                  ? `Completato · ${result.durationMs} ms`
                  : `Errore · ${result.durationMs} ms`}
            </span>
          )}

          {result && (
            <button
              type="button"
              className="btn btn--quiet btn--compact"
              title={resultExpanded ? "Riduci risultato (Esc)" : "Espandi risultato a schermo intero"}
              onClick={() => setResultExpanded((prev) => !prev)}
            >
              {resultExpanded ? (
                <Minimize2 size={13} aria-hidden="true" />
              ) : (
                <Maximize2 size={13} aria-hidden="true" />
              )}
              {resultExpanded ? "Riduci" : "Espandi"}
            </button>
          )}
        </div>
      </div>

      {running && progress && (
        <div className="runner-progress" role="status" aria-live="polite">
          <div className="runner-progress-row">
            <span className="field-helper">{progress.message}</span>
            {typeof progress.percent === "number" && (
              <span className="field-helper measured">{progress.percent}%</span>
            )}
          </div>
          <div className="runner-progress-track">
            <div
              className={`runner-progress-fill ${
                typeof progress.percent !== "number"
                  ? "runner-progress-fill--indeterminate"
                  : ""
              }`}
              style={
                typeof progress.percent === "number"
                  ? {
                      transform: `scaleX(${Math.max(0.04, Math.min(1, progress.percent / 100))})`,
                    }
                  : undefined
              }
            />
          </div>
        </div>
      )}

      <div className="runner-body">
        {activeTab === "preview" && isHtmlPreviewLang && (
          previewSrcDoc !== null ? (
            <div
              className={`runner-preview-layout ${
                inspectorOpen && inspectorAvailable
                  ? "runner-preview-layout--with-devtools"
                  : ""
              }`}
            >
              <div className="runner-preview-stage">
                {previewHostUrl && allowIframeScripts ? (
                  <iframe
                    ref={iframeRef}
                    key={`${previewRunId}-host`}
                    title="Anteprima isolata"
                    sandbox="allow-scripts"
                    src={previewHostUrl}
                    onLoad={handlePreviewFrameLoad}
                    className={previewFrameClass}
                  />
                ) : (
                  <iframe
                    ref={iframeRef}
                    key={`${previewRunId}-doc`}
                    title="Anteprima isolata"
                    sandbox={allowIframeScripts ? "allow-scripts" : ""}
                    srcDoc={previewSrcDoc}
                    className={previewFrameClass}
                  />
                )}
              </div>

              {inspectorOpen && inspectorAvailable && (
                <DomInspectorPanel
                  tree={domTree}
                  selected={inspectedNode}
                  hoveredNodeId={hoveredNodeId}
                  onHoverNode={(nodeId) => {
                    setHoveredNodeId(nodeId);
                    sendInspectorCmd({ action: "hover-node", nodeId });
                  }}
                  onSelectNode={(nodeId) => {
                    sendInspectorCmd({ action: "select-node", nodeId });
                  }}
                />
              )}
            </div>
          ) : (
            <p className="runner-empty">
              Premi “Esegui” per visualizzare l’anteprima isolata.
            </p>
          )
        )}

        {activeTab === "console" && (
          <div className="runner-console">
            {language === "html_css" ? (
              iframeLogs.length === 0 ? (
                <p className="runner-empty">
                  Nessun messaggio nella console JavaScript.
                </p>
              ) : (
                <div className="runner-log-list">
                  {iframeLogs.map((entry, idx) => (
                    <div
                      key={idx}
                      className={`runner-log-line runner-log-line--${entry.level}`}
                    >
                      <span className="runner-log-level">{entry.level}</span>
                      <span className="runner-log-text">{entry.text}</span>
                    </div>
                  ))}
                </div>
              )
            ) : !result && !running && liveChunks.length === 0 ? (
              <p className="runner-empty">
                Premi “Esegui” (o Ctrl/Cmd+Invio) per compilare ed eseguire il codice.
              </p>
            ) : (
              <div className="runner-terminal">
                {liveChunks.length > 0 ? (
                  <pre className="runner-output-pre">
                    {liveChunks.map((chunk, idx) => (
                      <span
                        key={idx}
                        className={
                          chunk.kind === "stderr"
                            ? "runner-chunk-err"
                            : chunk.kind === "stdin"
                              ? "runner-chunk-stdin"
                              : undefined
                        }
                      >
                        {chunk.text}
                      </span>
                    ))}
                  </pre>
                ) : (
                  <>
                    {result?.stdout && (
                      <pre className="runner-output-pre">{result.stdout}</pre>
                    )}
                  </>
                )}

                {result?.stderr &&
                  !liveChunks
                    .filter((c) => c.kind === "stderr")
                    .map((c) => c.text)
                    .join("")
                    .includes(result.stderr.trim()) && (
                    <pre className="runner-output-pre runner-output-pre--err">
                      {result.stderr}
                    </pre>
                  )}

                {waitingForStdin && running && (
                  <form
                    className="runner-stdin-live-row"
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleSendInteractiveLine();
                    }}
                  >
                    <span className="runner-stdin-prompt measured" aria-hidden="true">
                      &gt;
                    </span>
                    <input
                      ref={stdinInputRef}
                      type="text"
                      className="input runner-stdin-live-input measured"
                      aria-label="Input terminale interattivo"
                      placeholder="Digita input e premi Invio…"
                      value={stdinPromptValue}
                      onChange={(e) => setStdinPromptValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "d" && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          handleSendInteractiveEof();
                        }
                      }}
                    />
                    <button type="submit" className="btn btn--primary btn--compact">
                      Invio
                    </button>
                    <button
                      type="button"
                      className="btn btn--quiet btn--compact"
                      title="Chiudi input (EOF / Ctrl+D)"
                      onClick={handleSendInteractiveEof}
                    >
                      EOF
                    </button>
                  </form>
                )}

                {result && !running && liveChunks.length === 0 && !result.stdout && !result.stderr && (
                  <p className="runner-empty">
                    Programma terminato senza output (codice {result.exitCode}).
                  </p>
                )}
                <div ref={consoleEndRef} />
              </div>
            )}
          </div>
        )}

        {activeTab === "sql" && (
          <div className="runner-sql">
            {!result ? (
              <p className="runner-empty">
                Premi “Esegui” per eseguire le query MySQL sul database dell’esercizio.
              </p>
            ) : (
              <>
                {result.stderr && (
                  <pre className="runner-output-pre runner-output-pre--err">
                    {result.stderr}
                  </pre>
                )}
                {result.sqlNotices && result.sqlNotices.length > 0 && (
                  <div className="runner-notices">
                    {result.sqlNotices.map((n, idx) => (
                      <div key={idx} className="runner-notice">
                        {n.message}
                      </div>
                    ))}
                  </div>
                )}
                {result.sqlTables && result.sqlTables.length > 0 ? (
                  <div className="stack-md">
                    {result.sqlTables.map((tbl, tIdx) => (
                      <div key={tIdx} className="runner-sql-block">
                        <div className="row-between">
                          <code className="runner-sql-stmt">{tbl.statement}</code>
                          <span className="field-helper measured">
                            {tbl.truncated
                              ? `${tbl.rows.length} di ${tbl.totalRows} righe`
                              : `${tbl.totalRows} ${tbl.totalRows === 1 ? "riga" : "righe"}`}
                          </span>
                        </div>
                        <div className="table-scroll">
                          <table className="ledger-table">
                            <thead>
                              <tr>
                                {tbl.columns.map((col, cIdx) => (
                                  <th key={cIdx}>{col}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {tbl.rows.length === 0 ? (
                                <tr>
                                  <td
                                    colSpan={Math.max(1, tbl.columns.length)}
                                    className="field-helper"
                                  >
                                    Nessuna riga restituita.
                                  </td>
                                </tr>
                              ) : (
                                tbl.rows.map((row, rIdx) => (
                                  <tr key={rIdx}>
                                    {row.map((cell, cellIdx) => (
                                      <td key={cellIdx} className="measured">
                                        {cell === null ? (
                                          <span className="runner-null">NULL</span>
                                        ) : (
                                          String(cell)
                                        )}
                                      </td>
                                    ))}
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  !result.stderr &&
                  (!result.sqlNotices || result.sqlNotices.length === 0) && (
                    <p className="runner-empty">Nessuna istruzione SQL eseguita.</p>
                  )
                )}
              </>
            )}
          </div>
        )}

        {activeTab === "params" && language === "php" && (
          <div className="stack-sm">
            <div className="row-between">
              <div className="row-gap-xs">
                <span className="field-label">Metodo HTTP</span>
                <button
                  type="button"
                  className="mode-option btn--compact"
                  aria-pressed={phpMethod === "GET"}
                  onClick={() => setPhpMethod("GET")}
                >
                  GET
                </button>
                <button
                  type="button"
                  className="mode-option btn--compact"
                  aria-pressed={phpMethod === "POST"}
                  onClick={() => setPhpMethod("POST")}
                >
                  POST
                </button>
              </div>
              <button
                type="button"
                className="btn btn--quiet btn--compact"
                onClick={addPhpParam}
              >
                <Plus size={13} aria-hidden="true" />
                Aggiungi parametro
              </button>
            </div>
            {phpParams.length === 0 ? (
              <p className="field-helper">
                Puoi compilare eventuali form HTML direttamente nell’anteprima oppure aggiungere qui parametri manuali per $_GET / $_POST.
              </p>
            ) : (
              <div className="stack-xs">
                {phpParams.map((row) => (
                  <div key={row.id} className="runner-param-row">
                    <input
                      type="text"
                      className="input"
                      placeholder="Nome campo"
                      value={row.key}
                      onChange={(e) => updatePhpParam(row.id, "key", e.target.value)}
                    />
                    <input
                      type="text"
                      className="input"
                      placeholder="Valore"
                      value={row.value}
                      onChange={(e) => updatePhpParam(row.id, "value", e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn--quiet btn--compact icon-btn"
                      aria-label="Rimuovi parametro"
                      onClick={() => removePhpParam(row.id)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {activeTab === "schema" && hasSchemaTab && (
          <div className="stack-xs">
            <div className="row-gap-xs">
              <Database size={14} aria-hidden="true" />
              <span className="field-label">Schema database precaricato</span>
            </div>
            <pre className="runner-output-pre">{setupSql}</pre>
          </div>
        )}
      </div>
    </div>
  ) : undefined;

  return (
    <CodeEditor
      value={value}
      onChange={onChange}
      language={language}
      onLanguageChange={onLanguageChange}
      readOnly={readOnly}
      minHeight={minHeight}
      ariaLabel={ariaLabel}
      placeholder={placeholder}
      resetValue={resetValue}
      enableAutocomplete={enableAutocomplete}
      allowFullscreen={allowFullscreen}
      disableClipboard={disableClipboard}
      onClipboardBlocked={onClipboardBlocked}
      onPasteEvent={onPasteEvent}
      toolbarActions={toolbarActions}
      bottomPane={bottomPane}
      onRunShortcut={canRun ? () => void executeRun() : undefined}
    />
  );
}
