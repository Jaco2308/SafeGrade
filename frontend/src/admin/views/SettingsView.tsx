import { useCallback, useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { check as checkAppUpdate, type Update } from "@tauri-apps/plugin-updater";
import {
  Bot,
  ChevronDown,
  ChevronUp,
  Cloud,
  Cpu,
  Download,
  KeyRound,
  RefreshCw,
  Save,
  Sparkles,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import { api, getErrorMessage } from "../api";
import {
  CODE_LANGUAGE_LABELS,
  type AiImportProfile,
  type AiProviderStatusItem,
  type AppSettings,
  type EnvironmentStatus,
  type ExamSummary,
  type OllamaSetupProgressEvent,
  type RuntimeInstallProgressEvent,
  type RuntimePackId,
  type RuntimePackStatus,
} from "../../shared/types";

type LoadState = "loading" | "ready" | "error";
type AiTab = "api" | "local" | "cli";

const COMPAT_PRESETS: { id: string; label: string; url: string }[] = [
  { id: "colibri", label: "Colibrì (coli locale)", url: "http://127.0.0.1:8080/v1" },
  { id: "lm_studio", label: "LM Studio (locale)", url: "http://127.0.0.1:1234/v1" },
  { id: "llama_cpp", label: "llama.cpp server (locale)", url: "http://127.0.0.1:8080/v1" },
  { id: "openrouter", label: "OpenRouter (HTTPS)", url: "https://openrouter.ai/api/v1" },
  { id: "groq", label: "Groq (HTTPS)", url: "https://api.groq.com/openai/v1" },
  { id: "mistral", label: "Mistral API (HTTPS)", url: "https://api.mistral.ai/v1" },
  { id: "deepseek", label: "DeepSeek API (HTTPS)", url: "https://api.deepseek.com/v1" },
  { id: "custom", label: "Endpoint personalizzato", url: "" },
];

interface SettingsViewProps {
  onThemeSaved: (theme: AppSettings["theme"]) => void;
  onOpenOnboarding?: () => void;
  hasActiveLiveSession?: boolean;
  initialUpdateVersion?: string | null;
  onUpdateVersionDetected?: (version: string | null) => void;
}

export function SettingsView({
  onThemeSaved,
  onOpenOnboarding,
  hasActiveLiveSession = false,
  initialUpdateVersion = null,
  onUpdateVersionDetected,
}: SettingsViewProps) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [profile, setProfile] = useState<AiImportProfile>({
    custom_rules: "",
    bold_means_correct: true,
    prefer_ai_fallback: true,
    example_exam_ids: [],
  });
  const [exams, setExams] = useState<ExamSummary[]>([]);
  const [envStatus, setEnvStatus] = useState<EnvironmentStatus | null>(null);
  const [providers, setProviders] = useState<AiProviderStatusItem[]>([]);
  const [checkingEnv, setCheckingEnv] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileMessage, setProfileMessage] = useState("");
  const [unloadingRam, setUnloadingRam] = useState(false);
  const [ramMessage, setRamMessage] = useState("");
  const [loggingInAgy, setLoggingInAgy] = useState(false);
  const [agyMessage, setAgyMessage] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);

  const [aiTab, setAiTab] = useState<AiTab>("api");
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [providerFeedback, setProviderFeedback] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});
  const [ollamaSetupBusy, setOllamaSetupBusy] = useState(false);
  const [ollamaSetupProg, setOllamaSetupProg] =
    useState<OllamaSetupProgressEvent | null>(null);

  const [runtimePacks, setRuntimePacks] = useState<RuntimePackStatus[]>([]);
  const [packBusyId, setPackBusyId] = useState<RuntimePackId | null>(null);
  const [packProgress, setPackProgress] =
    useState<RuntimeInstallProgressEvent | null>(null);
  const [packMessage, setPackMessage] = useState("");

  const [appVersion, setAppVersion] = useState<string>("");
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [pendingUpdate, setPendingUpdate] = useState<Update | null>(null);
  const [updateMessage, setUpdateMessage] = useState<string>(
    initialUpdateVersion
      ? `È disponibile SafeGrade v${initialUpdateVersion}. Premi “Controlla aggiornamenti” per verificare e installare.`
      : ""
  );
  const [updateProgressPct, setUpdateProgressPct] = useState<number | null>(null);

  useEffect(() => {
    void getVersion()
      .then((v) => setAppVersion(v))
      .catch(() => {});
  }, []);

  async function handleCheckAppUpdate() {
    setCheckingUpdate(true);
    setUpdateMessage("");
    setUpdateProgressPct(null);
    try {
      const update = await checkAppUpdate();
      if (update && update.available) {
        setPendingUpdate(update);
        onUpdateVersionDetected?.(update.version);
        setUpdateMessage(`Nuova versione disponibile: v${update.version}.`);
      } else {
        setPendingUpdate(null);
        onUpdateVersionDetected?.(null);
        setUpdateMessage("SafeGrade è già aggiornato all’ultima versione.");
      }
    } catch (err) {
      setUpdateMessage(`Controllo non riuscito: ${getErrorMessage(err, "rete non raggiungibile.")}`);
    } finally {
      setCheckingUpdate(false);
    }
  }

  async function handleInstallAppUpdate() {
    if (!pendingUpdate || hasActiveLiveSession || installingUpdate) return;
    setInstallingUpdate(true);
    setUpdateProgressPct(0);
    setUpdateMessage("Download e verifica firma Ed25519 in corso…");
    let totalBytes = 0;
    let downloadedBytes = 0;
    try {
      await pendingUpdate.downloadAndInstall((event) => {
        if (event.event === "Started") {
          totalBytes = event.data.contentLength ?? 0;
          downloadedBytes = 0;
        } else if (event.event === "Progress") {
          downloadedBytes += event.data.chunkLength;
          if (totalBytes > 0) {
            setUpdateProgressPct(Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)));
          }
        } else if (event.event === "Finished") {
          setUpdateProgressPct(100);
          setUpdateMessage("Aggiornamento verificato. Riavvio di SafeGrade…");
        }
      });
      await relaunch();
    } catch (err) {
      setUpdateMessage(
        `Installazione aggiornamento non riuscita: ${getErrorMessage(err, "verifica firma o download fallito.")}`
      );
      setInstallingUpdate(false);
    }
  }

  const refreshEnv = useCallback(async () => {
    setCheckingEnv(true);
    try {
      const [status, providerList] = await Promise.all([
        api.checkEnvironmentStatus(),
        api.listAiProvidersStatus(),
      ]);
      setEnvStatus(status);
      setProviders(providerList);
      if (status.ollama_models.length > 0) {
        setSettings((prev) => {
          if (!prev) return prev;
          const installed = status.ollama_models.some(
            (m) => m === prev.ollama_model || m === `${prev.ollama_model}:latest`
          );
          if (installed) return prev;
          const preferred =
            status.ollama_models.find((m) =>
              m.startsWith("safegrade-docente")
            ) || status.ollama_models[0];
          return { ...prev, ollama_model: preferred };
        });
      }
    } catch {
      // Ignore diagnostic errors.
    } finally {
      setCheckingEnv(false);
    }
  }, []);

  const load = useCallback(async () => {
    setLoadState("loading");
    setErrorMessage("");
    try {
      const [current, loadedProfile, loadedExams, loadedPacks] =
        await Promise.all([
          api.getSettings(),
          api.getAiImportProfile(),
          api.listExams(),
          api.listRuntimePacksStatus().catch(() => [] as RuntimePackStatus[]),
        ]);
      setSettings(current);
      setProfile(loadedProfile);
      setExams(loadedExams);
      setRuntimePacks(loadedPacks);
      setLoadState("ready");
      void refreshEnv();
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile caricare le impostazioni.")
      );
      setLoadState("error");
    }
  }, [refreshEnv]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let unRuntime: (() => void) | undefined;
    let unOllama: (() => void) | undefined;
    let disposed = false;

    void listen<RuntimeInstallProgressEvent>("runtime-install-progress", (ev) => {
      if (!disposed) setPackProgress(ev.payload);
    })
      .then((fn) => {
        if (disposed) fn();
        else unRuntime = fn;
      })
      .catch(() => {});

    void listen<OllamaSetupProgressEvent>("ollama-setup-progress", (ev) => {
      if (!disposed) setOllamaSetupProg(ev.payload);
    })
      .then((fn) => {
        if (disposed) fn();
        else unOllama = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      if (unRuntime) unRuntime();
      if (unOllama) unOllama();
    };
  }, []);

  function findProvider(id: string): AiProviderStatusItem | undefined {
    return providers.find((p) => p.id === id);
  }

  async function persistSettingsPatch(patch: Partial<AppSettings>) {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    try {
      const updated = await api.updateSettings(next);
      setSettings(updated);
      onThemeSaved(updated.theme);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Salvataggio impostazioni non riuscito.")
      );
    }
  }

  async function handleSaveApiKey(providerId: string) {
    const raw = (keyDrafts[providerId] ?? "").trim();
    if (!raw) return;
    setBusyProviderId(providerId);
    setProviderFeedback((prev) => {
      const copy = { ...prev };
      delete copy[providerId];
      return copy;
    });
    try {
      const st = await api.saveAiApiKey(providerId, raw);
      setKeyDrafts((prev) => ({ ...prev, [providerId]: "" }));
      setProviderFeedback((prev) => ({
        ...prev,
        [providerId]: {
          ok: true,
          text: `Chiave salvata nel Portachiavi OS (${st.hint ?? "••••"}).`,
        },
      }));
      await refreshEnv();
    } catch (err) {
      setProviderFeedback((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          text: getErrorMessage(err, "Salvataggio chiave API non riuscito."),
        },
      }));
    } finally {
      setBusyProviderId(null);
    }
  }

  async function handleDeleteApiKey(providerId: string) {
    setBusyProviderId(providerId);
    try {
      await api.deleteAiApiKey(providerId);
      setProviderFeedback((prev) => ({
        ...prev,
        [providerId]: { ok: true, text: "Chiave rimossa dal Portachiavi OS." },
      }));
      await refreshEnv();
    } catch (err) {
      setProviderFeedback((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          text: getErrorMessage(err, "Rimozione chiave API non riuscita."),
        },
      }));
    } finally {
      setBusyProviderId(null);
    }
  }

  async function handleTestProvider(providerId: string) {
    if (settings) {
      try {
        await api.updateSettings(settings);
      } catch (err) {
        setProviderFeedback((prev) => ({
          ...prev,
          [providerId]: {
            ok: false,
            text: getErrorMessage(err, "Impostazioni non valide."),
          },
        }));
        return;
      }
    }
    setBusyProviderId(providerId);
    try {
      const res = await api.testAiProvider(providerId);
      setProviderFeedback((prev) => ({
        ...prev,
        [providerId]: {
          ok: res.ok,
          text: `${res.message} (${res.latency_ms} ms)`,
        },
      }));
      if (providerId === "openai_compat" && res.models.length > 0 && settings) {
        if (!settings.openai_compat_model.trim()) {
          await persistSettingsPatch({ openai_compat_model: res.models[0] });
        }
      }
      await refreshEnv();
    } catch (err) {
      setProviderFeedback((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          text: getErrorMessage(err, "Test connessione non riuscito."),
        },
      }));
    } finally {
      setBusyProviderId(null);
    }
  }

  async function handleSetupOllama(tier: "light" | "balanced") {
    setOllamaSetupBusy(true);
    setOllamaSetupProg(null);
    setProviderFeedback((prev) => {
      const copy = { ...prev };
      delete copy.ollama;
      return copy;
    });
    try {
      const createdModel = await api.setupOllamaProfile(tier);
      setSettings((prev) =>
        prev ? { ...prev, ollama_model: createdModel } : prev
      );
      setProviderFeedback((prev) => ({
        ...prev,
        ollama: {
          ok: true,
          text: `Profilo ${createdModel} installato e pronto all’uso.`,
        },
      }));
      await refreshEnv();
    } catch (err) {
      setProviderFeedback((prev) => ({
        ...prev,
        ollama: {
          ok: false,
          text: getErrorMessage(
            err,
            "Configurazione Ollama non riuscita. Verifica che Ollama sia installato."
          ),
        },
      }));
    } finally {
      setOllamaSetupBusy(false);
      setOllamaSetupProg(null);
    }
  }

  async function refreshRuntimePacks() {
    try {
      const packs = await api.listRuntimePacksStatus();
      setRuntimePacks(packs);
    } catch {
      // ignore
    }
  }

  async function handleInstallPack(packId: RuntimePackId) {
    setPackBusyId(packId);
    setPackProgress(null);
    setPackMessage("");
    setErrorMessage("");
    try {
      await api.installRuntimePack(packId);
      await refreshRuntimePacks();
      setPackMessage("Pacchetto compilatore installato e verificato (SHA-256).");
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Installazione pacchetto compilatore non riuscita.")
      );
    } finally {
      setPackBusyId(null);
      setPackProgress(null);
    }
  }

  async function handleRemovePack(packId: RuntimePackId) {
    setPackBusyId(packId);
    setPackMessage("");
    setErrorMessage("");
    try {
      await api.removeRuntimePack(packId);
      await refreshRuntimePacks();
      setPackMessage("Pacchetto opzionale rimosso dal disco.");
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Rimozione pacchetto compilatore non riuscita.")
      );
    } finally {
      setPackBusyId(null);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!settings) return;
    setSaving(true);
    setSaveMessage("");
    setErrorMessage("");
    try {
      const updated = await api.updateSettings(settings);
      setSettings(updated);
      onThemeSaved(updated.theme);
      setSaveMessage("Impostazioni salvate nel database locale.");
      void refreshEnv();
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Salvataggio impostazioni non riuscito.")
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveProfile() {
    setSavingProfile(true);
    setProfileMessage("");
    setErrorMessage("");
    try {
      const saved = await api.saveAiImportProfile(profile);
      setProfile(saved);
      setProfileMessage("Profilo di riconoscimento salvato.");
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Salvataggio profilo AI non riuscito.")
      );
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleExportTrainingJsonl() {
    setProfileMessage("");
    setErrorMessage("");
    try {
      const target = await save({
        title: "Esporta dataset di addestramento LoRA (.jsonl)",
        defaultPath: "safegrade_training.jsonl",
        filters: [{ name: "JSON Lines", extensions: ["jsonl"] }],
      });
      if (!target) return;
      const count = await api.exportAiTrainingDataset([], target);
      setProfileMessage(
        `Esportati ${count} esempi nel dataset LoRA per ai/train_lora_mlx.py.`
      );
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Esportazione dataset LoRA non riuscita.")
      );
    }
  }

  async function handleUnloadRam() {
    setUnloadingRam(true);
    setRamMessage("");
    setErrorMessage("");
    try {
      const unloaded = await api.unloadOllamaModels();
      setRamMessage(
        unloaded > 0
          ? "Ollama spento e RAM GPU liberata."
          : "Nessun modello attualmente caricato in RAM."
      );
      await refreshEnv();
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile scaricare il modello dalla RAM.")
      );
    } finally {
      setUnloadingRam(false);
    }
  }

  async function handleAgyLogin() {
    setLoggingInAgy(true);
    setAgyMessage("");
    setErrorMessage("");
    try {
      const account = await api.launchAgyLogin();
      setAgyMessage(`Accesso completato: ${account}`);
      await refreshEnv();
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Login Antigravity non completato.")
      );
    } finally {
      setLoggingInAgy(false);
    }
  }

  function toggleExampleExam(examId: string) {
    setProfile((prev) => {
      const exists = prev.example_exam_ids.includes(examId);
      if (exists) {
        return {
          ...prev,
          example_exam_ids: prev.example_exam_ids.filter((id) => id !== examId),
        };
      }
      if (prev.example_exam_ids.length >= 2) {
        return {
          ...prev,
          example_exam_ids: [prev.example_exam_ids[1], examId],
        };
      }
      return {
        ...prev,
        example_exam_ids: [...prev.example_exam_ids, examId],
      };
    });
  }

  const cloudApiConfigs: {
    id: "gemini_api" | "openai_api" | "anthropic_api";
    label: string;
    helper: string;
    modelKey: "gemini_api_model" | "openai_api_model" | "anthropic_api_model";
  }[] = [
    {
      id: "gemini_api",
      label: "Google Gemini API",
      helper: "Chiave da Google AI Studio (aistudio.google.com).",
      modelKey: "gemini_api_model",
    },
    {
      id: "openai_api",
      label: "OpenAI API",
      helper: "Chiave da platform.openai.com.",
      modelKey: "openai_api_model",
    },
    {
      id: "anthropic_api",
      label: "Anthropic Claude API",
      helper: "Chiave da console.anthropic.com.",
      modelKey: "anthropic_api_model",
    },
  ];

  const externalCliConfigs: {
    id: "claude_cli" | "codex_cli" | "gemini_cli";
    label: string;
    cmdHint: string;
    modelKey: "claude_cli_model" | "codex_cli_model" | "gemini_cli_model";
  }[] = [
    {
      id: "claude_cli",
      label: "Claude Code CLI (claude)",
      cmdHint: "Sandbox --bare con tool disabilitati (--disallowedTools *).",
      modelKey: "claude_cli_model",
    },
    {
      id: "codex_cli",
      label: "OpenAI Codex CLI (codex)",
      cmdHint: "Sandbox read-only senza rete in directory temporanea isolata.",
      modelKey: "codex_cli_model",
    },
    {
      id: "gemini_cli",
      label: "Gemini CLI (gemini)",
      cmdHint: "Policy TOML deny-all su tutti gli strumenti locali.",
      modelKey: "gemini_cli_model",
    },
  ];

  const compatStatus = findProvider("openai_compat");

  return (
    <section aria-labelledby="settings-heading" className="stack-lg">
      <div className="view-header">
        <div className="view-heading-group">
          <h1 id="settings-heading">Impostazioni</h1>
          <p className="view-subtitle">
            Motori AI (API Cloud, Ollama locale, OpenAI-compatibile e CLI), compilatori WebAssembly e rete d’aula.
          </p>
        </div>
        {onOpenOnboarding && (
          <div className="view-actions">
            <button
              type="button"
              className="btn"
              onClick={onOpenOnboarding}
            >
              <Sparkles size={15} aria-hidden="true" />
              Guida iniziale
            </button>
          </div>
        )}
      </div>

      {loadState === "loading" && (
        <div
          className="skeleton-stack"
          aria-busy="true"
          aria-label="Caricamento impostazioni"
        >
          <div className="skeleton-line skeleton-line--short" />
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      )}

      {loadState === "error" && (
        <div className="state-panel state-panel--error" role="alert">
          <h2>Impossibile caricare le impostazioni</h2>
          <p>{errorMessage}</p>
          <button type="button" className="btn" onClick={() => void load()}>
            Riprova
          </button>
        </div>
      )}

      {loadState === "ready" && settings && (
        <div className="stack-lg">
          <form
            className="panel-surface stack-md"
            onSubmit={(e) => void handleSubmit(e)}
          >
            <div className="form-grid">
              <div className="field">
                <label className="field-label" htmlFor="setting-theme">
                  Tema interfaccia
                </label>
                <select
                  id="setting-theme"
                  className="select"
                  value={settings.theme}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      theme: e.target.value as AppSettings["theme"],
                    })
                  }
                >
                  <option value="system">Sistema (automatico)</option>
                  <option value="dark">Scuro (Console graphite)</option>
                  <option value="light">Chiaro (Console paper)</option>
                </select>
                <span className="field-helper">
                  Applicato subito alla conferma.
                </span>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="setting-ai-provider">
                  Motore AI predefinito
                </label>
                <select
                  id="setting-ai-provider"
                  className="select"
                  value={settings.ai_provider}
                  onChange={(e) =>
                    setSettings({ ...settings, ai_provider: e.target.value })
                  }
                >
                  <option value="auto">Automatico (primo pronto)</option>
                  <option value="gemini_api">Google Gemini API</option>
                  <option value="openai_api">OpenAI API</option>
                  <option value="anthropic_api">Anthropic Claude API</option>
                  <option value="ollama">Ollama locale (safegrade-docente)</option>
                  <option value="openai_compat">
                    OpenAI-Compatibile (Colibrì / LM Studio)
                  </option>
                  <option value="agy">Antigravity CLI (agy)</option>
                  <option value="claude_cli">Claude Code CLI</option>
                  <option value="codex_cli">OpenAI Codex CLI</option>
                  <option value="gemini_cli">Gemini CLI</option>
                </select>
                <span className="field-helper">
                  Puoi comunque cambiarlo al volo prima di generare o correggere.
                </span>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="setting-tunnel-provider">
                  Provider tunnel HTTPS predefinito
                </label>
                <select
                  id="setting-tunnel-provider"
                  className="select"
                  value={settings.tunnel_provider || "auto"}
                  onChange={(e) =>
                    setSettings({ ...settings, tunnel_provider: e.target.value })
                  }
                >
                  <option value="auto">
                    Automatico (Cloudflare → Tunnelmole → localhost.run)
                  </option>
                  <option value="cloudflare">
                    Cloudflare (trycloudflare.com)
                  </option>
                  <option value="tunnelmole">
                    Tunnelmole (tunnelmole.net)
                  </option>
                  <option value="localhost_run">
                    localhost.run (lhr.life)
                  </option>
                </select>
                <span className="field-helper">
                  Tutti e 3 sono gratuiti e senza account; in Automatico il cambio è trasparente in caso di disservizi.
                </span>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="setting-threshold">
                  Soglia sufficienza predefinita (%)
                </label>
                <input
                  id="setting-threshold"
                  type="text"
                  inputMode="decimal"
                  className="input measured"
                  value={settings.default_pass_threshold}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      default_pass_threshold: e.target.value,
                    })
                  }
                />
                <span className="field-helper">Valore tipico: 60</span>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="setting-rounding">
                  Arrotondamento voto predefinito
                </label>
                <input
                  id="setting-rounding"
                  type="text"
                  inputMode="decimal"
                  className="input measured"
                  value={settings.default_rounding}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      default_rounding: e.target.value,
                    })
                  }
                />
                <span className="field-helper">Valore tipico: 0.25</span>
              </div>
            </div>

            <div className="disclosure-section">
              <div className="disclosure-bar">
                <div className="row-gap-xs">
                  <button
                    type="button"
                    className="disclosure-trigger"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                  >
                    {advancedOpen ? (
                      <ChevronUp size={16} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={16} aria-hidden="true" />
                    )}
                    <span>Rete e percorsi avanzati</span>
                  </button>
                  <span className="disclosure-hint">
                    {advancedOpen ? "Nascondi" : "Mostra avanzate"}
                  </span>
                </div>
              </div>

              {advancedOpen && (
                <>
                <div className="form-grid">
                  <div className="field">
                    <label className="field-label" htmlFor="setting-port">
                      Porta server HTTP studente
                    </label>
                    <input
                      id="setting-port"
                      type="text"
                      inputMode="numeric"
                      className="input measured"
                      value={settings.server_port}
                      onChange={(e) =>
                        setSettings({ ...settings, server_port: e.target.value })
                      }
                    />
                    <span className="field-helper">Predefinita: 3847</span>
                  </div>

                  <div className="field">
                    <label
                      className="field-label"
                      htmlFor="setting-cloudflared-protocol"
                    >
                      Protocollo cloudflared
                    </label>
                    <select
                      id="setting-cloudflared-protocol"
                      className="select"
                      value={settings.cloudflared_protocol}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          cloudflared_protocol: e.target.value,
                        })
                      }
                    >
                      <option value="http2">
                        http2 (consigliato su reti scolastiche)
                      </option>
                      <option value="auto">auto</option>
                      <option value="quic">quic</option>
                    </select>
                  </div>

                  <div className="field">
                    <label
                      className="field-label"
                      htmlFor="setting-cloudflared-path"
                    >
                      Percorso cloudflared personalizzato
                    </label>
                    <input
                      id="setting-cloudflared-path"
                      type="text"
                      className="input"
                      value={settings.cloudflared_path}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          cloudflared_path: e.target.value,
                        })
                      }
                      placeholder="Predefinito: binario integrato in SafeGrade"
                    />
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="setting-ollama-url">
                      Endpoint Ollama locale
                    </label>
                    <input
                      id="setting-ollama-url"
                      type="url"
                      className="input"
                      value={settings.ollama_url}
                      onChange={(e) =>
                        setSettings({ ...settings, ollama_url: e.target.value })
                      }
                    />
                  </div>

                  <div className="field">
                    <label
                      className="field-label"
                      htmlFor="setting-ollama-timeout"
                    >
                      Timeout Ollama (secondi)
                    </label>
                    <input
                      id="setting-ollama-timeout"
                      type="text"
                      inputMode="numeric"
                      className="input measured"
                      value={settings.ollama_timeout_secs}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          ollama_timeout_secs: e.target.value,
                        })
                      }
                    />
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="setting-agy-path">
                      Percorso CLI agy
                    </label>
                    <input
                      id="setting-agy-path"
                      type="text"
                      className="input"
                      value={settings.agy_path}
                      onChange={(e) =>
                        setSettings({ ...settings, agy_path: e.target.value })
                      }
                      placeholder="Rilevamento automatico"
                    />
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="setting-claude-path">
                      Percorso CLI claude
                    </label>
                    <input
                      id="setting-claude-path"
                      type="text"
                      className="input"
                      value={settings.claude_cli_path}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          claude_cli_path: e.target.value,
                        })
                      }
                      placeholder="Rilevamento automatico"
                    />
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="setting-codex-path">
                      Percorso CLI codex
                    </label>
                    <input
                      id="setting-codex-path"
                      type="text"
                      className="input"
                      value={settings.codex_cli_path}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          codex_cli_path: e.target.value,
                        })
                      }
                      placeholder="Rilevamento automatico"
                    />
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="setting-gemini-path">
                      Percorso CLI gemini
                    </label>
                    <input
                      id="setting-gemini-path"
                      type="text"
                      className="input"
                      value={settings.gemini_cli_path}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          gemini_cli_path: e.target.value,
                        })
                      }
                      placeholder="Rilevamento automatico"
                    />
                  </div>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={Boolean(settings.backup_to_documents)}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        backup_to_documents: e.target.checked,
                      })
                    }
                  />
                  <span>
                    Salva copia JSON aggiuntiva anche in Documenti/SafeGrade (disattivo di default per evitare sync cloud su iCloud/OneDrive; il backup locale cifrato dai permessi OS resta sempre attivo nella cartella dati dell’app)
                  </span>
                </label>
                </>
              )}
            </div>

            <div className="modal-actions">
              {saveMessage && (
                <span className="chip chip--ok" role="status">
                  {saveMessage}
                </span>
              )}
              {errorMessage && (
                <span className="chip chip--bad" role="alert">
                  {errorMessage}
                </span>
              )}
              <button
                type="submit"
                className={`btn btn--primary ${saving ? "is-loading" : ""}`}
                disabled={saving}
              >
                <Save size={16} aria-hidden="true" />
                Salva impostazioni
              </button>
            </div>
          </form>

          <div className="panel-surface stack-md">
            <div className="row-between">
              <div>
                <h2>Motori AI</h2>
                <p className="view-subtitle">
                  Collega uno o più provider a tua scelta. Le chiavi API sono custodite nel Portachiavi OS; nessun nome o PIN studente viene mai inviato al cloud.
                </p>
              </div>
              <button
                type="button"
                className={`btn btn--compact ${checkingEnv ? "is-loading" : ""}`}
                disabled={checkingEnv}
                onClick={() => void refreshEnv()}
              >
                <RefreshCw size={15} aria-hidden="true" />
                Ricontrolla
              </button>
            </div>

            <div className="tab-strip" role="tablist" aria-label="Categoria motori AI">
              <button
                type="button"
                role="tab"
                className="tab-btn"
                aria-selected={aiTab === "api"}
                onClick={() => setAiTab("api")}
              >
                <Cloud size={14} aria-hidden="true" />
                API Cloud
              </button>
              <button
                type="button"
                role="tab"
                className="tab-btn"
                aria-selected={aiTab === "local"}
                onClick={() => setAiTab("local")}
              >
                <Cpu size={14} aria-hidden="true" />
                Locale e Open-Source
              </button>
              <button
                type="button"
                role="tab"
                className="tab-btn"
                aria-selected={aiTab === "cli"}
                onClick={() => setAiTab("cli")}
              >
                <Terminal size={14} aria-hidden="true" />
                CLI rilevate
              </button>
            </div>

            {aiTab === "api" && (
              <div className="stack-sm">
                {cloudApiConfigs.map((cfg) => {
                  const status = findProvider(cfg.id);
                  const fb = providerFeedback[cfg.id];
                  const isBusy = busyProviderId === cfg.id;
                  const models = status?.available_models ?? [];
                  return (
                    <div key={cfg.id} className="panel-inset stack-sm">
                      <div className="row-between">
                        <div>
                          <strong>{cfg.label}</strong>
                          <p className="field-helper">{cfg.helper}</p>
                        </div>
                        <span
                          className={`chip ${status?.configured ? "chip--ok" : "chip--cool"}`}
                        >
                          {status?.configured
                            ? `Configurata (${status.key_hint ?? "••••"})`
                            : "Non configurata"}
                        </span>
                      </div>

                      <div className="form-grid">
                        <div className="field">
                          <label
                            className="field-label"
                            htmlFor={`key-${cfg.id}`}
                          >
                            Chiave API (Portachiavi OS)
                          </label>
                          <div className="row-gap-xs">
                            <input
                              id={`key-${cfg.id}`}
                              type="password"
                              className="input field--grow"
                              autoComplete="off"
                              placeholder={
                                status?.configured
                                  ? "Inserisci nuova chiave per sostituirla…"
                                  : "Incolla chiave API…"
                              }
                              value={keyDrafts[cfg.id] ?? ""}
                              onChange={(e) =>
                                setKeyDrafts((prev) => ({
                                  ...prev,
                                  [cfg.id]: e.target.value,
                                }))
                              }
                            />
                            <button
                              type="button"
                              className={`btn btn--primary btn--compact ${isBusy ? "is-loading" : ""}`}
                              disabled={
                                isBusy || !(keyDrafts[cfg.id] ?? "").trim()
                              }
                              onClick={() => void handleSaveApiKey(cfg.id)}
                            >
                              <KeyRound size={14} aria-hidden="true" />
                              Salva chiave
                            </button>
                          </div>
                        </div>

                        <div className="field">
                          <label
                            className="field-label"
                            htmlFor={`model-${cfg.id}`}
                          >
                            Modello predefinito
                          </label>
                          <select
                            id={`model-${cfg.id}`}
                            className="select"
                            value={settings[cfg.modelKey]}
                            onChange={(e) =>
                              void persistSettingsPatch({
                                [cfg.modelKey]: e.target.value,
                              })
                            }
                          >
                            {!models.includes(settings[cfg.modelKey]) && (
                              <option value={settings[cfg.modelKey]}>
                                {settings[cfg.modelKey]}
                              </option>
                            )}
                            {models.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="row-between">
                        <div className="row-gap-xs">
                          <button
                            type="button"
                            className={`btn btn--compact ${isBusy ? "is-loading" : ""}`}
                            disabled={isBusy || !status?.configured}
                            onClick={() => void handleTestProvider(cfg.id)}
                          >
                            Testa connessione
                          </button>
                          {status?.configured && (
                            <button
                              type="button"
                              className="btn btn--quiet btn--compact"
                              disabled={isBusy}
                              onClick={() => void handleDeleteApiKey(cfg.id)}
                            >
                              <Trash2 size={14} aria-hidden="true" />
                              Rimuovi chiave
                            </button>
                          )}
                        </div>
                        {fb && (
                          <span
                            className={`chip ${fb.ok ? "chip--ok" : "chip--bad"}`}
                            role="status"
                          >
                            {fb.text}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {aiTab === "local" && (
              <div className="stack-sm">
                <div className="panel-inset stack-sm">
                  <div className="row-between">
                    <div>
                      <strong>Ollama locale ({settings.ollama_url})</strong>
                      <p className="field-helper">
                        {envStatus?.ollama_reachable
                          ? `${envStatus.ollama_models.length} modelli attivi (si spegne alla chiusura dell’app)`
                          : envStatus?.ollama_installed
                            ? `Standby (0 MB RAM) · ${envStatus.ollama_models.length} modelli pronti all’avvio on-demand`
                            : "Installa Ollama (ollama.com) per usare modelli 100% offline."}
                      </p>
                    </div>
                    <div className="row-gap-xs">
                      {envStatus?.ollama_reachable && (
                        <button
                          type="button"
                          className={`btn btn--compact ${unloadingRam ? "is-loading" : ""}`}
                          disabled={unloadingRam}
                          onClick={() => void handleUnloadRam()}
                        >
                          Spegni e libera RAM
                        </button>
                      )}
                      <span
                        className={`chip ${
                          envStatus?.ollama_reachable
                            ? "chip--ok"
                            : envStatus?.ollama_installed
                              ? "chip--cool"
                              : "chip--bad"
                        }`}
                      >
                        {envStatus?.ollama_reachable
                          ? "Attivo"
                          : envStatus?.ollama_installed
                            ? "Standby (0 MB)"
                            : "Non installato"}
                      </span>
                    </div>
                  </div>

                  <div className="form-grid">
                    <div className="field">
                      <label
                        className="field-label"
                        htmlFor="setting-ollama-model"
                      >
                        Modello Ollama attivo
                      </label>
                      {envStatus && envStatus.ollama_models.length > 0 ? (
                        <select
                          id="setting-ollama-model"
                          className="select"
                          value={settings.ollama_model}
                          onChange={(e) =>
                            void persistSettingsPatch({
                              ollama_model: e.target.value,
                            })
                          }
                        >
                          {!envStatus.ollama_models.includes(
                            settings.ollama_model
                          ) && (
                            <option value={settings.ollama_model}>
                              {settings.ollama_model} (non installato)
                            </option>
                          )}
                          {envStatus.ollama_models.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id="setting-ollama-model"
                          type="text"
                          className="input"
                          value={settings.ollama_model}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              ollama_model: e.target.value,
                            })
                          }
                        />
                      )}
                    </div>

                    <div className="field">
                      <span className="field-label">
                        Configurazione 1-clic safegrade-docente
                      </span>
                      <div className="row-gap-xs">
                        <button
                          type="button"
                          className={`btn btn--compact ${ollamaSetupBusy ? "is-loading" : ""}`}
                          disabled={
                            ollamaSetupBusy || !envStatus?.ollama_installed
                          }
                          onClick={() => void handleSetupOllama("light")}
                        >
                          <Download size={14} aria-hidden="true" />
                          gemma4:e4b (8 GB)
                        </button>
                        <button
                          type="button"
                          className={`btn btn--compact ${ollamaSetupBusy ? "is-loading" : ""}`}
                          disabled={
                            ollamaSetupBusy || !envStatus?.ollama_installed
                          }
                          onClick={() => void handleSetupOllama("balanced")}
                        >
                          <Download size={14} aria-hidden="true" />
                          gemma4:12b (16 GB)
                        </button>
                        {ollamaSetupBusy && (
                          <button
                            type="button"
                            className="btn btn--danger btn--compact"
                            onClick={() => void api.cancelOllamaSetup()}
                          >
                            <Square size={13} aria-hidden="true" />
                            Annulla
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {ollamaSetupBusy && ollamaSetupProg && (
                    <p className="field-helper measured" role="status">
                      {ollamaSetupProg.message}
                      {typeof ollamaSetupProg.percent === "number"
                        ? ` (${ollamaSetupProg.percent}%)`
                        : ""}
                    </p>
                  )}
                  {ramMessage && (
                    <p className="field-helper" role="status">
                      {ramMessage}
                    </p>
                  )}
                  {providerFeedback.ollama && (
                    <span
                      className={`chip ${providerFeedback.ollama.ok ? "chip--ok" : "chip--bad"}`}
                      role="status"
                    >
                      {providerFeedback.ollama.text}
                    </span>
                  )}
                </div>

                <div className="panel-inset stack-sm">
                  <div className="row-between">
                    <div>
                      <strong>
                        Endpoint OpenAI-Compatibile (Colibrì / LM Studio / altri)
                      </strong>
                      <p className="field-helper">
                        Compatibile con server locali open-source (`coli`, LM Studio, `llama.cpp`) e gateway HTTPS (OpenRouter, Groq, Mistral, DeepSeek).
                      </p>
                    </div>
                    <span
                      className={`chip ${compatStatus?.ready ? "chip--ok" : "chip--cool"}`}
                    >
                      {compatStatus?.ready ? "Pronto" : "Opzionale"}
                    </span>
                  </div>

                  <div className="form-grid">
                    <div className="field">
                      <label
                        className="field-label"
                        htmlFor="setting-compat-preset"
                      >
                        Preset rapido
                      </label>
                      <select
                        id="setting-compat-preset"
                        className="select"
                        value={settings.openai_compat_preset}
                        onChange={(e) => {
                          const presetId = e.target.value;
                          const preset = COMPAT_PRESETS.find(
                            (p) => p.id === presetId
                          );
                          const patch: Partial<AppSettings> = {
                            openai_compat_preset: presetId,
                          };
                          if (preset && preset.url) {
                            patch.openai_compat_url = preset.url;
                          }
                          setSettings({ ...settings, ...patch });
                        }}
                      >
                        {COMPAT_PRESETS.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="field">
                      <label
                        className="field-label"
                        htmlFor="setting-compat-url"
                      >
                        URL Base (/v1)
                      </label>
                      <input
                        id="setting-compat-url"
                        type="url"
                        className="input"
                        value={settings.openai_compat_url}
                        placeholder="http://127.0.0.1:8080/v1"
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            openai_compat_url: e.target.value,
                          })
                        }
                      />
                    </div>

                    <div className="field">
                      <label
                        className="field-label"
                        htmlFor="setting-compat-model"
                      >
                        Modello
                      </label>
                      <input
                        id="setting-compat-model"
                        type="text"
                        className="input"
                        value={settings.openai_compat_model}
                        placeholder="Es. gemma-3-12b oppure meta-llama/llama-3.3-70b"
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            openai_compat_model: e.target.value,
                          })
                        }
                      />
                    </div>

                    <div className="field">
                      <label
                        className="field-label"
                        htmlFor="key-openai_compat"
                      >
                        Chiave API (opzionale su localhost)
                      </label>
                      <div className="row-gap-xs">
                        <input
                          id="key-openai_compat"
                          type="password"
                          className="input field--grow"
                          autoComplete="off"
                          placeholder={
                            compatStatus?.key_hint
                              ? `Configurata (${compatStatus.key_hint})`
                              : "Opzionale per server locali"
                          }
                          value={keyDrafts.openai_compat ?? ""}
                          onChange={(e) =>
                            setKeyDrafts((prev) => ({
                              ...prev,
                              openai_compat: e.target.value,
                            }))
                          }
                        />
                        <button
                          type="button"
                          className="btn btn--compact"
                          disabled={
                            busyProviderId === "openai_compat" ||
                            !(keyDrafts.openai_compat ?? "").trim()
                          }
                          onClick={() => void handleSaveApiKey("openai_compat")}
                        >
                          Salva
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="row-between">
                    <div className="row-gap-xs">
                      <button
                        type="button"
                        className={`btn btn--compact ${
                          busyProviderId === "openai_compat" ? "is-loading" : ""
                        }`}
                        disabled={busyProviderId === "openai_compat"}
                        onClick={() => void handleTestProvider("openai_compat")}
                      >
                        Salva e testa
                      </button>
                      {compatStatus?.key_hint && (
                        <button
                          type="button"
                          className="btn btn--quiet btn--compact"
                          onClick={() =>
                            void handleDeleteApiKey("openai_compat")
                          }
                        >
                          Rimuovi chiave
                        </button>
                      )}
                    </div>
                    {providerFeedback.openai_compat && (
                      <span
                        className={`chip ${
                          providerFeedback.openai_compat.ok
                            ? "chip--ok"
                            : "chip--bad"
                        }`}
                        role="status"
                      >
                        {providerFeedback.openai_compat.text}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {aiTab === "cli" && (
              <div className="stack-sm">
                <div className="panel-inset stack-sm">
                  <div className="row-between">
                    <div>
                      <strong>Antigravity CLI (agy)</strong>
                      <p className="field-helper">
                        {envStatus?.agy_authenticated
                          ? `${envStatus.agy_account || "Account Google"} · ${envStatus.agy_models.length} modelli disponibili`
                          : envStatus?.agy_error ||
                            "Non installata. Richiede antigravity-cli con login Google."}
                      </p>
                    </div>
                    <div className="row-gap-xs">
                      {envStatus?.agy_found && !envStatus.agy_authenticated && (
                        <button
                          type="button"
                          className={`btn btn--compact btn--primary ${loggingInAgy ? "is-loading" : ""}`}
                          disabled={loggingInAgy}
                          onClick={() => void handleAgyLogin()}
                        >
                          Accedi con Google
                        </button>
                      )}
                      <span
                        className={`chip ${
                          envStatus?.agy_authenticated
                            ? "chip--ok"
                            : envStatus?.agy_found
                              ? "chip--accent"
                              : "chip--cool"
                        }`}
                      >
                        {envStatus?.agy_authenticated
                          ? "Connesso"
                          : envStatus?.agy_found
                            ? "Login richiesto"
                            : "Non installata"}
                      </span>
                    </div>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="setting-agy-model">
                      Modello Antigravity
                    </label>
                    {envStatus && envStatus.agy_models.length > 0 ? (
                      <select
                        id="setting-agy-model"
                        className="select"
                        value={settings.agy_model}
                        onChange={(e) =>
                          void persistSettingsPatch({ agy_model: e.target.value })
                        }
                      >
                        {!envStatus.agy_models.includes(settings.agy_model) && (
                          <option value={settings.agy_model}>
                            {settings.agy_model}
                          </option>
                        )}
                        {envStatus.agy_models.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="setting-agy-model"
                        type="text"
                        className="input"
                        value={settings.agy_model}
                        onChange={(e) =>
                          setSettings({ ...settings, agy_model: e.target.value })
                        }
                      />
                    )}
                  </div>
                  {agyMessage && (
                    <p className="field-helper" role="status">
                      {agyMessage}
                    </p>
                  )}
                </div>

                {externalCliConfigs.map((cli) => {
                  const status = findProvider(cli.id);
                  const fb = providerFeedback[cli.id];
                  const isBusy = busyProviderId === cli.id;
                  const models = status?.available_models ?? [];
                  return (
                    <div key={cli.id} className="panel-inset stack-sm">
                      <div className="row-between">
                        <div>
                          <strong>{cli.label}</strong>
                          <p className="field-helper">
                            {status?.ready
                              ? `${status.detail ?? "Pronta"} · ${cli.cmdHint}`
                              : status?.error || cli.cmdHint}
                          </p>
                        </div>
                        <span
                          className={`chip ${status?.ready ? "chip--ok" : "chip--cool"}`}
                        >
                          {status?.ready
                            ? "Pronta"
                            : status?.configured
                              ? "Errore"
                              : "Non installata"}
                        </span>
                      </div>

                      <div className="inline-form-row">
                        <div className="field field--grow">
                          <label
                            className="field-label"
                            htmlFor={`cli-model-${cli.id}`}
                          >
                            Modello
                          </label>
                          <select
                            id={`cli-model-${cli.id}`}
                            className="select"
                            value={settings[cli.modelKey]}
                            onChange={(e) =>
                              void persistSettingsPatch({
                                [cli.modelKey]: e.target.value,
                              })
                            }
                          >
                            {settings[cli.modelKey] &&
                              !models.includes(settings[cli.modelKey]) && (
                                <option value={settings[cli.modelKey]}>
                                  {settings[cli.modelKey]}
                                </option>
                              )}
                            {models.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        </div>
                        <button
                          type="button"
                          className={`btn btn--compact ${isBusy ? "is-loading" : ""}`}
                          disabled={isBusy || !status?.configured}
                          onClick={() => void handleTestProvider(cli.id)}
                        >
                          Verifica CLI
                        </button>
                      </div>

                      {fb && (
                        <span
                          className={`chip ${fb.ok ? "chip--ok" : "chip--bad"}`}
                          role="status"
                        >
                          {fb.text}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="panel-surface stack-md">
            <div className="row-between">
              <div className="row-gap-xs">
                <button
                  type="button"
                  className="disclosure-trigger"
                  aria-expanded={profileOpen}
                  onClick={() => setProfileOpen((prev) => !prev)}
                >
                  {profileOpen ? (
                    <ChevronUp size={16} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={16} aria-hidden="true" />
                  )}
                  <span>Profilo stile docente</span>
                </button>
                <span className="disclosure-hint">
                  {profileOpen ? "Nascondi" : "Mostra regole"}
                </span>
              </div>
              <button
                type="button"
                className="btn btn--compact"
                onClick={() => void handleExportTrainingJsonl()}
              >
                <Download size={15} aria-hidden="true" />
                Esporta dataset LoRA
              </button>
            </div>

            {profileOpen && (
              <>
                <p className="view-subtitle">
                  Regole di riconoscimento per tutti i motori AI, esempi few-shot ed export dataset per fine-tuning locale MLX su Apple Silicon.
                </p>

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={profile.bold_means_correct}
                    onChange={(e) =>
                      setProfile((prev) => ({
                        ...prev,
                        bold_means_correct: e.target.checked,
                      }))
                    }
                  />
                  Nei documenti Word/Markdown le opzioni in grassetto sono considerate risposte esatte
                </label>

                <div className="field">
                  <label className="field-label" htmlFor="settings-ai-rules">
                    Regole personali di stile
                  </label>
                  <textarea
                    id="settings-ai-rules"
                    className="textarea"
                    rows={3}
                    placeholder="Esempio: Usa sempre 4 opzioni nelle domande chiuse; scrivi commenti chiari in stile scolastico; preferisci esercizi pratici."
                    value={profile.custom_rules}
                    onChange={(e) =>
                      setProfile((prev) => ({
                        ...prev,
                        custom_rules: e.target.value,
                      }))
                    }
                  />
                </div>

                {exams.length > 0 && (
                  <div className="stack-sm">
                    <span className="field-label">
                      Verifiche di esempio per stile few-shot (massimo 2 selezionate)
                    </span>
                    <div className="row-gap-xs">
                      {exams.slice(0, 8).map((ex) => {
                        const active = profile.example_exam_ids.includes(ex.id);
                        return (
                          <button
                            key={ex.id}
                            type="button"
                            className={`btn btn--compact ${active ? "btn--primary" : ""}`}
                            onClick={() => toggleExampleExam(ex.id)}
                          >
                            <Bot size={14} aria-hidden="true" />
                            {ex.title.slice(0, 20)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="modal-actions">
                  {profileMessage && (
                    <span className="chip chip--ok" role="status">
                      {profileMessage}
                    </span>
                  )}
                  <button
                    type="button"
                    className={`btn btn--primary ${savingProfile ? "is-loading" : ""}`}
                    disabled={savingProfile}
                    onClick={() => void handleSaveProfile()}
                  >
                    <Save size={16} aria-hidden="true" />
                    Salva profilo AI
                  </button>
                </div>
              </>
            )}
          </div>

          <div className="panel-surface stack-md">
            <div className="row-between">
              <div>
                <h2>Compilatori offline (WebAssembly)</h2>
                <p className="view-subtitle">
                  Eseguono il codice interamente nel browser dello studente e nella vista Correzione. Zero codice studente viene eseguito sul PC del docente.
                </p>
              </div>
              <button
                type="button"
                className="btn btn--compact"
                onClick={() => void refreshRuntimePacks()}
              >
                <RefreshCw size={15} aria-hidden="true" />
                Aggiorna stato
              </button>
            </div>

            {packMessage && (
              <p className="field-helper" role="status">
                {packMessage}
              </p>
            )}

            <div className="runtime-pack-list">
              <div className="runtime-pack-row">
                <div className="runtime-pack-meta">
                  <strong>HTML / CSS / JavaScript (iframe sandbox)</strong>
                  <span className="field-helper">
                    HTML / CSS · integrato nel browser (0 KB)
                  </span>
                </div>
                <span className="chip chip--ok">Integrato</span>
              </div>

              {runtimePacks.map((pack) => {
                const sizeText =
                  pack.compressed_bytes >= 1024 * 1024
                    ? `${(pack.compressed_bytes / (1024 * 1024)).toFixed(1)} MB`
                    : `${Math.max(1, Math.round(pack.compressed_bytes / 1024))} KB`;
                const langList = pack.languages
                  .map((l) => CODE_LANGUAGE_LABELS[l])
                  .join(", ");
                const isBusy = packBusyId === pack.id;

                return (
                  <div key={pack.id} className="runtime-pack-row">
                    <div className="runtime-pack-meta">
                      <strong>{pack.label}</strong>
                      <span className="field-helper">
                        {langList} · v{pack.version} ({sizeText})
                      </span>
                      {isBusy && packProgress && (
                        <span className="field-helper">
                          {packProgress.message}
                          {typeof packProgress.percent === "number"
                            ? ` (${packProgress.percent}%)`
                            : ""}
                        </span>
                      )}
                      {pack.error && (
                        <span className="field-helper field-helper--error">
                          {pack.error}
                        </span>
                      )}
                    </div>

                    <div className="row-gap-xs">
                      <span
                        className={`chip ${
                          pack.installed
                            ? "chip--ok"
                            : pack.bundled
                              ? "chip--bad"
                              : "chip--cool"
                        }`}
                      >
                        {pack.installed
                          ? pack.bundled
                            ? "Integrato"
                            : "Installato"
                          : pack.bundled
                            ? "Mancante"
                            : "Opzionale"}
                      </span>

                      {!pack.bundled && !pack.installed && (
                        <button
                          type="button"
                          className={`btn btn--primary btn--compact ${
                            isBusy ? "is-loading" : ""
                          }`}
                          disabled={packBusyId !== null}
                          onClick={() => void handleInstallPack(pack.id)}
                        >
                          <Download size={14} aria-hidden="true" />
                          Scarica
                        </button>
                      )}

                      {!pack.bundled && pack.installed && (
                        <button
                          type="button"
                          className={`btn btn--quiet btn--compact ${
                            isBusy ? "is-loading" : ""
                          }`}
                          disabled={packBusyId !== null}
                          onClick={() => void handleRemovePack(pack.id)}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          Rimuovi
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="panel-surface stack-md">
            <div className="row-between">
              <div>
                <h2>Diagnostica rete e tunnel HTTPS</h2>
                <p className="view-subtitle">
                  Verifica disponibilità dei 3 provider tunnel gratuiti (primario + 2 riserve automatiche) su questo computer.
                </p>
              </div>
              <button
                type="button"
                className={`btn ${checkingEnv ? "is-loading" : ""}`}
                disabled={checkingEnv}
                onClick={() => void refreshEnv()}
              >
                <RefreshCw size={16} aria-hidden="true" />
                Ricontrolla
              </button>
            </div>

            {envStatus && (
              <div className="runtime-pack-list">
                <div className="runtime-pack-row">
                  <div className="runtime-pack-meta">
                    <strong>1. Cloudflare Quick Tunnel (trycloudflare.com)</strong>
                    <span className="field-helper">
                      {envStatus.cloudflared_found
                        ? envStatus.cloudflared_source === "bundled"
                          ? "Porta 443 · binario integrato nell’app (zero installazioni esterne)."
                          : `Porta 443 · ${envStatus.cloudflared_path}`
                        : envStatus.platform === "windows"
                          ? "Non trovato. Reinstalla SafeGrade o esegui: winget install Cloudflare.cloudflared"
                          : envStatus.platform === "linux"
                            ? "Non trovato. Reinstalla SafeGrade o installa cloudflared dal gestore pacchetti."
                            : "Non trovato. Reinstalla SafeGrade o esegui: brew install cloudflared"}
                    </span>
                  </div>
                  <span
                    className={`chip ${envStatus.cloudflared_found ? "chip--ok" : "chip--bad"}`}
                  >
                    {envStatus.cloudflared_source === "bundled"
                      ? "Integrato"
                      : envStatus.cloudflared_found
                        ? "Disponibile"
                        : "Non installato"}
                  </span>
                </div>

                <div className="runtime-pack-row">
                  <div className="runtime-pack-meta">
                    <strong>2. Tunnelmole (tunnelmole.net)</strong>
                    <span className="field-helper">
                      Porta 8083 TLS · client nativo in Rust integrato in SafeGrade (riserva #1, zero Node.js).
                    </span>
                  </div>
                  <span className="chip chip--ok">Integrato</span>
                </div>

                <div className="runtime-pack-row">
                  <div className="runtime-pack-meta">
                    <strong>3. localhost.run (lhr.life)</strong>
                    <span className="field-helper">
                      {envStatus.ssh_available
                        ? `Porta 22 SSH · client di sistema pronto (${envStatus.ssh_path ?? "ssh"}) con chiavi host pinnate.`
                        : "Client OpenSSH (ssh) non trovato sul sistema (riserva #2)."}
                    </span>
                  </div>
                  <span
                    className={`chip ${envStatus.ssh_available ? "chip--ok" : "chip--bad"}`}
                  >
                    {envStatus.ssh_available ? "Pronto (SSH)" : "SSH assente"}
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="panel-surface stack-md">
            <div className="row-between">
              <div>
                <h2>Aggiornamenti automatici</h2>
                <p className="view-subtitle">
                  Verifica e installa nuove versioni ufficiali da GitHub Releases con controllo crittografico Ed25519.
                </p>
              </div>
              <div className="row-gap-xs">
                {appVersion && (
                  <span className="chip measured">v{appVersion}</span>
                )}
                <button
                  type="button"
                  className={`btn ${checkingUpdate ? "is-loading" : ""}`}
                  disabled={checkingUpdate || installingUpdate}
                  onClick={() => void handleCheckAppUpdate()}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                  Controlla aggiornamenti
                </button>
              </div>
            </div>

            {updateMessage && (
              <p className="field-helper" role="status">
                {updateMessage}
              </p>
            )}

            {pendingUpdate && (
              <div className="runtime-pack-row">
                <div className="runtime-pack-meta">
                  <strong>SafeGrade v{pendingUpdate.version} pronto per l’installazione</strong>
                  <span className="field-helper">
                    {hasActiveLiveSession
                      ? "Termina prima la sessione live in corso: il riavvio è bloccato durante una verifica."
                      : updateProgressPct !== null
                        ? `Download e verifica firma Ed25519: ${updateProgressPct}%`
                        : pendingUpdate.body || "Firma Ed25519 verificata automaticamente prima del riavvio."}
                  </span>
                </div>
                <button
                  type="button"
                  className={`btn btn--primary btn--compact ${installingUpdate ? "is-loading" : ""}`}
                  disabled={hasActiveLiveSession || installingUpdate}
                  onClick={() => void handleInstallAppUpdate()}
                >
                  <Download size={14} aria-hidden="true" />
                  Installa e riavvia
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
