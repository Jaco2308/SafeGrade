import { useMemo } from "react";
import { encode } from "uqr";

interface QrCodeSvgProps {
  value: string;
  size?: number;
  label?: string;
}

/**
 * 100% offline SVG QR code renderer (no external network requests or literal hex colors).
 */
export function QrCodeSvg({ value, size = 144, label }: QrCodeSvgProps) {
  const { modules, viewSize } = useMemo(() => {
    const trimmed = value.trim();
    if (!trimmed) return { modules: [] as string[], viewSize: 1 };
    const result = encode(trimmed, { ecc: "M", border: 2 });
    const count = result.size;
    const paths: string[] = [];
    for (let y = 0; y < count; y += 1) {
      const row = result.data[y];
      for (let x = 0; x < count; x += 1) {
        if (row[x]) {
          paths.push(`M${x},${y}h1v1h-1z`);
        }
      }
    }
    return { modules: paths, viewSize: count };
  }, [value]);

  if (!value.trim() || modules.length === 0) return null;

  return (
    <svg
      className="qr-code-svg"
      width={size}
      height={size}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={label || "Codice QR accesso verifica"}
    >
      <rect className="qr-code-bg" x={0} y={0} width={viewSize} height={viewSize} />
      <path className="qr-code-fg" d={modules.join("")} />
    </svg>
  );
}
