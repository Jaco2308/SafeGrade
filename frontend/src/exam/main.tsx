import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/host-grotesk";
import "@fontsource/atkinson-hyperlegible-mono/400.css";
import "@fontsource/atkinson-hyperlegible-mono/500.css";
import "../styles/app.css";
import { ExamApp } from "./ExamApp";

class ExamErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; detail: string }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, detail: "" };
  }

  static getDerivedStateFromError(error: unknown) {
    return {
      hasError: true,
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("[SafeGrade ExamApp render error]", error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="exam-shell">
          <section className="state-panel state-panel--error" role="alert">
            <h1>Errore di visualizzazione della verifica</h1>
            <p>
              Si è verificato un errore imprevisto nel caricamento della schermata. Ricarica la pagina per riprendere la verifica dal punto salvato.
            </p>
            {this.state.detail && (
              <p className="field-helper measured">{this.state.detail}</p>
            )}
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => window.location.reload()}
            >
              Ricarica pagina
            </button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}

try {
  const mode = localStorage.getItem("safegrade_theme");
  if (mode === "light" || mode === "dark") {
    document.documentElement.dataset.mode = mode;
  }
  const savedZoom = Number(localStorage.getItem("safegrade_exam_zoom"));
  if (Number.isFinite(savedZoom) && savedZoom >= 90 && savedZoom <= 150) {
    document.documentElement.style.fontSize = `${Math.round(savedZoom)}%`;
  }
} catch {
  // Ignore blocked storage in strict sandboxes.
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <ExamErrorBoundary>
        <ExamApp />
      </ExamErrorBoundary>
    </StrictMode>
  );
}
