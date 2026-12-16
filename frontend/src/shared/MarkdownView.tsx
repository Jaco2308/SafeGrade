import { useMemo } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { CodeBlockCanvas } from "./CodeBlockCanvas";

interface MarkdownViewProps {
  markdown: string;
  className?: string;
  inline?: boolean;
  resolveAssetUrl?: (assetId: string) => string | undefined;
  renderCodeAsImage?: boolean;
}

const SG_ASSET_RE =
  /sg-asset:\/\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g;

const SAFE_RESOLVED_ASSET_RE =
  /^(?:\/exam\/[A-Za-z0-9_-]+\/assets\/[0-9a-fA-F-]+|data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+)$/;

const ALLOWED_URI_RE =
  /^(?:(?:https?|mailto):|\/|data:image\/(?:png|jpeg|webp);base64,)/i;

function rewriteAssetUrls(
  raw: string,
  resolveAssetUrl?: (assetId: string) => string | undefined
): string {
  if (!resolveAssetUrl || !raw.includes("sg-asset://")) return raw;
  return raw.replace(SG_ASSET_RE, (_full, assetId: string) => {
    const resolved = resolveAssetUrl(assetId);
    if (resolved && SAFE_RESOLVED_ASSET_RE.test(resolved)) {
      return resolved;
    }
    return "";
  });
}

function sanitizeHtml(htmlString: string): string {
  return DOMPurify.sanitize(htmlString, {
    FORBID_TAGS: [
      "script",
      "iframe",
      "object",
      "embed",
      "form",
      "style",
      "input",
      "textarea",
      "select",
      "button",
      "svg",
      "math",
    ],
    FORBID_ATTR: ["style"],
    ALLOW_UNKNOWN_PROTOCOLS: false,
    ALLOWED_URI_REGEXP: ALLOWED_URI_RE,
  });
}

type MdSegment =
  | { kind: "md"; content: string }
  | { kind: "code"; lang: string; code: string };

function splitFencedCodeSegments(markdown: string): MdSegment[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const segments: MdSegment[] = [];
  let mdBuf: string[] = [];
  let codeBuf: string[] = [];
  let inFence = false;
  let fenceChar = "`";
  let fenceLen = 3;
  let fenceLang = "";

  const flushMd = () => {
    if (mdBuf.length > 0) {
      const joined = mdBuf.join("\n");
      if (joined.trim().length > 0) {
        segments.push({ kind: "md", content: joined });
      }
      mdBuf = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!inFence) {
      const openMatch = trimmed.match(/^(`{3,}|~{3,})([^\n]*)$/);
      if (openMatch) {
        flushMd();
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        fenceLang = openMatch[2].trim().split(/\s+/)[0] || "";
        codeBuf = [];
        continue;
      }
      mdBuf.push(line);
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        segments.push({
          kind: "code",
          lang: fenceLang,
          code: codeBuf.join("\n"),
        });
        inFence = false;
        codeBuf = [];
        fenceLang = "";
      } else {
        codeBuf.push(line);
      }
    }
  }

  if (inFence) {
    segments.push({
      kind: "code",
      lang: fenceLang,
      code: codeBuf.join("\n"),
    });
  } else {
    flushMd();
  }

  return segments;
}

export function MarkdownView({
  markdown,
  className = "",
  inline = false,
  resolveAssetUrl,
  renderCodeAsImage = false,
}: MarkdownViewProps) {
  const prepared = useMemo(
    () => rewriteAssetUrls(markdown || "", resolveAssetUrl),
    [markdown, resolveAssetUrl]
  );

  const sanitizedHtml = useMemo(() => {
    if (!inline && renderCodeAsImage) return "";
    const rendered = inline
      ? marked.parseInline(prepared, { async: false, gfm: true })
      : marked.parse(prepared, {
          async: false,
          gfm: true,
          breaks: true,
        });
    return sanitizeHtml(typeof rendered === "string" ? rendered : "");
  }, [prepared, inline, renderCodeAsImage]);

  const segments = useMemo(() => {
    if (inline || !renderCodeAsImage) return null;
    return splitFencedCodeSegments(prepared).map((seg) => {
      if (seg.kind === "code") return seg;
      const rendered = marked.parse(seg.content, {
        async: false,
        gfm: true,
        breaks: true,
      });
      return {
        kind: "html" as const,
        html: sanitizeHtml(typeof rendered === "string" ? rendered : ""),
      };
    });
  }, [prepared, inline, renderCodeAsImage]);

  if (inline) {
    return (
      <span
        className={
          className ? `markdown-inline ${className}` : "markdown-inline"
        }
        dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
      />
    );
  }

  if (segments) {
    return (
      <div
        className={className ? `markdown-body ${className}` : "markdown-body"}
      >
        {segments.map((seg, idx) =>
          seg.kind === "code" ? (
            <CodeBlockCanvas
              key={idx}
              code={seg.code}
              language={seg.lang}
            />
          ) : (
            <div
              key={idx}
              dangerouslySetInnerHTML={{ __html: seg.html }}
            />
          )
        )}
      </div>
    );
  }

  return (
    <div
      className={className ? `markdown-body ${className}` : "markdown-body"}
      dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
    />
  );
}
