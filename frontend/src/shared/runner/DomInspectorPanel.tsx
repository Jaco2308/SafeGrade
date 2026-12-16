import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  BoxModelMetrics,
  DomTreeNode,
  InspectedNodeDetail,
} from "./inspectorTypes";

interface DomInspectorPanelProps {
  tree: DomTreeNode | null;
  selected: InspectedNodeDetail | null;
  hoveredNodeId: number | null;
  onHoverNode: (nodeId: number | null) => void;
  onSelectNode: (nodeId: number) => void;
}

function fmtBoxVal(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "–";
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function collectDefaultExpanded(node: DomTreeNode | null, depth = 0, out = new Set<number>()): Set<number> {
  if (!node) return out;
  if (depth <= 2) {
    out.add(node.id);
    for (const child of node.children) {
      collectDefaultExpanded(child, depth + 1, out);
    }
  }
  return out;
}

function findAncestorIds(node: DomTreeNode | null, targetId: number, path: number[] = []): number[] | null {
  if (!node) return null;
  if (node.id === targetId) return path;
  for (const child of node.children) {
    const res = findAncestorIds(child, targetId, [...path, node.id]);
    if (res) return res;
  }
  return null;
}

const SAFE_CSS_COLOR_RE =
  /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,\s/%]+\)|hsla?\(\s*[\d.,\s/%deg]+\)|oklch\(\s*[\d.,\s/%]+\)|transparent)$/;

function isSafeCssColor(val: string): boolean {
  return SAFE_CSS_COLOR_RE.test(val.trim());
}

function BoxModelDiagram({ box }: { box: BoxModelMetrics }) {
  const [mt, mr, mb, ml] = box.margin;
  const [bt, br, bb, bl] = box.border;
  const [pt, pr, pb, pl] = box.padding;

  return (
    <div className="devtools-boxmodel" aria-label="Diagramma Box Model">
      <div className="bm-layer bm-layer--margin">
        <span className="bm-label">margin</span>
        <span className="bm-val bm-val--top">{fmtBoxVal(mt)}</span>
        <span className="bm-val bm-val--right">{fmtBoxVal(mr)}</span>
        <span className="bm-val bm-val--bottom">{fmtBoxVal(mb)}</span>
        <span className="bm-val bm-val--left">{fmtBoxVal(ml)}</span>

        <div className="bm-layer bm-layer--border">
          <span className="bm-label">border</span>
          <span className="bm-val bm-val--top">{fmtBoxVal(bt)}</span>
          <span className="bm-val bm-val--right">{fmtBoxVal(br)}</span>
          <span className="bm-val bm-val--bottom">{fmtBoxVal(bb)}</span>
          <span className="bm-val bm-val--left">{fmtBoxVal(bl)}</span>

          <div className="bm-layer bm-layer--padding">
            <span className="bm-label">padding</span>
            <span className="bm-val bm-val--top">{fmtBoxVal(pt)}</span>
            <span className="bm-val bm-val--right">{fmtBoxVal(pr)}</span>
            <span className="bm-val bm-val--bottom">{fmtBoxVal(pb)}</span>
            <span className="bm-val bm-val--left">{fmtBoxVal(pl)}</span>

            <div className="bm-content">
              {Math.round(box.width)} × {Math.round(box.height)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

interface TreeRowProps {
  node: DomTreeNode;
  depth: number;
  expanded: Set<number>;
  selectedId: number | null;
  hoveredId: number | null;
  onToggleExpand: (id: number) => void;
  onHoverNode: (id: number | null) => void;
  onSelectNode: (id: number) => void;
}

function DomTreeBranch({
  node,
  depth,
  expanded,
  selectedId,
  hoveredId,
  onToggleExpand,
  onHoverNode,
  onSelectNode,
}: TreeRowProps) {
  const hasChildren = node.children.length > 0;
  const isExpanded = hasChildren && expanded.has(node.id);
  const isSelected = selectedId === node.id;
  const isHovered = hoveredId === node.id;

  return (
    <div className="devtools-tree-branch">
      <div
        role="treeitem"
        aria-selected={isSelected}
        aria-expanded={hasChildren ? isExpanded : undefined}
        className={`devtools-tree-row ${
          isSelected
            ? "devtools-tree-row--selected"
            : isHovered
              ? "devtools-tree-row--hovered"
              : ""
        }`}
        style={{ paddingInlineStart: `${0.4 + depth * 0.9}rem` }}
        onMouseEnter={() => onHoverNode(node.id)}
        onMouseLeave={() => onHoverNode(null)}
        onClick={() => onSelectNode(node.id)}
      >
        {hasChildren ? (
          <button
            type="button"
            className="devtools-tree-chevron"
            aria-label={isExpanded ? "Comprimi nodo" : "Espandi nodo"}
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand(node.id);
            }}
          >
            {isExpanded ? (
              <ChevronDown size={12} aria-hidden="true" />
            ) : (
              <ChevronRight size={12} aria-hidden="true" />
            )}
          </button>
        ) : (
          <span className="devtools-tree-spacer" aria-hidden="true" />
        )}

        <span className="devtools-tree-code">
          <span className="devtools-punct">&lt;</span>
          <span className="devtools-tag">{node.tag}</span>
          {node.idAttr && (
            <>
              {" "}
              <span className="devtools-attr-name">id</span>
              <span className="devtools-punct">=&quot;</span>
              <span className="devtools-attr-val">{node.idAttr}</span>
              <span className="devtools-punct">&quot;</span>
            </>
          )}
          {node.classes.length > 0 && (
            <>
              {" "}
              <span className="devtools-attr-name">class</span>
              <span className="devtools-punct">=&quot;</span>
              <span className="devtools-attr-val">{node.classes.join(" ")}</span>
              <span className="devtools-punct">&quot;</span>
            </>
          )}
          <span className="devtools-punct">&gt;</span>
          {!isExpanded && node.textPreview && (
            <span className="devtools-text-preview">{node.textPreview}</span>
          )}
          {!isExpanded && hasChildren && (
            <span className="devtools-punct">…</span>
          )}
          {!isExpanded && (
            <>
              <span className="devtools-punct">&lt;/</span>
              <span className="devtools-tag">{node.tag}</span>
              <span className="devtools-punct">&gt;</span>
            </>
          )}
        </span>
      </div>

      {isExpanded && (
        <>
          {node.children.map((child) => (
            <DomTreeBranch
              key={child.id}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              selectedId={selectedId}
              hoveredId={hoveredId}
              onToggleExpand={onToggleExpand}
              onHoverNode={onHoverNode}
              onSelectNode={onSelectNode}
            />
          ))}
          <div
            className="devtools-tree-row devtools-tree-row--closing"
            style={{ paddingInlineStart: `${1.3 + depth * 0.9}rem` }}
          >
            <span className="devtools-tree-code">
              <span className="devtools-punct">&lt;/</span>
              <span className="devtools-tag">{node.tag}</span>
              <span className="devtools-punct">&gt;</span>
            </span>
          </div>
        </>
      )}
    </div>
  );
}

export function DomInspectorPanel({
  tree,
  selected,
  hoveredNodeId,
  onHoverNode,
  onSelectNode,
}: DomInspectorPanelProps) {
  const [rightTab, setRightTab] = useState<"styles" | "computed">("styles");
  const [filterText, setFilterText] = useState("");
  const [expanded, setExpanded] = useState<Set<number>>(() =>
    collectDefaultExpanded(tree)
  );

  // Re-initialize default expansion when a fresh tree arrives
  useEffect(() => {
    setExpanded((prev) => {
      if (prev.size === 0) return collectDefaultExpanded(tree);
      const next = new Set(prev);
      for (const id of collectDefaultExpanded(tree)) next.add(id);
      return next;
    });
  }, [tree]);

  // Auto-expand ancestors whenever an element is picked in the page
  useEffect(() => {
    if (!tree || !selected) return;
    const ancestors = findAncestorIds(tree, selected.id);
    if (!ancestors || ancestors.length === 0) return;
    setExpanded((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const aid of ancestors) {
        if (!next.has(aid)) {
          next.add(aid);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [tree, selected]);

  function toggleExpand(id: number) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const query = filterText.trim().toLowerCase();

  const filteredRules = useMemo(() => {
    if (!selected) return [];
    if (!query) return selected.matchedRules;
    return selected.matchedRules
      .map((rule) => {
        if (rule.selector.toLowerCase().includes(query)) return rule;
        const decls = rule.declarations.filter(
          (d) =>
            d.prop.toLowerCase().includes(query) ||
            d.value.toLowerCase().includes(query)
        );
        return decls.length > 0 ? { ...rule, declarations: decls } : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
  }, [selected, query]);

  const filteredInline = useMemo(() => {
    if (!selected) return [];
    if (!query) return selected.inlineStyle;
    return selected.inlineStyle.filter(
      (d) =>
        d.prop.toLowerCase().includes(query) ||
        d.value.toLowerCase().includes(query)
    );
  }, [selected, query]);

  const filteredComputed = useMemo(() => {
    if (!selected) return [];
    if (!query) return selected.computedStyles;
    return selected.computedStyles.filter(
      (d) =>
        d.prop.toLowerCase().includes(query) ||
        d.value.toLowerCase().includes(query)
    );
  }, [selected, query]);

  return (
    <div className="devtools-shell" aria-label="Ispettore HTML e CSS">
      <div className="devtools-elements">
        <div className="devtools-pane-bar">
          <span className="devtools-pane-title">Elements</span>
          {selected && (
            <span className="field-helper measured">
              {Math.round(selected.boxModel.width)} × {Math.round(selected.boxModel.height)} px
            </span>
          )}
        </div>

        <div className="devtools-tree-scroll" role="tree" aria-label="Albero DOM">
          {tree ? (
            <DomTreeBranch
              node={tree}
              depth={0}
              expanded={expanded}
              selectedId={selected?.id ?? null}
              hoveredId={hoveredNodeId}
              onToggleExpand={toggleExpand}
              onHoverNode={onHoverNode}
              onSelectNode={onSelectNode}
            />
          ) : (
            <p className="runner-empty">
              Esegui la pagina per ispezionare l’albero DOM.
            </p>
          )}
        </div>

        {selected && selected.breadcrumb.length > 0 && (
          <div className="devtools-breadcrumb" aria-label="Percorso elemento">
            {selected.breadcrumb.map((seg, idx) => (
              <span key={`${seg}-${idx}`} className="devtools-crumb">
                {idx > 0 && <span className="devtools-punct"> › </span>}
                <span>{seg}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="devtools-styles">
        <div className="devtools-pane-bar">
          <div className="runner-tabs" role="tablist" aria-label="Dettagli elemento">
            <button
              type="button"
              role="tab"
              aria-selected={rightTab === "styles"}
              className={`runner-tab ${rightTab === "styles" ? "runner-tab--active" : ""}`}
              onClick={() => setRightTab("styles")}
            >
              Styles
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={rightTab === "computed"}
              className={`runner-tab ${rightTab === "computed" ? "runner-tab--active" : ""}`}
              onClick={() => setRightTab("computed")}
            >
              Computed
            </button>
          </div>

          <input
            type="text"
            className="input devtools-filter-input"
            aria-label="Filtra proprietà CSS"
            placeholder="Filtra…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>

        <div className="devtools-styles-scroll">
          {!selected ? (
            <p className="runner-empty">
              Clicca un elemento nella pagina (con “Ispeziona”) o nell’albero a sinistra.
            </p>
          ) : rightTab === "styles" ? (
            <div className="stack-xs">
              <div className="devtools-rule-block">
                <div className="devtools-rule-sel">
                  element.style <span className="devtools-punct">{"{"}</span>
                </div>
                {filteredInline.length === 0 ? (
                  <div className="devtools-decl-empty">Nessuno stile inline</div>
                ) : (
                  filteredInline.map((d, idx) => (
                    <div key={`${d.prop}-${idx}`} className="devtools-decl">
                      <span className="devtools-prop">{d.prop}</span>
                      <span className="devtools-punct">: </span>
                      {isSafeCssColor(d.value) && (
                        <span
                          className="devtools-swatch"
                          style={{ backgroundColor: d.value }}
                          aria-hidden="true"
                        />
                      )}
                      <span className="devtools-val">{d.value}</span>
                      <span className="devtools-punct">;</span>
                    </div>
                  ))
                )}
                <div className="devtools-punct">{"}"}</div>
              </div>

              {filteredRules.map((rule, rIdx) => (
                <div key={`${rule.selector}-${rIdx}`} className="devtools-rule-block">
                  <div className="devtools-rule-sel">
                    {rule.selector} <span className="devtools-punct">{"{"}</span>
                  </div>
                  {rule.declarations.map((d, dIdx) => (
                    <div key={`${d.prop}-${dIdx}`} className="devtools-decl">
                      <span className="devtools-prop">{d.prop}</span>
                      <span className="devtools-punct">: </span>
                      {isSafeCssColor(d.value) && (
                        <span
                          className="devtools-swatch"
                          style={{ backgroundColor: d.value }}
                          aria-hidden="true"
                        />
                      )}
                      <span className="devtools-val">{d.value}</span>
                      <span className="devtools-punct">;</span>
                    </div>
                  ))}
                  <div className="devtools-punct">{"}"}</div>
                </div>
              ))}

              <BoxModelDiagram box={selected.boxModel} />
            </div>
          ) : (
            <div className="stack-xs">
              <BoxModelDiagram box={selected.boxModel} />
              <div className="devtools-computed-list">
                {filteredComputed.map((d) => (
                  <div key={d.prop} className="devtools-computed-row">
                    <span className="devtools-prop">{d.prop}</span>
                    <span className="devtools-val">
                      {isSafeCssColor(d.value) && (
                        <span
                          className="devtools-swatch"
                          style={{ backgroundColor: d.value }}
                          aria-hidden="true"
                        />
                      )}
                      {d.value}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
