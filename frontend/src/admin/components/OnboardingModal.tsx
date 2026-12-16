import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  CheckCircle2,
  Cpu,
  Download,
  KeyRound,
  ShieldCheck,
  SlidersHorizontal,
  Square,
} from "lucide-react";
import { api, getErrorMessage } from "../api";
import type {
  AiProviderStatusItem,
  OllamaSetupProgressEvent,
} from "../../shared/types";

interface OnboardingModalProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
}

export function OnboardingModal({
  isOpen,
  onClose,
  onOpenSettings,
}: OnboardingModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [providers, setProviders] = useState<AiProviderStatusItem[]>([]);
  const [apiProvider, setApiProvider] = useState<
    "gemini_api" | "openai_api" | "anthropic_api"
  >("gemini_api");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [busyApi, setBusyApi] = useState(false);
  const [busyOllama, setBusyOllama] = useState(false);
  const [ollamaProg, setOllamaProg] =
    useState<OllamaSetupProgressEvent | null>(null);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (isOpen && !dlg.open) {
      dlg.showModal();
      void api
        .listAiProvidersStatus()
        .then(setProviders)
        .catch(() => {});
    } else if (!isOpen && dlg.open) {
      dlg.close();
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<OllamaSetupProgressEvent>("ollama-setup-progress", (ev) => {
      if (!disposed) setOllamaProg(ev.payload);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [isOpen]);

  const readyProviders = providers.filter((p) => p.ready);
  const ollamaInfo = providers.find((p) => p.id === "ollama");

  async function finishAndClose(openSettingsAfter = false) {
    try {
      await api.completeOnboarding(true);
    } catch {
      // Non-blocking
    }
    onClose();
    if (openSettingsAfter) {
      onOpenSettings();
    }
  }

  async function handleSaveApiKey() {
    if (!apiKeyInput.trim()) return;
    setBusyApi(true);
    setErrorMsg("");
    setStatusMsg("");
    try {
      await api.saveAiApiKey(apiProvider, apiKeyInput.trim());
      setApiKeyInput("");
      const testRes = await api.testAiProvider(apiProvider);
      setStatusMsg(testRes.message);
      const refreshed = await api.listAiProvidersStatus();
      setProviders(refreshed);
    } catch (err) {
      setErrorMsg(
        getErrorMessage(
          err,
          "Verifica chiave API non riuscita. Controlla il valore inserito."
        )
      );
    } finally {
      setBusyApi(false);
    }
  }

  async function handleSetupOllama(tier: "light" | "balanced") {
    setBusyOllama(true);
    setOllamaProg(null);
    setErrorMsg("");
    setStatusMsg("");
    try {
      const modelName = await api.setupOllamaProfile(tier);
      setStatusMsg(`Profilo locale ${modelName} configurato e pronto.`);
      const refreshed = await api.listAiProvidersStatus();
      setProviders(refreshed);
    } catch (err) {
      setErrorMsg(
        getErrorMessage(
          err,
          "Configurazione Ollama non riuscita. Assicurati che Ollama sia installato."
        )
      );
    } finally {
      setBusyOllama(false);
      setOllamaProg(null);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="modal-dialog modal-dialog--wide"
      aria-labelledby="onboarding-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busyOllama && !busyApi) {
          void finishAndClose(false);
        }
      }}
    >
      <div className="stack-md">
        <div>
          <h2 id="onboarding-title">Benvenuto in SafeGrade</h2>
          <p className="view-subtitle">
            Tunnel HTTPS Cloudflare e compilatori WebAssembly sono già integrati e pronti all’uso. L’assistente AI è opzionale e completamente sotto il tuo controllo.
          </p>
        </div>

        <div className="panel-inset row-between">
          <div className="row-gap-xs">
            <ShieldCheck size={16} aria-hidden="true" />
            <span className="field-helper">
              Database locale privato su questo computer · nessuna credenziale pre-configurata.
            </span>
          </div>
          {readyProviders.length > 0 && (
            <span className="chip chip--ok">
              {readyProviders.length} AI pronte
            </span>
          )}
        </div>

        {readyProviders.length > 0 && (
          <div className="panel-inset stack-sm">
            <strong>Motori già pronti rilevati su questo PC</strong>
            <div className="row-gap-xs">
              {readyProviders.map((p) => (
                <span key={p.id} className="chip chip--ok">
                  <CheckCircle2 size={13} aria-hidden="true" />
                  {p.display_name}
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="panel-inset stack-sm">
          <div className="row-gap-xs">
            <KeyRound size={16} aria-hidden="true" />
            <strong>Opzione 1 · Chiave API Cloud (salvata nel Portachiavi OS)</strong>
          </div>
          <p className="field-helper">
            Usa Gemini AI Studio (piano gratuito disponibile), OpenAI o Anthropic. Nessun nome o PIN studente viene mai inviato al cloud.
          </p>
          <div className="inline-form-row">
            <select
              aria-label="Provider API"
              className="select"
              value={apiProvider}
              disabled={busyApi || busyOllama}
              onChange={(e) =>
                setApiProvider(
                  e.target.value as "gemini_api" | "openai_api" | "anthropic_api"
                )
              }
            >
              <option value="gemini_api">Google Gemini API</option>
              <option value="openai_api">OpenAI API</option>
              <option value="anthropic_api">Anthropic Claude API</option>
            </select>
            <input
              type="password"
              className="input field--grow"
              placeholder="Incolla chiave API…"
              autoComplete="off"
              value={apiKeyInput}
              disabled={busyApi || busyOllama}
              onChange={(e) => setApiKeyInput(e.target.value)}
            />
            <button
              type="button"
              className={`btn btn--primary ${busyApi ? "is-loading" : ""}`}
              disabled={busyApi || busyOllama || !apiKeyInput.trim()}
              onClick={() => void handleSaveApiKey()}
            >
              Salva e testa
            </button>
          </div>
        </div>

        <div className="panel-inset stack-sm">
          <div className="row-gap-xs">
            <Cpu size={16} aria-hidden="true" />
            <strong>Opzione 2 · AI 100% locale offline con Ollama (Gemma 4)</strong>
          </div>
          <p className="field-helper">
            {ollamaInfo?.configured
              ? "Ollama rilevato. Scarica e crea automaticamente il profilo safegrade-docente:latest in un clic (resta spento a 0 MB RAM quando non usato)."
              : "Installa Ollama (ollama.com) oppure usa Colibrì / LM Studio da Impostazioni per lavorare completamente offline."}
          </p>
          <div className="row-gap-xs">
            <button
              type="button"
              className={`btn ${busyOllama ? "is-loading" : ""}`}
              disabled={busyOllama || busyApi || !ollamaInfo?.configured}
              onClick={() => void handleSetupOllama("light")}
            >
              <Download size={14} aria-hidden="true" />
              Leggero (gemma4:e4b)
            </button>
            <button
              type="button"
              className={`btn ${busyOllama ? "is-loading" : ""}`}
              disabled={busyOllama || busyApi || !ollamaInfo?.configured}
              onClick={() => void handleSetupOllama("balanced")}
            >
              <Download size={14} aria-hidden="true" />
              Bilanciato (gemma4:12b)
            </button>
            {busyOllama && (
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => void api.cancelOllamaSetup()}
              >
                <Square size={13} aria-hidden="true" />
                Annulla
              </button>
            )}
          </div>
          {busyOllama && ollamaProg && (
            <p className="field-helper measured" role="status">
              {ollamaProg.message}
              {typeof ollamaProg.percent === "number"
                ? ` (${ollamaProg.percent}%)`
                : ""}
            </p>
          )}
        </div>

        {statusMsg && (
          <div className="chip chip--ok" role="status">
            {statusMsg}
          </div>
        )}
        {errorMsg && (
          <div className="state-panel state-panel--error" role="alert">
            <p>{errorMsg}</p>
          </div>
        )}

        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            disabled={busyOllama || busyApi}
            onClick={() => void finishAndClose(true)}
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            Altre opzioni AI
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busyOllama || busyApi}
            onClick={() => void finishAndClose(false)}
          >
            {readyProviders.length > 0 ? "Inizia ora" : "Salta per ora"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
