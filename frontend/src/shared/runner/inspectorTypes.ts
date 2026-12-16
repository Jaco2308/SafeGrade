export interface DomTreeNode {
  id: number;
  tag: string;
  idAttr: string;
  classes: string[];
  textPreview: string;
  childCount: number;
  children: DomTreeNode[];
}

export interface BoxModelMetrics {
  width: number;
  height: number;
  margin: [number, number, number, number]; // top, right, bottom, left
  border: [number, number, number, number];
  padding: [number, number, number, number];
}

export interface MatchedCssRule {
  selector: string;
  declarations: Array<{ prop: string; value: string }>;
}

export interface InspectedNodeDetail {
  id: number;
  tag: string;
  idAttr: string;
  classes: string[];
  attributes: Array<{ name: string; value: string }>;
  breadcrumb: string[];
  boxModel: BoxModelMetrics;
  inlineStyle: Array<{ prop: string; value: string }>;
  matchedRules: MatchedCssRule[];
  computedStyles: Array<{ prop: string; value: string }>;
}

export type InspectorCommandPayload =
  | { action: "set-picker"; enabled: boolean }
  | { action: "set-outlines"; enabled: boolean }
  | { action: "hover-node"; nodeId: number | null }
  | { action: "select-node"; nodeId: number }
  | { action: "refresh-tree" };

export type ParentToIframeInspectorCommand = {
  sgInspectCmd: true;
  runId: string;
} & InspectorCommandPayload;
