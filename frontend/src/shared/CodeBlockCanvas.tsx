import { useEffect, useRef, useState } from "react";

interface CodeBlockCanvasProps {
  code: string;
  language?: string;
}

interface Token {
  text: string;
  kind: "plain" | "kw" | "str" | "num" | "comment";
}

const KEYWORDS = new Set([
  "if",
  "else",
  "elif",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "return",
  "def",
  "class",
  "function",
  "const",
  "let",
  "var",
  "int",
  "float",
  "double",
  "char",
  "void",
  "bool",
  "boolean",
  "string",
  "public",
  "private",
  "protected",
  "static",
  "final",
  "new",
  "this",
  "true",
  "false",
  "True",
  "False",
  "None",
  "null",
  "import",
  "from",
  "as",
  "in",
  "not",
  "and",
  "or",
  "try",
  "except",
  "catch",
  "finally",
  "throw",
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "ON",
  "GROUP",
  "BY",
  "ORDER",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "TABLE",
  "echo",
  "include",
  "using",
  "namespace",
  "struct",
]);

type BlockCommentMode = null | "c" | "html";

function tokenizeLine(
  line: string,
  language: string,
  initialComment: BlockCommentMode = null
): { tokens: Token[]; nextComment: BlockCommentMode } {
  const tokens: Token[] = [];
  const lowerLang = language.toLowerCase();
  const hashComment =
    lowerLang === "python" || lowerLang === "py" || lowerLang === "php";
  const dashComment = lowerLang === "sql";
  const slashLineComment =
    lowerLang !== "python" &&
    lowerLang !== "py" &&
    lowerLang !== "sql" &&
    lowerLang !== "css";
  const cBlockComment = lowerLang !== "python" && lowerLang !== "py";
  const htmlBlockComment =
    lowerLang === "html" ||
    lowerLang === "html_css" ||
    lowerLang === "xml" ||
    lowerLang === "php";
  const cPreprocessor =
    lowerLang === "c" ||
    lowerLang === "cpp" ||
    lowerLang === "c++" ||
    lowerLang === "c_posix" ||
    lowerLang === "h" ||
    lowerLang === "hpp";

  let blockComment: BlockCommentMode = initialComment;
  let i = 0;
  const n = line.length;
  while (i < n) {
    // Continuation of a multi-line block comment
    if (blockComment === "c") {
      const end = line.indexOf("*/", i);
      if (end === -1) {
        tokens.push({ text: line.slice(i), kind: "comment" });
        break;
      }
      tokens.push({ text: line.slice(i, end + 2), kind: "comment" });
      i = end + 2;
      blockComment = null;
      continue;
    }
    if (blockComment === "html") {
      const end = line.indexOf("-->", i);
      if (end === -1) {
        tokens.push({ text: line.slice(i), kind: "comment" });
        break;
      }
      tokens.push({ text: line.slice(i, end + 3), kind: "comment" });
      i = end + 3;
      blockComment = null;
      continue;
    }

    // Start of C / CSS / Java / JS / PHP / SQL block comment (`/* ... */`)
    if (cBlockComment && line[i] === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) {
        tokens.push({ text: line.slice(i), kind: "comment" });
        blockComment = "c";
        break;
      }
      tokens.push({ text: line.slice(i, end + 2), kind: "comment" });
      i = end + 2;
      continue;
    }

    // Start of HTML / XML / PHP block comment (`<!-- ... -->`)
    if (htmlBlockComment && line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      if (end === -1) {
        tokens.push({ text: line.slice(i), kind: "comment" });
        blockComment = "html";
        break;
      }
      tokens.push({ text: line.slice(i, end + 3), kind: "comment" });
      i = end + 3;
      continue;
    }

    // C / C++ / C POSIX preprocessor directives (`#include`, `#define`, ...)
    if (cPreprocessor && line[i] === "#") {
      let j = i + 1;
      while (j < n && /[A-Za-z_]/.test(line[j])) j += 1;
      tokens.push({ text: line.slice(i, j), kind: j > i + 1 ? "kw" : "plain" });
      i = j;
      continue;
    }

    // Line comments
    if (
      (slashLineComment && line[i] === "/" && line[i + 1] === "/") ||
      (hashComment && line[i] === "#") ||
      (dashComment && line[i] === "-" && line[i + 1] === "-")
    ) {
      tokens.push({ text: line.slice(i), kind: "comment" });
      break;
    }

    // Quoted strings
    if (line[i] === '"' || line[i] === "'" || line[i] === "`") {
      const quote = line[i];
      let j = i + 1;
      while (j < n) {
        if (line[j] === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      tokens.push({ text: line.slice(i, j), kind: "str" });
      i = j;
      continue;
    }

    // Numbers
    if (
      /[0-9]/.test(line[i]) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))
    ) {
      let j = i + 1;
      while (j < n && /[0-9._xXa-fA-F]/.test(line[j])) j += 1;
      tokens.push({ text: line.slice(i, j), kind: "num" });
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_]/.test(line[i])) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      const isKw =
        KEYWORDS.has(word) ||
        (lowerLang === "sql" && KEYWORDS.has(word.toUpperCase()));
      tokens.push({ text: word, kind: isKw ? "kw" : "plain" });
      i = j;
      continue;
    }

    // Plain character run
    let j = i + 1;
    while (j < n && !/[A-Za-z0-9_"'`/#<-]/.test(line[j])) {
      j += 1;
    }
    tokens.push({ text: line.slice(i, j), kind: "plain" });
    i = j;
  }

  return { tokens, nextComment: blockComment };
}

function readThemePalette() {
  const styles = getComputedStyle(document.documentElement);
  const get = (name: string) => styles.getPropertyValue(name).trim();
  const rootFontPx = parseFloat(styles.fontSize) || 16;
  return {
    bg: get("--color-paper-3"),
    rule: get("--color-rule"),
    ink: get("--color-ink"),
    muted: get("--color-muted"),
    kw: get("--color-syntax-kw"),
    str: get("--color-syntax-str"),
    num: get("--color-syntax-num"),
    monoFont: get("--font-outlier") || "ui-monospace, monospace",
    fontSizePx: Math.max(12, Math.round(rootFontPx * 0.875)),
  };
}

/**
 * Renders a fenced code block inside a question prompt as a non-selectable HiDPI raster Canvas (`#8`, `#2`),
 * styled exclusively via CSS custom properties so it automatically follows dark/light mode and student zoom.
 */
export function CodeBlockCanvas({ code, language = "" }: CodeBlockCanvasProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [redrawTick, setRedrawTick] = useState(0);

  useEffect(() => {
    const bump = () => setRedrawTick((t) => t + 1);
    const mo = new MutationObserver(bump);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-mode", "style", "class"],
    });
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener("change", bump);

    let ro: ResizeObserver | null = null;
    if (wrapRef.current && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(bump);
      ro.observe(wrapRef.current);
    }

    return () => {
      mo.disconnect();
      mq.removeEventListener("change", bump);
      ro?.disconnect();
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const palette = readThemePalette();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const lines = code.replace(/\r\n/g, "\n").split("\n");
    const fontSpec = `${palette.fontSizePx}px ${palette.monoFont}`;
    const lineHeight = Math.round(palette.fontSizePx * 1.55);
    const padX = 14;
    const padY = 12;
    const headerH = language.trim() ? Math.round(palette.fontSizePx * 1.75) : 0;

    ctx.font = fontSpec;
    const digits = Math.max(2, String(lines.length).length);
    const gutterWidth = Math.ceil(ctx.measureText("9".repeat(digits)).width) + 20;

    let maxLineWidth = 0;
    for (const line of lines) {
      const expanded = line.replace(/\t/g, "    ");
      const w = ctx.measureText(expanded).width;
      if (w > maxLineWidth) maxLineWidth = w;
    }

    const containerWidth = Math.max(280, Math.floor(wrap.clientWidth));
    const logicalWidth = Math.max(
      containerWidth,
      Math.ceil(gutterWidth + padX * 2 + maxLineWidth + 8)
    );
    const logicalHeight = Math.max(
      lineHeight + padY * 2 + headerH,
      headerH + padY * 2 + lines.length * lineHeight
    );

    canvas.width = Math.round(logicalWidth * dpr);
    canvas.height = Math.round(logicalHeight * dpr);
    canvas.style.width = `${logicalWidth}px`;
    canvas.style.height = `${logicalHeight}px`;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.textBaseline = "middle";

    // Background fill
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, logicalWidth, logicalHeight);

    // Optional header strip with language label
    if (headerH > 0) {
      ctx.font = `600 ${Math.max(10, Math.round(palette.fontSizePx * 0.78))}px ${palette.monoFont}`;
      ctx.fillStyle = palette.muted;
      ctx.fillText(language.trim().toUpperCase(), padX, headerH / 2);
      ctx.strokeStyle = palette.rule;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, headerH - 0.5);
      ctx.lineTo(logicalWidth, headerH - 0.5);
      ctx.stroke();
    }

    // Gutter separator
    ctx.strokeStyle = palette.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(gutterWidth - 0.5, headerH);
    ctx.lineTo(gutterWidth - 0.5, logicalHeight);
    ctx.stroke();

    ctx.font = fontSpec;
    let blockComment: BlockCommentMode = null;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const y = headerH + padY + idx * lineHeight + lineHeight / 2;
      const lineNum = String(idx + 1);
      const numWidth = ctx.measureText(lineNum).width;
      ctx.fillStyle = palette.muted;
      ctx.fillText(lineNum, gutterWidth - 10 - numWidth, y);

      const expanded = lines[idx].replace(/\t/g, "    ");
      const { tokens, nextComment } = tokenizeLine(
        expanded,
        language,
        blockComment
      );
      blockComment = nextComment;
      let cursorX = gutterWidth + padX;
      for (const tok of tokens) {
        ctx.fillStyle =
          tok.kind === "kw"
            ? palette.kw
            : tok.kind === "str"
              ? palette.str
              : tok.kind === "num"
                ? palette.num
                : tok.kind === "comment"
                  ? palette.muted
                  : palette.ink;
        ctx.fillText(tok.text, cursorX, y);
        cursorX += ctx.measureText(tok.text).width;
      }
    }
  }, [code, language, redrawTick]);

  return (
    <div
      ref={wrapRef}
      className="code-canvas-wrap"
      onContextMenu={(e) => e.preventDefault()}
    >
      <canvas
        ref={canvasRef}
        className="code-canvas"
        role="img"
        aria-label={
          language.trim()
            ? `Esempio di codice ${language.trim()}`
            : "Esempio di codice"
        }
        draggable={false}
        onContextMenu={(e) => e.preventDefault()}
      />
    </div>
  );
}
