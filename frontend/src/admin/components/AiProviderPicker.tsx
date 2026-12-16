import { Cloud, Cpu, SlidersHorizontal } from "lucide-react";
import type { AiProviderStatusItem } from "../../shared/types";

interface AiProviderPickerProps {
  providers: AiProviderStatusItem[];
  providerId: string;
  model: string;
  disabled?: boolean;
  idPrefix: string;
  onChangeProvider: (nextProviderId: string, suggestedModel: string) => void;
  onChangeModel: (nextModel: string) => void;
  onOpenSettings?: () => void;
}

export function pickInitialProvider(
  providers: AiProviderStatusItem[],
  preferredSetting: string
): { providerId: string; model: string } {
  const byId = new Map(providers.map((p) => [p.id, p]));
  if (preferredSetting && preferredSetting !== "auto") {
    const chosen = byId.get(preferredSetting);
    if (chosen) {
      return {
        providerId: chosen.id,
        model: chosen.active_model || chosen.available_models[0] || "",
      };
    }
  }
  const firstReady = providers.find((p) => p.ready);
  if (firstReady) {
    return {
      providerId: firstReady.id,
      model: firstReady.active_model || firstReady.available_models[0] || "",
    };
  }
  return {
    providerId: "auto",
    model: "",
  };
}

export function AiProviderPicker({
  providers,
  providerId,
  model,
  disabled = false,
  idPrefix,
  onChangeProvider,
  onChangeModel,
  onOpenSettings,
}: AiProviderPickerProps) {
  const apiProviders = providers.filter((p) => p.category === "api");
  const localProviders = providers.filter((p) => p.category === "local");
  const cliProviders = providers.filter((p) => p.category === "cli");

  const activeItem =
    providerId === "auto"
      ? providers.find((p) => p.ready) ?? null
      : providers.find((p) => p.id === providerId) ?? null;

  const anyReady = providers.some((p) => p.ready);
  const models = activeItem?.available_models ?? [];

  function handleProviderSelect(nextId: string) {
    if (nextId === "auto") {
      const firstReady = providers.find((p) => p.ready);
      onChangeProvider(
        "auto",
        firstReady?.active_model || firstReady?.available_models[0] || ""
      );
      return;
    }
    const found = providers.find((p) => p.id === nextId);
    const suggested = found?.active_model || found?.available_models[0] || "";
    onChangeProvider(nextId, suggested);
  }

  return (
    <div className="stack-sm">
      <div className="form-grid">
        <div className="field">
          <label className="field-label" htmlFor={`${idPrefix}-provider`}>
            Motore AI
          </label>
          <select
            id={`${idPrefix}-provider`}
            className="select"
            disabled={disabled}
            value={providerId}
            onChange={(e) => handleProviderSelect(e.target.value)}
          >
            <option value="auto">
              Automatico ({anyReady ? "primo pronto" : "nessuno pronto"})
            </option>
            {apiProviders.length > 0 && (
              <optgroup label="API Cloud (Portachiavi OS)">
                {apiProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.display_name} {p.ready ? "(pronto)" : "(da configurare)"}
                  </option>
                ))}
              </optgroup>
            )}
            {localProviders.length > 0 && (
              <optgroup label="Locale e Open-Source">
                {localProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.display_name} {p.ready ? "(pronto)" : "(da configurare)"}
                  </option>
                ))}
              </optgroup>
            )}
            {cliProviders.length > 0 && (
              <optgroup label="CLI installate">
                {cliProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.display_name} {p.ready ? "(pronta)" : "(non attiva)"}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </div>

        <div className="field">
          <label className="field-label" htmlFor={`${idPrefix}-model`}>
            Modello
          </label>
          {models.length > 0 && providerId !== "openai_compat" ? (
            <select
              id={`${idPrefix}-model`}
              className="select"
              disabled={disabled || providerId === "auto"}
              value={model}
              onChange={(e) => onChangeModel(e.target.value)}
            >
              {model && !models.includes(model) && (
                <option value={model}>{model}</option>
              )}
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <input
              id={`${idPrefix}-model`}
              type="text"
              className="input"
              disabled={disabled || providerId === "auto"}
              value={model}
              placeholder={
                providerId === "auto"
                  ? activeItem?.active_model || "Automatico"
                  : "Nome modello (es. gemma4:12b)"
              }
              onChange={(e) => onChangeModel(e.target.value)}
            />
          )}
        </div>
      </div>

      <div className="row-between">
        <div className="row-gap-xs">
          {activeItem ? (
            <>
              <span
                className={`chip ${activeItem.is_local ? "chip--ok" : "chip--cool"}`}
              >
                {activeItem.is_local ? (
                  <Cpu size={12} aria-hidden="true" />
                ) : (
                  <Cloud size={12} aria-hidden="true" />
                )}
                {activeItem.is_local
                  ? "Locale (offline)"
                  : "Cloud (senza dati alunni)"}
              </span>
              {activeItem.detail && (
                <span className="field-helper">{activeItem.detail}</span>
              )}
            </>
          ) : (
            <span className="field-helper">
              Nessun motore AI configurato: puoi collegarne uno in Impostazioni.
            </span>
          )}
        </div>

        {onOpenSettings && (!activeItem || !activeItem.ready) && (
          <button
            type="button"
            className="btn btn--compact"
            disabled={disabled}
            onClick={onOpenSettings}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            Configura AI
          </button>
        )}
      </div>
    </div>
  );
}
