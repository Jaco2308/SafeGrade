import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronUp, Plus, Trash2, Upload } from "lucide-react";
import { api, getErrorMessage } from "../api";
import { NumericStepper } from "../../shared/NumericStepper";
import type {
  ExamGradingGrid,
  GradeBand,
  GridDescriptor,
  GridImportPreview,
  ScaleMode,
} from "../../shared/types";

interface GradingGridPanelProps {
  grid: ExamGradingGrid;
  onChange: (next: ExamGradingGrid) => void;
  onApplyImportedGrid: (preview: GridImportPreview) => void;
}

export function GradingGridPanel({
  grid,
  onChange,
  onApplyImportedGrid,
}: GradingGridPanelProps) {
  const [importNotes, setImportNotes] = useState<string[]>([]);
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);
  const [descriptorsOpen, setDescriptorsOpen] = useState(
    () => grid.descriptors.length > 0
  );

  async function handleImportGridFile() {
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: "Griglia Word o Markdown", extensions: ["docx", "md"] }],
      });
      if (!selected || Array.isArray(selected)) return;
      setImporting(true);
      setImportError("");
      setImportNotes([]);
      const preview = await api.previewGridImport({ filePath: selected });
      onApplyImportedGrid(preview);
      setImportNotes(
        preview.warnings.length > 0
          ? preview.warnings
          : ["Griglia importata e applicata alla verifica corrente."]
      );
    } catch (err) {
      setImportError(
        getErrorMessage(err, "Importazione griglia non riuscita.")
      );
    } finally {
      setImporting(false);
    }
  }

  function updateBand(index: number, patch: Partial<GradeBand>) {
    const nextBands = grid.bands.map((b, idx) =>
      idx === index ? { ...b, ...patch } : b
    );
    onChange({ ...grid, bands: nextBands });
  }

  function addBand() {
    onChange({
      ...grid,
      bands: [...grid.bands, { min_pct: 80, grade: 8.0, label: "Buono" }],
    });
  }

  function removeBand(index: number) {
    onChange({
      ...grid,
      bands: grid.bands.filter((_, idx) => idx !== index),
    });
  }

  function updateDescriptor(index: number, patch: Partial<GridDescriptor>) {
    const next = grid.descriptors.map((d, idx) =>
      idx === index ? { ...d, ...patch } : d
    );
    onChange({ ...grid, descriptors: next });
  }

  function addDescriptor() {
    onChange({
      ...grid,
      descriptors: [
        ...grid.descriptors,
        { level: "Sufficiente", description: "Risposta essenziale ma coerente." },
      ],
    });
  }

  function removeDescriptor(index: number) {
    onChange({
      ...grid,
      descriptors: grid.descriptors.filter((_, idx) => idx !== index),
    });
  }

  return (
    <div className="stack-lg">
      <div className="panel-surface row-between">
        <div className="stack-sm">
          <h2>Regole della griglia di valutazione</h2>
          <p className="view-subtitle">
            Domande chiuse: valutazione automatica tutto-o-niente. I punteggi parziali si applicano solo a domande aperte e di codice.
          </p>
        </div>
        <button
          type="button"
          className={`btn ${importing ? "is-loading" : ""}`}
          disabled={importing}
          onClick={() => void handleImportGridFile()}
        >
          <Upload size={16} aria-hidden="true" />
          Importa griglia
        </button>
      </div>

      {importError && (
        <div className="state-panel state-panel--error" role="alert">
          <p>{importError}</p>
        </div>
      )}

      {importNotes.length > 0 && (
        <div className="panel-inset stack-sm" role="status">
          <p className="field-label">Esito importazione griglia</p>
          <ul className="warning-list">
            {importNotes.map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="panel-surface stack-md">
        <div className="form-grid">
          <div className="field">
            <label className="field-label" htmlFor="grid-scale-mode">
              Modalità conversione voto (1-10)
            </label>
            <select
              id="grid-scale-mode"
              className="select"
              value={grid.scale_mode}
              onChange={(e) =>
                onChange({ ...grid, scale_mode: e.target.value as ScaleMode })
              }
            >
              <option value="formula">Formula lineare spezzata (soglia sufficienza)</option>
              <option value="bands">Tabella fasce percentuali della griglia</option>
            </select>
            <span className="field-helper">
              Entrambe le modalità producono voti da 1.0 a 10.0.
            </span>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="grid-partial-step">
              Passo punteggi parziali (aperte e codice)
            </label>
            <NumericStepper
              id="grid-partial-step"
              value={grid.partial_step}
              min={0.05}
              max={2}
              step={0.05}
              suffix="pt"
              ariaLabel="Passo punteggi parziali"
              onChange={(next) =>
                onChange({
                  ...grid,
                  partial_step: next,
                })
              }
            />
            <span className="field-helper">Valore tipico: 0.25 oppure 0.50</span>
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="grid-guidelines">
            Linee guida generali per la correzione
          </label>
          <textarea
            id="grid-guidelines"
            className="textarea"
            placeholder="Indica priorità di valutazione per codice, gestione casi limite e qualità argomentativa."
            value={grid.general_guidelines}
            onChange={(e) =>
              onChange({ ...grid, general_guidelines: e.target.value })
            }
          />
          <span className="field-helper">
            Viene inclusa in ISTRUZIONI_CORREZIONE.md e nei prompt AI.
          </span>
        </div>
      </div>

      <div className="panel-surface stack-sm">
        <div className="row-between">
          <div>
            <h3>Fasce di voto e giudizi</h3>
            <p className="view-subtitle">
              Usate per assegnare il giudizio testuale e, se selezionata la modalità a fasce, il voto finale.
            </p>
          </div>
          <button type="button" className="btn" onClick={addBand}>
            <Plus size={16} aria-hidden="true" />
            Aggiungi fascia
          </button>
        </div>

        <div className="table-wrap">
          <table className="ledger-table">
            <thead>
              <tr>
                <th scope="col">Percentuale minima</th>
                <th scope="col">Voto</th>
                <th scope="col">Giudizio</th>
                <th scope="col" className="num">
                  Azioni
                </th>
              </tr>
            </thead>
            <tbody>
              {grid.bands.map((band, idx) => (
                <tr key={idx}>
                  <td>
                    <NumericStepper
                      compact
                      integer
                      value={band.min_pct}
                      min={0}
                      max={100}
                      step={5}
                      suffix="%"
                      ariaLabel={`Percentuale minima fascia ${idx + 1}`}
                      onChange={(next) => updateBand(idx, { min_pct: next })}
                    />
                  </td>
                  <td>
                    <NumericStepper
                      compact
                      value={band.grade}
                      min={1}
                      max={10}
                      step={0.25}
                      ariaLabel={`Voto fascia ${idx + 1}`}
                      onChange={(next) => updateBand(idx, { grade: next })}
                    />
                  </td>
                  <td>
                    <input
                      aria-label={`Giudizio fascia ${idx + 1}`}
                      type="text"
                      className="input"
                      value={band.label}
                      onChange={(e) => updateBand(idx, { label: e.target.value })}
                    />
                  </td>
                  <td className="num">
                    <button
                      type="button"
                      className="btn btn--quiet icon-btn"
                      aria-label={`Elimina fascia ${idx + 1}`}
                      onClick={() => removeBand(idx)}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel-surface stack-md">
        <div className="row-between">
          <div className="row-gap-xs">
            <button
              type="button"
              className="disclosure-trigger"
              aria-expanded={descriptorsOpen}
              onClick={() => setDescriptorsOpen((prev) => !prev)}
            >
              {descriptorsOpen ? (
                <ChevronUp size={16} aria-hidden="true" />
              ) : (
                <ChevronDown size={16} aria-hidden="true" />
              )}
              <span>Descrittori ({grid.descriptors.length})</span>
            </button>
            <span className="disclosure-hint">
              {descriptorsOpen ? "Nascondi" : "Mostra"}
            </span>
          </div>
          <button
            type="button"
            className="btn btn--compact"
            onClick={() => {
              setDescriptorsOpen(true);
              addDescriptor();
            }}
          >
            <Plus size={15} aria-hidden="true" />
            Aggiungi livello
          </button>
        </div>

        {descriptorsOpen &&
          (grid.descriptors.length === 0 ? (
            <p className="view-subtitle">
              Nessun descrittore di livello definito. Opzionali per le istruzioni di correzione.
            </p>
          ) : (
            <div className="criterion-stack">
              {grid.descriptors.map((desc, idx) => (
                <div key={idx} className="criterion-entry">
                  <div className="criterion-entry-top">
                    <input
                      id={`desc-lvl-${idx}`}
                      aria-label={`Livello descrittore ${idx + 1}`}
                      type="text"
                      className="input"
                      placeholder="Nome livello (es. Sufficiente)"
                      value={desc.level}
                      onChange={(e) =>
                        updateDescriptor(idx, { level: e.target.value })
                      }
                    />
                    <span className="field-helper">Livello {idx + 1}</span>
                    <button
                      type="button"
                      className="btn btn--quiet icon-btn"
                      aria-label={`Rimuovi descrittore ${idx + 1}`}
                      onClick={() => removeDescriptor(idx)}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                  <textarea
                    id={`desc-txt-${idx}`}
                    aria-label={`Descrizione livello ${idx + 1}`}
                    className="textarea textarea--compact"
                    rows={2}
                    placeholder="Descrivi cosa caratterizza questo livello…"
                    value={desc.description}
                    onChange={(e) =>
                      updateDescriptor(idx, { description: e.target.value })
                    }
                  />
                </div>
              ))}
            </div>
          ))}
      </div>
    </div>
  );
}
