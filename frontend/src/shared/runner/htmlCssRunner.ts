import type {
  BoxModelMetrics,
  DomTreeNode,
  InspectedNodeDetail,
  MatchedCssRule,
} from "./inspectorTypes";
import type { ConsoleLogEntry, PhpHttpRequestInput } from "./types";

const MAX_FORM_FIELDS = 50;
const MAX_FORM_TOTAL_BYTES = 8 * 1024;
const MAX_DOM_NODES = 350;
const MAX_DOM_DEPTH = 14;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function generateCsprngRunId(): string {
  const bytes = new Uint8Array(16);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Strips `<base>` and `<meta http-equiv="refresh">` tags defensively and prepends a strict
 * inner CSP + isolated console / PHP-form / Chrome-like DOM Inspector script for opaque-origin
 * sandboxed preview frames (`I20`).
 */
export function buildSandboxedHtmlSrcdoc(
  rawHtml: string,
  options: {
    runId: string;
    allowScripts: boolean;
    capturePhpForms?: boolean;
  }
): string {
  const sanitized = rawHtml
    .replace(/<base\b[^>]*>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh\b[^>]*>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*content-security-policy\b[^>]*>/gi, "");

  const csp = options.allowScripts
    ? "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none';"
    : "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none';";

  const cspMeta = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">`;

  const telemetryAndInspectorScript = options.allowScripts
    ? `<script data-sg-internal="1">(function(){
var RUN_ID=${JSON.stringify(options.runId)};
var CAPTURE_FORMS=${options.capturePhpForms ? "true" : "false"};
var sent=0;
function postMsg(payload){
  payload.sgRunner=true;
  payload.runId=RUN_ID;
  try{parent.postMessage(payload,"*");}catch(e){}
}
function fmt(args){
  var out=[];
  for(var i=0;i<args.length;i++){
    var a=args[i];
    if(typeof a==="string"){out.push(a);}
    else{try{out.push(JSON.stringify(a));}catch(e){out.push(String(a));}}
  }
  return out.join(" ").slice(0,4000);
}
function postLog(level,text){
  if(sent>=250)return;
  sent++;
  postMsg({kind:"console",level:level,text:String(text).slice(0,4000)});
}
["log","info","warn","error"].forEach(function(lv){
  var orig=console[lv];
  console[lv]=function(){
    postLog(lv,fmt(arguments));
    if(typeof orig==="function"){try{orig.apply(console,arguments);}catch(e){}}
  };
});
window.addEventListener("error",function(ev){
  postLog("error",(ev.message||"Errore JS")+(ev.lineno?" (riga "+ev.lineno+")":""));
});
window.addEventListener("unhandledrejection",function(ev){
  postLog("error","Promise rifiutata: "+(ev.reason&&ev.reason.message?ev.reason.message:String(ev.reason)));
});
if(CAPTURE_FORMS){
  document.addEventListener("submit",function(ev){
    var form=ev.target;
    if(!form||form.tagName!=="FORM")return;
    ev.preventDefault();
    var method=(form.getAttribute("method")||"GET").toUpperCase()==="POST"?"POST":"GET";
    var fd=new FormData(form);
    var fields={};
    fd.forEach(function(val,key){
      if(typeof val==="string"){fields[String(key)]=val;}
    });
    postMsg({kind:"php-form",method:method,fields:fields});
  },true);
}

/* === SafeGrade Chrome-like Mini-Inspector (strictly confined inside opaque iframe) === */
var idByEl=new WeakMap();
var elById=new Map();
var nextNodeId=1;
var pickerOn=false;
var outlinesOn=false;
var overlayRoot=null;
var marginBox=null;
var borderBox=null;
var paddingBox=null;
var contentBox=null;
var hudBox=null;
var outlineStyleEl=null;
var highlightedEl=null;
var selectedEl=null;

function isInternal(el){
  if(!el||el.nodeType!==1)return true;
  if(el.getAttribute&&el.getAttribute("data-sg-internal")==="1")return true;
  var cur=el.parentElement;
  while(cur){
    if(cur.getAttribute&&cur.getAttribute("data-sg-internal")==="1")return true;
    cur=cur.parentElement;
  }
  return false;
}

function getId(el){
  var id=idByEl.get(el);
  if(!id){
    id=nextNodeId++;
    idByEl.set(el,id);
    elById.set(id,el);
  }
  return id;
}

function pxNum(v){
  var n=parseFloat(v);
  return isFinite(n)?Math.round(n*10)/10:0;
}

function ensureOverlay(){
  if(overlayRoot&&overlayRoot.isConnected)return;
  if(!document.documentElement)return;
  overlayRoot=document.createElement("div");
  overlayRoot.setAttribute("data-sg-internal","1");
  overlayRoot.style.cssText="position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:none;";
  marginBox=document.createElement("div");
  marginBox.setAttribute("data-sg-internal","1");
  marginBox.style.cssText="position:fixed;pointer-events:none;box-sizing:border-box;background:rgba(246,178,107,0.52);";
  borderBox=document.createElement("div");
  borderBox.setAttribute("data-sg-internal","1");
  borderBox.style.cssText="position:fixed;pointer-events:none;box-sizing:border-box;background:rgba(255,229,153,0.58);";
  paddingBox=document.createElement("div");
  paddingBox.setAttribute("data-sg-internal","1");
  paddingBox.style.cssText="position:fixed;pointer-events:none;box-sizing:border-box;background:rgba(147,196,125,0.55);";
  contentBox=document.createElement("div");
  contentBox.setAttribute("data-sg-internal","1");
  contentBox.style.cssText="position:fixed;pointer-events:none;box-sizing:border-box;background:rgba(111,168,220,0.62);";
  hudBox=document.createElement("div");
  hudBox.setAttribute("data-sg-internal","1");
  hudBox.style.cssText="position:fixed;pointer-events:none;padding:3px 7px;border-radius:4px;background:#1e1f24;color:#f3f4f6;font:500 11px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.45);border:1px solid rgba(255,255,255,0.14);max-width:92vw;overflow:hidden;text-overflow:ellipsis;";
  overlayRoot.appendChild(marginBox);
  overlayRoot.appendChild(borderBox);
  overlayRoot.appendChild(paddingBox);
  overlayRoot.appendChild(contentBox);
  overlayRoot.appendChild(hudBox);
  document.documentElement.appendChild(overlayRoot);
}

function hideHighlight(){
  highlightedEl=null;
  if(overlayRoot)overlayRoot.style.display="none";
}

function showHighlight(el){
  if(!el||isInternal(el)||!el.isConnected){hideHighlight();return;}
  ensureOverlay();
  if(!overlayRoot)return;
  highlightedEl=el;
  var r=el.getBoundingClientRect();
  var cs=window.getComputedStyle(el);
  var mt=pxNum(cs.marginTop),mr=pxNum(cs.marginRight),mb=pxNum(cs.marginBottom),ml=pxNum(cs.marginLeft);
  var bt=pxNum(cs.borderTopWidth),br=pxNum(cs.borderRightWidth),bb=pxNum(cs.borderBottomWidth),bl=pxNum(cs.borderLeftWidth);
  var pt=pxNum(cs.paddingTop),pr=pxNum(cs.paddingRight),pb=pxNum(cs.paddingBottom),pl=pxNum(cs.paddingLeft);

  marginBox.style.left=(r.left-ml)+"px";
  marginBox.style.top=(r.top-mt)+"px";
  marginBox.style.width=Math.max(0,r.width+ml+mr)+"px";
  marginBox.style.height=Math.max(0,r.height+mt+mb)+"px";

  borderBox.style.left=r.left+"px";
  borderBox.style.top=r.top+"px";
  borderBox.style.width=Math.max(0,r.width)+"px";
  borderBox.style.height=Math.max(0,r.height)+"px";

  paddingBox.style.left=(r.left+bl)+"px";
  paddingBox.style.top=(r.top+bt)+"px";
  paddingBox.style.width=Math.max(0,r.width-bl-br)+"px";
  paddingBox.style.height=Math.max(0,r.height-bt-bb)+"px";

  contentBox.style.left=(r.left+bl+pl)+"px";
  contentBox.style.top=(r.top+bt+pt)+"px";
  contentBox.style.width=Math.max(0,r.width-bl-br-pl-pr)+"px";
  contentBox.style.height=Math.max(0,r.height-bt-bb-pt-pb)+"px";

  var tag=el.tagName.toLowerCase();
  var idPart=el.id?("#"+el.id):"";
  var clsList=el.classList?Array.prototype.slice.call(el.classList,0,3):[];
  var clsPart=clsList.length?("."+clsList.join(".")):"";
  var dims=Math.round(r.width)+" \\u00d7 "+Math.round(r.height);

  while(hudBox.firstChild)hudBox.removeChild(hudBox.firstChild);
  var sTag=document.createElement("span");
  sTag.style.color="#e879f9";
  sTag.textContent=tag;
  hudBox.appendChild(sTag);
  if(idPart){
    var sId=document.createElement("span");
    sId.style.color="#fbbf24";
    sId.textContent=idPart;
    hudBox.appendChild(sId);
  }
  if(clsPart){
    var sCls=document.createElement("span");
    sCls.style.color="#7dd3fc";
    sCls.textContent=clsPart;
    hudBox.appendChild(sCls);
  }
  var sDim=document.createElement("span");
  sDim.style.color="#9ca3af";
  sDim.textContent="  "+dims;
  hudBox.appendChild(sDim);

  overlayRoot.style.display="block";
  var hudTop=r.top-mt-26;
  if(hudTop<4)hudTop=r.bottom+mb+4;
  if(hudTop>window.innerHeight-28)hudTop=Math.max(4,r.top+4);
  var hudLeft=Math.max(4,Math.min(window.innerWidth-220,r.left-ml));
  hudBox.style.top=hudTop+"px";
  hudBox.style.left=hudLeft+"px";
}

function setOutlines(enabled){
  outlinesOn=!!enabled;
  if(outlinesOn){
    if(!outlineStyleEl||!outlineStyleEl.isConnected){
      outlineStyleEl=document.createElement("style");
      outlineStyleEl.setAttribute("data-sg-internal","1");
      outlineStyleEl.textContent="header:not([data-sg-internal]),nav:not([data-sg-internal]),main:not([data-sg-internal]),section:not([data-sg-internal]),article:not([data-sg-internal]),aside:not([data-sg-internal]),footer:not([data-sg-internal]),div:not([data-sg-internal]),form:not([data-sg-internal]),table:not([data-sg-internal]),ul:not([data-sg-internal]),ol:not([data-sg-internal]),figure:not([data-sg-internal]){outline:1px dashed rgba(96,165,250,0.75) !important;outline-offset:-1px !important;}";
      (document.head||document.documentElement).appendChild(outlineStyleEl);
    }
  }else if(outlineStyleEl&&outlineStyleEl.parentNode){
    outlineStyleEl.parentNode.removeChild(outlineStyleEl);
    outlineStyleEl=null;
  }
}

function serializeTree(){
  var count=0;
  function walk(el,depth){
    if(!el||isInternal(el)||count>=350||depth>14)return null;
    count++;
    var id=getId(el);
    var tag=el.tagName.toLowerCase();
    var text="";
    for(var i=0;i<el.childNodes.length;i++){
      var cn=el.childNodes[i];
      if(cn.nodeType===3){
        var t=(cn.nodeValue||"").replace(/\\s+/g," ").trim();
        if(t){text=t.slice(0,80);break;}
      }
    }
    var kids=[];
    var rawKids=el.children||[];
    var visibleCount=0;
    for(var j=0;j<rawKids.length;j++){
      var ch=rawKids[j];
      if(isInternal(ch))continue;
      visibleCount++;
      var ser=walk(ch,depth+1);
      if(ser)kids.push(ser);
    }
    var cls=el.classList?Array.prototype.slice.call(el.classList,0,8):[];
    return {
      id:id,
      tag:tag,
      idAttr:el.id?String(el.id).slice(0,64):"",
      classes:cls,
      textPreview:text,
      childCount:visibleCount,
      children:kids
    };
  }
  var root=document.documentElement?walk(document.documentElement,0):null;
  postMsg({kind:"dom-tree",tree:root});
}

var COMPUTED_PROPS=[
  "display","position","top","right","bottom","left","z-index","box-sizing",
  "width","height","min-width","max-width","min-height","max-height",
  "margin-top","margin-right","margin-bottom","margin-left",
  "padding-top","padding-right","padding-bottom","padding-left",
  "border-top-width","border-right-width","border-bottom-width","border-left-width",
  "border-top-style","border-top-color","border-radius",
  "background-color","color","font-family","font-size","font-weight","line-height","text-align",
  "flex-direction","flex-wrap","justify-content","align-items","gap",
  "grid-template-columns","grid-template-rows","overflow","opacity","visibility","float"
];

function collectMatchedRules(el){
  var out=[];
  var sheets=document.styleSheets||[];
  function visitRules(rules){
    if(!rules)return;
    for(var i=0;i<rules.length&&out.length<40;i++){
      var rule=rules[i];
      if(rule.type===1){
        try{
          if(el.matches&&el.matches(rule.selectorText)){
            var decls=[];
            var st=rule.style;
            for(var k=0;k<st.length&&decls.length<40;k++){
              var prop=st[k];
              var val=st.getPropertyValue(prop);
              var prio=st.getPropertyPriority(prop);
              decls.push({prop:prop,value:prio?(val+" !"+prio):val});
            }
            if(decls.length>0){
              out.push({selector:String(rule.selectorText).slice(0,160),declarations:decls});
            }
          }
        }catch(e){}
      }else if(rule.type===4){
        try{
          if(window.matchMedia&&window.matchMedia(rule.conditionText||rule.media.mediaText).matches){
            visitRules(rule.cssRules);
          }
        }catch(e){}
      }
    }
  }
  for(var s=0;s<sheets.length;s++){
    var sh=sheets[s];
    if(sh.ownerNode&&isInternal(sh.ownerNode))continue;
    try{visitRules(sh.cssRules);}catch(e){}
  }
  return out;
}

function sendSelectedDetail(el){
  if(!el||isInternal(el)||!el.isConnected)return;
  selectedEl=el;
  var r=el.getBoundingClientRect();
  var cs=window.getComputedStyle(el);
  var mt=pxNum(cs.marginTop),mr=pxNum(cs.marginRight),mb=pxNum(cs.marginBottom),ml=pxNum(cs.marginLeft);
  var bt=pxNum(cs.borderTopWidth),br=pxNum(cs.borderRightWidth),bb=pxNum(cs.borderBottomWidth),bl=pxNum(cs.borderLeftWidth);
  var pt=pxNum(cs.paddingTop),pr=pxNum(cs.paddingRight),pb=pxNum(cs.paddingBottom),pl=pxNum(cs.paddingLeft);
  var cw=Math.max(0,Math.round((r.width-bl-br-pl-pr)*10)/10);
  var ch=Math.max(0,Math.round((r.height-bt-bb-pt-pb)*10)/10);

  var attrs=[];
  if(el.attributes){
    for(var a=0;a<el.attributes.length&&attrs.length<16;a++){
      var at=el.attributes[a];
      if(at.name==="data-sg-internal")continue;
      attrs.push({name:at.name.slice(0,48),value:String(at.value).slice(0,160)});
    }
  }

  var crumb=[];
  var cur=el;
  while(cur&&cur.nodeType===1&&crumb.length<12){
    var lbl=cur.tagName.toLowerCase();
    if(cur.id)lbl+="#"+cur.id;
    else if(cur.classList&&cur.classList.length>0)lbl+="."+cur.classList[0];
    crumb.unshift(lbl);
    cur=cur.parentElement;
  }

  var inlineStyle=[];
  if(el.style){
    for(var j=0;j<el.style.length&&inlineStyle.length<30;j++){
      var p=el.style[j];
      inlineStyle.push({prop:p,value:el.style.getPropertyValue(p)});
    }
  }

  var computed=[];
  for(var c=0;c<COMPUTED_PROPS.length;c++){
    var cp=COMPUTED_PROPS[c];
    var cv=cs.getPropertyValue(cp);
    if(cv!=="")computed.push({prop:cp,value:cv.slice(0,160)});
  }

  postMsg({
    kind:"node-selected",
    detail:{
      id:getId(el),
      tag:el.tagName.toLowerCase(),
      idAttr:el.id?String(el.id).slice(0,64):"",
      classes:el.classList?Array.prototype.slice.call(el.classList,0,8):[],
      attributes:attrs,
      breadcrumb:crumb,
      boxModel:{
        width:cw,
        height:ch,
        margin:[mt,mr,mb,ml],
        border:[bt,br,bb,bl],
        padding:[pt,pr,pb,pl]
      },
      inlineStyle:inlineStyle,
      matchedRules:collectMatchedRules(el),
      computedStyles:computed
    }
  });
}

document.addEventListener("mousemove",function(ev){
  if(!pickerOn)return;
  var target=document.elementFromPoint(ev.clientX,ev.clientY);
  if(!target||isInternal(target)){hideHighlight();return;}
  if(target!==highlightedEl){
    showHighlight(target);
    postMsg({kind:"inspector-hover",nodeId:getId(target)});
  }
},true);

document.addEventListener("mouseleave",function(){
  if(pickerOn)hideHighlight();
},true);

document.addEventListener("click",function(ev){
  if(!pickerOn)return;
  ev.preventDefault();
  ev.stopPropagation();
  var target=document.elementFromPoint(ev.clientX,ev.clientY);
  pickerOn=false;
  postMsg({kind:"picker-state",enabled:false});
  if(target&&!isInternal(target)){
    showHighlight(target);
    sendSelectedDetail(target);
  }else{
    hideHighlight();
  }
},true);

document.addEventListener("keydown",function(ev){
  if(ev.key==="Escape"){
    if(pickerOn){
      pickerOn=false;
      hideHighlight();
      postMsg({kind:"picker-state",enabled:false});
    }else if(highlightedEl){
      hideHighlight();
    }
  }
},true);

window.addEventListener("scroll",function(){
  if(highlightedEl)showHighlight(highlightedEl);
},true);

window.addEventListener("resize",function(){
  if(highlightedEl)showHighlight(highlightedEl);
});

window.addEventListener("message",function(ev){
  if(ev.source!==window.parent)return;
  var d=ev.data;
  if(!d||d.sgInspectCmd!==true||d.runId!==RUN_ID)return;
  if(d.action==="set-picker"){
    pickerOn=!!d.enabled;
    if(!pickerOn&&!selectedEl)hideHighlight();
  }else if(d.action==="set-outlines"){
    setOutlines(!!d.enabled);
  }else if(d.action==="hover-node"){
    if(d.nodeId==null){
      hideHighlight();
    }else{
      var el=elById.get(d.nodeId);
      if(el)showHighlight(el);
    }
  }else if(d.action==="select-node"){
    var sel=elById.get(d.nodeId);
    if(sel){
      showHighlight(sel);
      sendSelectedDetail(sel);
    }
  }else if(d.action==="refresh-tree"){
    serializeTree();
    if(selectedEl&&selectedEl.isConnected){
      sendSelectedDetail(selectedEl);
    }else if(document.body){
      sendSelectedDetail(document.body);
    }
  }
});

var treeTimer=null;
var moAttached=false;
function scheduleTree(){
  if(treeTimer)clearTimeout(treeTimer);
  treeTimer=setTimeout(function(){
    serializeTree();
  },120);
}
function initInspector(){
  serializeTree();
  if(!moAttached&&document.body){
    moAttached=true;
    try{
      var mo=new MutationObserver(function(muts){
        for(var i=0;i<muts.length;i++){
          if(!isInternal(muts[i].target)){scheduleTree();break;}
        }
      });
      mo.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["id","class","style"]});
    }catch(e){}
  }
}
document.addEventListener("DOMContentLoaded",initInspector);
window.addEventListener("load",initInspector);
setTimeout(initInspector,0);
})();</script>`
    : "";

  const headInject = `${cspMeta}${telemetryAndInspectorScript}`;
  if (/<head\b[^>]*>/i.test(sanitized)) {
    return sanitized.replace(/<head\b[^>]*>/i, (m) => `${m}${headInject}`);
  }
  if (/<html\b[^>]*>/i.test(sanitized)) {
    return sanitized.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${headInject}</head>`);
  }
  return `<!doctype html><html lang="it"><head>${headInject}</head><body>${sanitized}</body></html>`;
}

export type ValidatedIframeEvent =
  | { kind: "console"; entry: ConsoleLogEntry }
  | { kind: "php-form"; request: PhpHttpRequestInput }
  | { kind: "dom-tree"; tree: DomTreeNode | null }
  | { kind: "node-selected"; detail: InspectedNodeDetail }
  | { kind: "picker-state"; enabled: boolean }
  | { kind: "inspector-hover"; nodeId: number | null };

function sanitizeStr(val: unknown, maxLen: number): string {
  return typeof val === "string" ? val.slice(0, maxLen) : "";
}

function sanitizeNum(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function sanitizeQuad(val: unknown): [number, number, number, number] {
  if (!Array.isArray(val) || val.length < 4) return [0, 0, 0, 0];
  return [
    sanitizeNum(val[0]),
    sanitizeNum(val[1]),
    sanitizeNum(val[2]),
    sanitizeNum(val[3]),
  ];
}

function sanitizeDomTree(
  raw: unknown,
  state: { count: number },
  depth: number
): DomTreeNode | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (depth > MAX_DOM_DEPTH || state.count >= MAX_DOM_NODES) return null;
  const obj = raw as Record<string, unknown>;
  const id = sanitizeNum(obj.id);
  const tag = sanitizeStr(obj.tag, 40).replace(/[^a-zA-Z0-9:-]/g, "");
  if (!id || !tag) return null;
  state.count += 1;

  const classes = Array.isArray(obj.classes)
    ? obj.classes
        .slice(0, 8)
        .filter((c): c is string => typeof c === "string")
        .map((c) => c.slice(0, 64))
    : [];

  const children: DomTreeNode[] = [];
  if (Array.isArray(obj.children)) {
    for (const child of obj.children) {
      if (state.count >= MAX_DOM_NODES) break;
      const parsed = sanitizeDomTree(child, state, depth + 1);
      if (parsed) children.push(parsed);
    }
  }

  return {
    id,
    tag,
    idAttr: sanitizeStr(obj.idAttr, 64),
    classes,
    textPreview: sanitizeStr(obj.textPreview, 80),
    childCount: Math.max(children.length, Math.floor(sanitizeNum(obj.childCount))),
    children,
  };
}

function sanitizeDecls(
  raw: unknown,
  maxItems: number
): Array<{ prop: string; value: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ prop: string; value: string }> = [];
  for (const item of raw.slice(0, maxItems)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const prop = sanitizeStr(rec.prop, 64);
    if (!prop || FORBIDDEN_KEYS.has(prop)) continue;
    out.push({ prop, value: sanitizeStr(rec.value, 180) });
  }
  return out;
}

function sanitizeInspectedDetail(raw: unknown): InspectedNodeDetail | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = sanitizeNum(obj.id);
  const tag = sanitizeStr(obj.tag, 40).replace(/[^a-zA-Z0-9:-]/g, "");
  if (!id || !tag) return null;

  const bmRaw =
    obj.boxModel && typeof obj.boxModel === "object"
      ? (obj.boxModel as Record<string, unknown>)
      : {};
  const boxModel: BoxModelMetrics = {
    width: Math.max(0, sanitizeNum(bmRaw.width)),
    height: Math.max(0, sanitizeNum(bmRaw.height)),
    margin: sanitizeQuad(bmRaw.margin),
    border: sanitizeQuad(bmRaw.border),
    padding: sanitizeQuad(bmRaw.padding),
  };

  const attributes: Array<{ name: string; value: string }> = [];
  if (Array.isArray(obj.attributes)) {
    for (const item of obj.attributes.slice(0, 16)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const name = sanitizeStr(rec.name, 48);
      if (!name || FORBIDDEN_KEYS.has(name)) continue;
      attributes.push({ name, value: sanitizeStr(rec.value, 160) });
    }
  }

  const matchedRules: MatchedCssRule[] = [];
  if (Array.isArray(obj.matchedRules)) {
    for (const rule of obj.matchedRules.slice(0, 40)) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
      const rec = rule as Record<string, unknown>;
      const selector = sanitizeStr(rec.selector, 160);
      if (!selector) continue;
      matchedRules.push({
        selector,
        declarations: sanitizeDecls(rec.declarations, 40),
      });
    }
  }

  return {
    id,
    tag,
    idAttr: sanitizeStr(obj.idAttr, 64),
    classes: Array.isArray(obj.classes)
      ? obj.classes
          .slice(0, 8)
          .filter((c): c is string => typeof c === "string")
          .map((c) => c.slice(0, 64))
      : [],
    attributes,
    breadcrumb: Array.isArray(obj.breadcrumb)
      ? obj.breadcrumb
          .slice(0, 12)
          .filter((b): b is string => typeof b === "string")
          .map((b) => b.slice(0, 80))
      : [tag],
    boxModel,
    inlineStyle: sanitizeDecls(obj.inlineStyle, 30),
    matchedRules,
    computedStyles: sanitizeDecls(obj.computedStyles, 60),
  };
}

/**
 * Strictly validates messages arriving from the sandboxed preview iframe (`I20`, `CLIENT-SIDE.md`):
 * requires opaque origin `"null"`, exact `event.source === iframe.contentWindow`, matching CSPRNG `runId`,
 * bounded fields/DOM depth, and prototype-pollution key filtering.
 */
export function validateIframeMessage(
  event: MessageEvent,
  expectedWindow: Window | null,
  expectedRunId: string
): ValidatedIframeEvent | null {
  if (!expectedWindow || !expectedRunId) return null;
  if (event.origin !== "null") return null;
  if (event.source !== expectedWindow) return null;

  const data = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.sgRunner !== true || data.runId !== expectedRunId) return null;

  if (data.kind === "console") {
    const lv = data.level;
    if (lv !== "log" && lv !== "info" && lv !== "warn" && lv !== "error") return null;
    if (typeof data.text !== "string") return null;
    return {
      kind: "console",
      entry: { level: lv, text: data.text.slice(0, 4000) },
    };
  }

  if (data.kind === "php-form") {
    const method = data.method === "POST" ? "POST" : "GET";
    const rawFields = data.fields;
    if (!rawFields || typeof rawFields !== "object" || Array.isArray(rawFields)) return null;

    const params: Record<string, string> = Object.create(null);
    let count = 0;
    let totalBytes = 0;
    for (const key of Object.keys(rawFields)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (count >= MAX_FORM_FIELDS) break;
      const val = rawFields[key];
      if (typeof val !== "string") continue;
      const cleanKey = key.slice(0, 128);
      const cleanVal = val.slice(0, 2048);
      totalBytes += cleanKey.length + cleanVal.length;
      if (totalBytes > MAX_FORM_TOTAL_BYTES) break;
      params[cleanKey] = cleanVal;
      count += 1;
    }
    return { kind: "php-form", request: { method, params } };
  }

  if (data.kind === "dom-tree") {
    const tree = sanitizeDomTree(data.tree, { count: 0 }, 0);
    return { kind: "dom-tree", tree };
  }

  if (data.kind === "node-selected") {
    const detail = sanitizeInspectedDetail(data.detail);
    if (!detail) return null;
    return { kind: "node-selected", detail };
  }

  if (data.kind === "picker-state") {
    return { kind: "picker-state", enabled: Boolean(data.enabled) };
  }

  if (data.kind === "inspector-hover") {
    const nodeId =
      typeof data.nodeId === "number" && Number.isFinite(data.nodeId)
        ? data.nodeId
        : null;
    return { kind: "inspector-hover", nodeId };
  }

  return null;
}
