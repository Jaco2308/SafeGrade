import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
} from "@codemirror/autocomplete";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { python } from "@codemirror/lang-python";
import { cpp } from "@codemirror/lang-cpp";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { sql } from "@codemirror/lang-sql";
import { php } from "@codemirror/lang-php";
import { html } from "@codemirror/lang-html";
import {
  Check,
  Columns2,
  Copy,
  Maximize2,
  Minimize2,
  RotateCcw,
  WrapText,
} from "lucide-react";
import { CODE_LANGUAGE_LABELS, type CodeLanguage } from "./types";

interface CodeEditorProps {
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
  toolbarActions?: ReactNode;
  bottomPane?: ReactNode;
  onRunShortcut?: () => void;
}

function languageExtension(lang: CodeLanguage) {
  switch (lang) {
    case "python":
      return python();
    case "c":
    case "c_posix":
    case "cpp":
      return cpp();
    case "java":
      return java();
    case "javascript":
      return javascript();
    case "sql":
      return sql();
    case "php":
      return php();
    case "html_css":
      return html();
  }
}

const consoleEditorTheme = EditorView.theme({
  "&": {
    backgroundColor: "var(--color-paper-3)",
    color: "var(--color-ink)",
    fontFamily: "var(--font-outlier)",
    width: "100%",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-outlier)",
    lineHeight: "1.6",
    overflow: "auto",
  },
  ".cm-content": {
    caretColor: "var(--color-accent)",
    paddingBlock: "var(--space-sm)",
    paddingInline: "var(--space-sm)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--color-accent)",
    borderLeftWidth: "2px",
  },
  "&.cm-focused .cm-cursor": {
    borderLeftColor: "var(--color-accent)",
    borderLeftWidth: "2px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--color-paper-2)",
    color: "var(--color-muted)",
    borderRight: "var(--rule-hair) solid var(--color-rule)",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    paddingInline: "var(--space-xs)",
    minWidth: "2.25rem",
  },
  ".cm-foldGutter .cm-gutterElement": {
    paddingInline: "var(--space-2xs)",
    cursor: "pointer",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in oklab, var(--color-ink) 6%, transparent)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in oklab, var(--color-ink) 6%, transparent)",
    color: "var(--color-accent)",
    fontWeight: "600",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "var(--color-cool-soft)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--color-cool-soft)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "var(--color-accent-soft)",
    borderRadius: "var(--radius-chip)",
  },
  ".cm-matchingBracket": {
    backgroundColor: "var(--color-accent-soft)",
    color: "var(--color-ink)",
    outline: "var(--rule-hair) solid var(--color-accent)",
  },
  ".cm-placeholder": {
    color: "var(--color-muted)",
    fontStyle: "italic",
  },
  ".cm-panels": {
    backgroundColor: "var(--color-paper-2)",
    color: "var(--color-ink)",
    borderTop: "var(--rule-hair) solid var(--color-rule)",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--color-accent-soft)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--color-accent)",
    color: "var(--color-accent-ink)",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--color-paper-2)",
    border: "var(--rule-hair) solid var(--color-rule-2)",
    borderRadius: "var(--radius-pill)",
    color: "var(--color-ink)",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--color-cool-soft)",
    color: "var(--color-ink)",
  },
});

const consoleHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword],
    color: "var(--color-syntax-kw)",
    fontWeight: "500",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.definition(tags.name),
      tags.propertyName,
    ],
    color: "var(--color-syntax-fn)",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp],
    color: "var(--color-syntax-str)",
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.atom],
    color: "var(--color-syntax-num)",
  },
  {
    tag: [tags.typeName, tags.className, tags.tagName, tags.attributeName],
    color: "var(--color-syntax-type)",
  },
  {
    tag: [tags.operator, tags.punctuation, tags.bracket],
    color: "var(--color-syntax-op)",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--color-muted)",
    fontStyle: "italic",
  },
  { tag: [tags.invalid], color: "var(--color-bad)" },
]);

const FONT_SIZES_REM = [0.85, 0.95, 1.1, 1.25] as const;

export function CodeEditor({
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
  toolbarActions,
  bottomPane,
  onRunShortcut,
}: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompRef = useRef(new Compartment());
  const readOnlyCompRef = useRef(new Compartment());
  const wrapCompRef = useRef(new Compartment());
  const fontSizeCompRef = useRef(new Compartment());
  const autoCompRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onPasteRef = useRef(onPasteEvent);
  const onRunShortcutRef = useRef(onRunShortcut);
  const disableClipboardRef = useRef(disableClipboard);
  const onClipboardBlockedRef = useRef(onClipboardBlocked);

  const [wordWrap, setWordWrap] = useState(false);
  const [fontIdx, setFontIdx] = useState(1);
  const [copied, setCopied] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [wideOutputSplit, setWideOutputSplit] = useState(false);
  const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 });

  onChangeRef.current = onChange;
  onPasteRef.current = onPasteEvent;
  onRunShortcutRef.current = onRunShortcut;
  disableClipboardRef.current = disableClipboard;
  onClipboardBlockedRef.current = onClipboardBlocked;

  const stats = useMemo(() => {
    const lines = value ? value.split("\n").length : 1;
    return { lines, chars: value.length };
  }, [value]);

  useEffect(() => {
    if (!fullscreen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setFullscreen(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const minHeightTheme = EditorView.theme({
      ".cm-content, .cm-gutter": {
        minHeight,
      },
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        foldGutter(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        history(),
        indentOnInput(),
        indentUnit.of("    "),
        bracketMatching(),
        closeBrackets(),
        highlightSelectionMatches(),
        cmPlaceholder(placeholder),
        Prec.highest(
          keymap.of([
            {
              key: "Mod-c",
              run: () => {
                if (!disableClipboardRef.current) return false;
                onClipboardBlockedRef.current?.();
                return true;
              },
            },
            {
              key: "Mod-x",
              run: () => {
                if (!disableClipboardRef.current) return false;
                onClipboardBlockedRef.current?.();
                return true;
              },
            },
            {
              key: "Mod-v",
              run: () => {
                if (!disableClipboardRef.current) return false;
                onClipboardBlockedRef.current?.();
                return true;
              },
            },
            {
              key: "Shift-Insert",
              run: () => {
                if (!disableClipboardRef.current) return false;
                onClipboardBlockedRef.current?.();
                return true;
              },
            },
            {
              key: "Ctrl-Insert",
              run: () => {
                if (!disableClipboardRef.current) return false;
                onClipboardBlockedRef.current?.();
                return true;
              },
            },
          ])
        ),
        keymap.of([
          {
            key: "Mod-Enter",
            run: () => {
              if (onRunShortcutRef.current) {
                onRunShortcutRef.current();
                return true;
              }
              return false;
            },
          },
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab,
        ]),
        consoleEditorTheme,
        minHeightTheme,
        syntaxHighlighting(consoleHighlightStyle),
        EditorView.contentAttributes.of({
          "aria-label": ariaLabel,
          spellcheck: "false",
          autocapitalize: "off",
          autocorrect: "off",
        }),
        langCompRef.current.of(languageExtension(language)),
        readOnlyCompRef.current.of([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        wrapCompRef.current.of(wordWrap ? EditorView.lineWrapping : []),
        fontSizeCompRef.current.of(
          EditorView.theme({
            "&": { fontSize: `${FONT_SIZES_REM[fontIdx]}rem` },
          })
        ),
        autoCompRef.current.of(
          enableAutocomplete && !readOnly ? autocompletion() : []
        ),
        EditorView.domEventHandlers({
          copy: (event) => {
            if (!disableClipboardRef.current) return false;
            event.preventDefault();
            onClipboardBlockedRef.current?.();
            return true;
          },
          cut: (event) => {
            if (!disableClipboardRef.current) return false;
            event.preventDefault();
            onClipboardBlockedRef.current?.();
            return true;
          },
          paste: (event) => {
            if (disableClipboardRef.current) {
              event.preventDefault();
              onClipboardBlockedRef.current?.();
              return true;
            }
            const pasted = event.clipboardData?.getData("text/plain") ?? "";
            if (pasted.length > 0 && onPasteRef.current) {
              onPasteRef.current(pasted.length);
            }
            return false;
          },
          drop: (event) => {
            if (!disableClipboardRef.current) return false;
            event.preventDefault();
            onClipboardBlockedRef.current?.();
            return true;
          },
          dragstart: (event) => {
            if (!disableClipboardRef.current) return false;
            event.preventDefault();
            return true;
          },
          contextmenu: (event) => {
            if (!disableClipboardRef.current) return false;
            event.preventDefault();
            return true;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && onChangeRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            const lineInfo = update.state.doc.lineAt(head);
            const nextLine = lineInfo.number;
            const nextCol = head - lineInfo.from + 1;
            setCursorPos((prev) =>
              prev.line === nextLine && prev.col === nextCol
                ? prev
                : { line: nextLine, col: nextCol }
            );
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Initialize once per mount; dynamic properties update via compartments below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: langCompRef.current.reconfigure(languageExtension(language)),
    });
  }, [language]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        readOnlyCompRef.current.reconfigure([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        autoCompRef.current.reconfigure(
          enableAutocomplete && !readOnly ? autocompletion() : []
        ),
      ],
    });
  }, [enableAutocomplete, readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompRef.current.reconfigure(
        wordWrap ? EditorView.lineWrapping : []
      ),
    });
  }, [wordWrap]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: fontSizeCompRef.current.reconfigure(
        EditorView.theme({
          "&": { fontSize: `${FONT_SIZES_REM[fontIdx]}rem` },
        })
      ),
    });
  }, [fontIdx]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  function handleCopy() {
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {});
  }

  return (
    <div
      className={`code-shell ${fullscreen ? "code-shell--fullscreen" : ""}`}
      role={fullscreen ? "dialog" : undefined}
      aria-label={fullscreen ? ariaLabel : undefined}
    >
      <div className="code-shell-bar">
        <div className="row-gap-xs">
          {onLanguageChange && !readOnly ? (
            <select
              aria-label="Linguaggio codice"
              className="select select--compact"
              value={language}
              onChange={(e) => onLanguageChange(e.target.value as CodeLanguage)}
            >
              {(Object.keys(CODE_LANGUAGE_LABELS) as CodeLanguage[]).map(
                (lang) => (
                  <option key={lang} value={lang}>
                    {CODE_LANGUAGE_LABELS[lang]}
                  </option>
                )
              )}
            </select>
          ) : (
            <span className="chip chip--cool">
              {CODE_LANGUAGE_LABELS[language]}
            </span>
          )}
        </div>

        <div className="row-gap-xs">
          {toolbarActions}
          <button
            type="button"
            className="btn btn--quiet btn--compact"
            aria-pressed={wordWrap}
            title="A capo automatico"
            onClick={() => setWordWrap((prev) => !prev)}
          >
            <WrapText size={14} aria-hidden="true" />
            A capo
          </button>
          <button
            type="button"
            className="btn btn--quiet btn--compact measured"
            aria-label="Riduci dimensione testo"
            disabled={fontIdx === 0}
            onClick={() => setFontIdx((idx) => Math.max(0, idx - 1))}
          >
            A-
          </button>
          <button
            type="button"
            className="btn btn--quiet btn--compact measured"
            aria-label="Aumenta dimensione testo"
            disabled={fontIdx === FONT_SIZES_REM.length - 1}
            onClick={() =>
              setFontIdx((idx) => Math.min(FONT_SIZES_REM.length - 1, idx + 1))
            }
          >
            A+
          </button>
          {!disableClipboard && (
            <button
              type="button"
              className="btn btn--quiet btn--compact"
              onClick={handleCopy}
            >
              {copied ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {copied ? "Copiato" : "Copia"}
            </button>
          )}
          {resetValue !== undefined && !readOnly && onChange && (
            <button
              type="button"
              className="btn btn--quiet btn--compact"
              title="Ripristina codice iniziale"
              onClick={() => onChange(resetValue)}
            >
              <RotateCcw size={14} aria-hidden="true" />
              Ripristina
            </button>
          )}
          {allowFullscreen && fullscreen && bottomPane && (
            <button
              type="button"
              className="btn btn--quiet btn--compact"
              aria-pressed={wideOutputSplit}
              title="Cambia proporzione codice / risultato"
              onClick={() => setWideOutputSplit((prev) => !prev)}
            >
              <Columns2 size={14} aria-hidden="true" />
              {wideOutputSplit ? "35 / 65" : "50 / 50"}
            </button>
          )}
          {allowFullscreen && (
            <button
              type="button"
              className="btn btn--quiet btn--compact"
              onClick={() => setFullscreen((prev) => !prev)}
            >
              {fullscreen ? (
                <Minimize2 size={14} aria-hidden="true" />
              ) : (
                <Maximize2 size={14} aria-hidden="true" />
              )}
              {fullscreen ? "Riduci" : "Espandi"}
            </button>
          )}
        </div>
      </div>

      <div
        className={`code-shell-body ${
          bottomPane && fullscreen
            ? wideOutputSplit
              ? "code-shell-body--split code-shell-body--split-wide"
              : "code-shell-body--split"
            : ""
        }`}
      >
        <div className="code-editor-pane">
          <div ref={hostRef} className="code-editor-host" />
          <div className="code-editor-footer" aria-live="off">
            <span className="measured">
              Riga {cursorPos.line}, Col {cursorPos.col}
            </span>
            <span className="measured">
              {stats.lines} {stats.lines === 1 ? "riga" : "righe"} · {stats.chars} car
            </span>
          </div>
        </div>
        {bottomPane}
      </div>
    </div>
  );
}
