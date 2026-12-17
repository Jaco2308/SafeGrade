import { Marked, Tokenizer, type Tokens } from "marked";

const baseEmStrong = Tokenizer.prototype.emStrong;

const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const MARKDOWN_ESCAPABLE_CHARS = new Set(["*", "_", "`", "~", "[", "]"]);
const AUTOLINK_RE =
  /^<(?:https?:\/\/[^<>\s]+|mailto:[^<>\s]+|[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)>/i;
const WHOLE_AUTOLINK_RE =
  /^<(?:https?:\/\/[^<>\s]+|mailto:[^<>\s]+|[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)>$/i;

const ITALIAN_PROSE_WORD_RE =
  /\b(?:il|lo|la|le|gli|un|una|uno|del|dello|della|delle|dei|degli|al|allo|alla|alle|ai|agli|nel|nello|nella|nelle|nei|negli|sul|sullo|sulla|sulle|sui|sugli|che|chi|cui|per|con|senza|tra|fra|non|piu|più|come|dove|quando|quale|quali|quanto|questa|questo|questi|queste|sono|essere|viene|vengono|serve|servono|permette|permettono|consente|consentono|indica|indicano|definisce|definiscono|rappresenta|rappresentano|inserisce|crea|creano|oppure|ovvero|cioe|cioè|tutti|tutte|nessuno|nessuna|precedenti|seguenti|rispetto|invece|solo|soltanto|sempre|mai|vero|falso)\b/i;

const CPP_STD_TEMPLATES = new Set([
  "vector",
  "map",
  "set",
  "pair",
  "array",
  "queue",
  "stack",
  "deque",
  "list",
  "tuple",
  "optional",
  "variant",
  "shared_ptr",
  "unique_ptr",
  "weak_ptr",
  "unordered_map",
  "unordered_set",
  "multimap",
  "multiset",
  "function",
  "span",
]);

export function escapeHtmlRaw(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripQuotedStrings(input: string): string {
  return input.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
}

function hasItalianProseOutsideQuotes(input: string): boolean {
  const unquoted = stripQuotedStrings(input);
  if (/[àèéìòùÀÈÉÌÒÙ]/.test(unquoted)) return true;
  return ITALIAN_PROSE_WORD_RE.test(unquoted);
}

function isCssDeclarationList(s: string): boolean {
  if (s.includes("{") || s.includes("}")) return false;
  const hasTrailingSemi = s.endsWith(";");
  const parts = s.split(";").map((part) => part.trim());
  if (hasTrailingSemi) parts.pop();
  if (parts.length === 0) return false;
  let hasHyphenatedProp = false;
  for (const decl of parts) {
    const colonIdx = decl.indexOf(":");
    if (colonIdx <= 0) return false;
    const prop = decl.slice(0, colonIdx);
    const val = decl.slice(colonIdx + 1).trim();
    if (!/^[a-z][a-z-]*$/.test(prop) || !val) return false;
    if (prop.includes("-")) hasHyphenatedProp = true;
  }
  return hasTrailingSemi || hasHyphenatedProp;
}

/**
 * Detects closed-question options (inline mode) whose entire content is an
 * unambiguous code snippet in any of SafeGrade's 9 languages, so they render
 * automatically as a single cohesive monospace `<code>` chip even when stored
 * without backticks.
 */
export function isWholeCodeOption(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 220 || s.includes("\n")) return false;
  // Respect explicit Markdown formatting (backticks, links, images, strikethrough, prose bold)
  if (s.includes("`") || s.includes("~~") || s.includes("](") || s.includes("![")) {
    return false;
  }
  if (/(?:^|\s)\*\*[^*\s].*?\*\*(?:\s|[.,;:!?]|$)/.test(s)) {
    return false;
  }
  if (WHOLE_AUTOLINK_RE.test(s)) {
    return false;
  }

  // 1. Raw HTML / XML / PHP / comment starting with `<` and ending with `>`
  if (s.startsWith("<") && s.endsWith(">") && /^<(?:!|\?|\/?[A-Za-z])/.test(s)) {
    return true;
  }
  // 2. HTML entity or space-separated HTML entities (`&nbsp;`, `&lt; &gt;`)
  if (/^(?:&(?:#\d{1,6}|#x[0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,15});\s*)+$/.test(s)) {
    return true;
  }
  // 3. C / C++ / C POSIX preprocessor directives (`#include <stdio.h>`, `#define MAX 10`)
  if (/^#(?:include|define|ifdef|ifndef|endif|pragma|undef)\b/.test(s)) {
    return true;
  }

  // All remaining heuristics strictly exclude Italian prose outside quoted strings
  if (hasItalianProseOutsideQuotes(s)) {
    return false;
  }

  // 4. SQL statements & clauses (`SELECT * FROM ...`, `GROUP BY ...`, `INNER JOIN ...`)
  if (
    /^(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX|VIEW|DATABASE)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|VIEW)|ORDER\s+BY|GROUP\s+BY|INNER\s+JOIN|LEFT\s+JOIN|RIGHT\s+JOIN|FULL\s+JOIN|HAVING\s+|WHERE\s+[A-Za-z_<])/i.test(
      s
    )
  ) {
    return true;
  }
  // 5. CSS rules, declarations, selectors, pseudo-classes & combinators
  if (/^[.#@a-zA-Z*][^{}\n]{0,60}\{[^{}\n]*\}$/.test(s)) {
    return true;
  }
  if (isCssDeclarationList(s)) {
    return true;
  }
  if (
    /^[.#][A-Za-z_-][A-Za-z0-9_-]*$/.test(s) ||
    /^[a-zA-Z*][a-zA-Z0-9_-]*::?[a-z-]+(?:\([^()\n]*\))?$/.test(s) ||
    /^[a-z.#*][a-z0-9._#[\]=":-]*(?:\s*[>+~]\s*[a-z.#*][a-z0-9._#[\]=":-]*)+$/.test(s)
  ) {
    return true;
  }
  // 6. Language statements, declarations & standard objects (Python, JS, C, C++, Java, PHP, C POSIX)
  if (
    /^(?:def|class|import|from\s+\S+\s+import|lambda|elif|const|let|var|function|async|return|export|int|char|float|double|void|bool|boolean|long|short|unsigned|struct|typedef|public|private|protected|static|echo|if\s*\(|if\s+__name__|for\s*\(|while\s*\(|switch\s*\(|std::|System\.|document\.|window\.|console\.|\$[A-Za-z_])/.test(
      s
    )
  ) {
    return true;
  }
  // 7. Single function/method call (`fork()`, `len(lista)`, `wait(&status);`)
  if (/^[A-Za-z_$][\w$.:->]*\([^()\n]*\);?$/.test(s)) {
    return true;
  }
  // 8. Code expression with unambiguous syntax operators (`/* */`, `===`, `!==`, `!=`, `==`, `&&`, `||`, `<<`, `>>`, `->`, `::`, `**`, `<>`)
  if (/\/\*|\*\/|===|!==|!=|==|&&|\|\||<<|>>|->|::|\*\*|<>/.test(s)) {
    return true;
  }
  // 9. Standalone dunder, snake_case or camelCase identifier (`__init__`, `max_points`, `getElementById`)
  if (
    /^__[A-Za-z0-9_]+__$/.test(s) ||
    /^[A-Za-z_][A-Za-z0-9]*_[A-Za-z0-9_]+$/.test(s) ||
    /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(s)
  ) {
    return true;
  }

  return false;
}

function matchBalancedAngle(src: string, startIdx: number): number {
  let depth = 0;
  let inQuote: string | null = null;
  const limit = Math.min(src.length, startIdx + 200);
  for (let i = startIdx; i < limit; i += 1) {
    const ch = src[i];
    if (ch === "\n") return -1;
    if (inQuote) {
      if (ch === "\\" && i + 1 < limit) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function isLikelyGenericBase(base: string): boolean {
  if (base.includes("::")) return true;
  if (/^[A-Z]/.test(base)) return true;
  return CPP_STD_TEMPLATES.has(base);
}

/**
 * Matches unambiguous inline code tokens embedded inside Italian prose
 * (prompts or mixed closed options) so they render in monospace `<code>` chips.
 */
function matchInlineCodeToken(src: string): string | null {
  // 1. PHP tags: `<?php ... ?>` or `<?= ... ?>`
  let m = src.match(/^<\?(?:php\b|=)[^\n]*?\?>/);
  if (m) return m[0];

  // 2. HTML/XML comments: `<!-- ... -->` (linear scan; handles both single- and multi-line comments)
  if (src.startsWith("<!--")) {
    const endIdx = src.indexOf("-->", 4);
    if (endIdx !== -1) {
      return src.slice(0, endIdx + 3);
    }
  }

  // 3. C / C++ / C POSIX `#include <...>` or `#include "..."`
  m = src.match(/^#include\s+(?:<[A-Za-z0-9_./+-]+>|"[^"\n]+")/);
  if (m) return m[0];

  // 4. C++ / Java generic/template types: `std::vector<int>`, `Map<String, List<Integer>>`, `HashMap<>`
  m = src.match(/^([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)</);
  if (m && isLikelyGenericBase(m[1])) {
    const end = matchBalancedAngle(src, m[0].length - 1);
    if (end !== -1) {
      const inner = src.slice(m[0].length, end - 1);
      if (!/(?:&&|\|\||;)/.test(inner)) {
        return src.slice(0, end);
      }
    }
  }

  // 5. Never steal GFM URL/email autolinks (`<https://...>`, `<mailto:...>`, `<a@b.c>`)
  if (AUTOLINK_RE.test(src)) {
    return null;
  }

  // 6. Paired short HTML/XML tag on a single line (`<p>Ciao</p>`, `<a href="#">Link</a>`)
  m = src.match(
    /^<([A-Za-z][A-Za-z0-9:-]*)(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'=<>`]+))?)*\s*>[^<>\n]{0,60}<\/\1>/
  );
  if (m) return m[0];

  // 7. Standalone HTML / XML / placeholder tag (`<pre>`, `</p>`, `<br/>`, `<input type="text" required>`, `<colonna>`)
  // Require strict HTML attribute syntax (no bare 1-letter math words like `<b e c>d`)
  m = src.match(
    /^<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'=<>`]+))?)*\s*\/?>/
  );
  if (m) {
    const tag = m[0];
    const hasSpace = /\s/.test(tag);
    const hasAttrEq = tag.includes("=");
    const afterChar = src[tag.length] ?? "";
    const looksLikeBareMath =
      hasSpace && !hasAttrEq && (/\s[A-Za-z](?=[\s/>])/.test(tag) || /[A-Za-z0-9_]/.test(afterChar));
    if (!looksLikeBareMath) {
      return tag;
    }
  }

  // 8. HTML entities (`&nbsp;`, `&lt;`, `&gt;`, `&amp;`, `&copy;`, `&#169;`, `&#xA9;`)
  m = src.match(/^&(?:#\d{1,6}|#x[0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,15});/);
  if (m) return m[0];

  // 9. Python / C / C++ / PHP dunders (`__init__`, `__name__`, `__FILE__`, `__LINE__`)
  m = src.match(/^__[A-Za-z0-9_]+__/);
  if (m) return m[0];

  return null;
}

/**
 * Masks code-syntax delimiters inside `maskedSrc` (preserving exact string length)
 * so CommonMark's `emStrong` scan never pairs an opening `*`/`_` with a closing
 * block-comment (`/*`, `*\/`), dunder (`__init__`), or intraword operator (`2**3`, `a*b`).
 */
function maskCodeDelimiters(maskedSrc: string): string {
  return maskedSrc
    .replace(/\/\*+|\*+\//g, (m) => " ".repeat(m.length))
    .replace(/__[A-Za-z0-9_]+__/g, (m) => " ".repeat(m.length))
    .replace(
      /(^|[^A-Za-z0-9_])(_[A-Za-z0-9_]+_)(?![A-Za-z0-9_])/g,
      (_m, lead: string, ident: string) => lead + " ".repeat(ident.length)
    )
    .replace(/(?<=[A-Za-z0-9])(\*+|_+)(?=[A-Za-z0-9])/g, (m) => " ".repeat(m.length));
}

function createSafeMarked(): Marked {
  const instance = new Marked({
    renderer: {
      html(token: Tokens.HTML | Tokens.Tag): string {
        const raw = token.raw ?? token.text ?? "";
        if ("block" in token && token.block) {
          const trimmed = raw.replace(/(?:\r?\n)+$/, "");
          return `<pre><code>${escapeHtmlRaw(trimmed)}</code></pre>\n`;
        }
        return escapeHtmlRaw(raw);
      },
      text(token: Tokens.Text | Tokens.Escape): string {
        if ("tokens" in token && token.tokens) {
          return this.parser.parseInline(token.tokens);
        }
        if (token.type === "escape") {
          return token.text;
        }
        return escapeHtmlRaw(token.raw ?? token.text ?? "");
      },
    },
  });

  instance.use({
    extensions: [
      {
        name: "autoCode",
        level: "inline",
        start(src: string): number | undefined {
          const idx = src.search(
            /<|&(?:#\d|#x[0-9a-fA-F]|[A-Za-z])|#include\b|__[A-Za-z0-9_]+__|[A-Za-z_][A-Za-z0-9_:]*</
          );
          return idx === -1 ? undefined : idx;
        },
        tokenizer(src: string) {
          const raw = matchInlineCodeToken(src);
          if (!raw) return undefined;
          return {
            type: "autoCode",
            raw,
            text: raw,
          };
        },
        renderer(token) {
          const text = typeof token.text === "string" ? token.text : token.raw;
          return `<code>${escapeHtmlRaw(text)}</code>`;
        },
      },
    ],
    tokenizer: {
      escape(src: string): Tokens.Escape | false | undefined {
        if (src.startsWith("\\") && src.length >= 2) {
          const next = src[1];
          if (MARKDOWN_ESCAPABLE_CHARS.has(next)) {
            return false;
          }
          if (ASCII_PUNCT_RE.test(next)) {
            const raw = src.slice(0, 2);
            return {
              type: "escape",
              raw,
              text: escapeHtmlRaw(raw),
            };
          }
        }
        return false;
      },
      emStrong(
        this: Tokenizer,
        src: string,
        maskedSrc: string,
        prevChar?: string
      ): Tokens.Em | Tokens.Strong | undefined {
        // C / CSS / C++ / C POSIX / Java / JS / PHP / SQL block comments (`/* ... */`, `/** ... **/`)
        if (/^\*+\//.test(src) || (prevChar === "/" && src[0] === "*")) {
          return undefined;
        }
        // Python / C / C++ / PHP dunders (`__init__`, `__name__`, `__FILE__`, `__LINE__`)
        if (/^__[A-Za-z0-9_]+__/.test(src)) {
          return undefined;
        }
        // Single-token underscore-wrapped identifiers (`_val_1_`, `_x_`) while keeping `_corsivo con spazi_`
        if (/^_[A-Za-z0-9_]+_(?![A-Za-z0-9_])/.test(src)) {
          return undefined;
        }
        // Intraword arithmetic, exponentiation, pointer suffixes and snake_case (`a*b`, `2**3`, `int*`, `foo_bar`)
        if (prevChar && /[A-Za-z0-9_]/.test(prevChar) && (src[0] === "*" || src[0] === "_")) {
          return undefined;
        }
        const safeMasked = maskCodeDelimiters(maskedSrc);
        return baseEmStrong.call(this, src, safeMasked, prevChar);
      },
    },
  });

  return instance;
}

const safeMarked = createSafeMarked();

/**
 * Renders Markdown to HTML while escaping raw HTML/XML/PHP/generic tags,
 * preserving programming syntax across all 9 SafeGrade languages, and
 * automatically styling detected code tokens/options in monospace `<code>` chips.
 * Callers MUST still sanitize the returned HTML through DOMPurify (invariant I8).
 */
export function renderSafeMarkdownHtml(markdown: string, inline: boolean): string {
  if (inline && isWholeCodeOption(markdown)) {
    return `<code>${escapeHtmlRaw(markdown.trim())}</code>`;
  }
  const rendered = inline
    ? safeMarked.parseInline(markdown, { async: false, gfm: true })
    : safeMarked.parse(markdown, {
        async: false,
        gfm: true,
        breaks: true,
      });
  return typeof rendered === "string" ? rendered : "";
}
