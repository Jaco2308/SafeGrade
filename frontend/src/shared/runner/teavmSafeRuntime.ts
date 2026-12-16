/**
 * CSP-safe TeaVM WasmGC runtime loader for SafeGrade.
 *
 * Unlike upstream `compiler.wasm-runtime.js`, this implementation contains:
 * - ZERO `new Function(...)` or `eval(...)` calls (compatible with strict `script-src 'self' 'wasm-unsafe-eval'`)
 * - ZERO `fetch(...)` or dynamic `import(...)` calls (compatible with `connect-src 'none'`)
 * - Strict global allowlist for TeaVM JSO property lookups
 */

export interface TeaVmProgram {
  exports: Record<string, unknown>;
  instance: WebAssembly.Instance;
  module: WebAssembly.Module;
}

export interface TeaVmLoadOptions {
  installImports?: (imports: Record<string, Record<string, unknown>>) => void;
  memory?: {
    minSize?: number;
    maxSize?: number;
  };
}

const SAFE_GLOBALS: Record<string, unknown> = Object.assign(Object.create(null), {
  Object,
  Array,
  String,
  Number,
  Boolean,
  Math,
  Date,
  JSON,
  Map,
  Set,
  WeakMap,
  WeakSet,
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  DataView,
  ArrayBuffer,
  Error,
  TypeError,
  RangeError,
  SyntaxError,
  RegExp,
  Promise,
  Symbol,
  BigInt,
  console,
  undefined,
  NaN,
  Infinity,
  isNaN,
  isFinite,
  parseInt,
  parseFloat,
  encodeURIComponent,
  decodeURIComponent,
  setTimeout,
  clearTimeout,
});

function lookupSafeGlobal(name: string): unknown {
  if (Object.prototype.hasOwnProperty.call(SAFE_GLOBALS, name)) {
    return SAFE_GLOBALS[name];
  }
  const parts = name.split(".");
  if (parts.length > 1 && Object.prototype.hasOwnProperty.call(SAFE_GLOBALS, parts[0])) {
    let cur: unknown = SAFE_GLOBALS[parts[0]];
    for (let i = 1; i < parts.length; i += 1) {
      const key = parts[i];
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        return undefined;
      }
      if (cur == null || (typeof cur !== "object" && typeof cur !== "function")) {
        return undefined;
      }
      cur = (cur as Record<string, unknown>)[key];
    }
    return cur;
  }
  return undefined;
}

const JAVA_EXCEPTION_SYM = Symbol("javaException");

interface RuntimeContext {
  exports: Record<string, unknown> | null;
  userExports: Record<string, unknown>;
}

class TeaVmJavaError extends Error {
  private ctx: RuntimeContext;
  [JAVA_EXCEPTION_SYM]: unknown;

  constructor(ctx: RuntimeContext, javaEx: unknown) {
    super();
    this.ctx = ctx;
    this[JAVA_EXCEPTION_SYM] = javaEx;
    const setJs = ctx.exports?.["teavm.setJsException"];
    if (typeof setJs === "function") {
      (setJs as (j: unknown, e: Error) => void)(javaEx, this);
    }
  }

  get message(): string {
    const exp = this.ctx.exports;
    if (!exp) return "(eccezione Java)";
    const stringToJs = exp["teavm.stringToJs"];
    const exMsg = exp["teavm.exceptionMessage"];
    const exToStr = exp["teavm.exceptionToString"];
    if (typeof stringToJs === "function") {
      if (typeof exMsg === "function") {
        const msg = (exMsg as (j: unknown) => unknown)(this[JAVA_EXCEPTION_SYM]);
        if (msg != null) return String((stringToJs as (s: unknown) => unknown)(msg));
      }
      if (typeof exToStr === "function") {
        const str = (exToStr as (j: unknown) => unknown)(this[JAVA_EXCEPTION_SYM]);
        if (str != null) return String((stringToJs as (s: unknown) => unknown)(str));
      }
    }
    return "(eccezione Java)";
  }
}

let jsStringBuiltinsPromise: Promise<boolean> | null = null;

function supportsJsStringBuiltins(): Promise<boolean> {
  if (!jsStringBuiltinsPromise) {
    jsStringBuiltinsPromise = (async () => {
      const probe = new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 1, 127, 1, 100, 111, 2, 31, 1, 14, 119, 97,
        115, 109, 58, 106, 115, 45, 115, 116, 114, 105, 110, 103, 12, 102, 114, 111, 109, 67,
        104, 97, 114, 67, 111, 100, 101, 0, 0, 3, 1, 0, 5, 4, 1, 1, 0, 0, 7, 10, 1, 6, 109,
        101, 109, 111, 114, 121, 2, 0, 10, 129, 128, 128, 0, 0,
      ]);
      try {
        const mod = await (
          WebAssembly.compile as (
            bytes: BufferSource,
            options?: Record<string, unknown>
          ) => Promise<WebAssembly.Module>
        )(probe, { builtins: ["js-string"] });
        await WebAssembly.instantiate(mod, {});
        return true;
      } catch {
        return false;
      }
    })();
  }
  return jsStringBuiltinsPromise;
}

function alignUp(val: number, shift: number): number {
  return (((val - 1) >> shift) + 1) << shift;
}

function readMemoryRequirements(mod: WebAssembly.Module): {
  dataSize?: number;
  min?: number;
  shared?: boolean;
} {
  const sections = WebAssembly.Module.customSections(mod, "teavm.memoryRequirements");
  if (sections.length !== 1) return {};
  return JSON.parse(new TextDecoder().decode(sections[0])) as {
    dataSize?: number;
    min?: number;
    shared?: boolean;
  };
}

/**
 * Matches known static TeaVM @JSBody helpers without `new Function`.
 */
function compileSafeJsBody(
  wrapCallFromJavaToJs: (fn: () => unknown) => unknown,
  paramNames: string[],
  rawBody: string
): (...args: unknown[]) => unknown {
  const body = rawBody.trim().replace(/\s+/g, " ");

  if (body === "return Object.create(null);" || body === "return Object.create(null)") {
    return () => wrapCallFromJavaToJs(() => Object.create(null));
  }
  if (body === "return {};" || body === "return {}") {
    return () => wrapCallFromJavaToJs(() => ({}));
  }
  if (body === "return [];" || body === "return []") {
    return () => wrapCallFromJavaToJs(() => []);
  }
  if (body === "return Date.now();" || body === "return Date.now()") {
    return () => wrapCallFromJavaToJs(() => Date.now());
  }
  if (body === "return Math.random();" || body === "return Math.random()") {
    return () => wrapCallFromJavaToJs(() => Math.random());
  }
  if (body === "return globalThis;" || body === "return window;" || body === "return self;") {
    return () => wrapCallFromJavaToJs(() => SAFE_GLOBALS);
  }

  // Identity: `return <param>;`
  const identMatch = /^return ([A-Za-z_$][A-Za-z0-9_$]*);?$/.exec(body);
  if (identMatch) {
    const idx = paramNames.indexOf(identMatch[1]);
    if (idx >= 0) {
      return (...args: unknown[]) => args[idx];
    }
    if (identMatch[1] === "null") return () => null;
    if (identMatch[1] === "undefined") return () => undefined;
    if (identMatch[1] === "true") return () => true;
    if (identMatch[1] === "false") return () => false;
  }

  // `return new Array(<param>);`
  const newArrayMatch = /^return new Array\(([A-Za-z_$][A-Za-z0-9_$]*)\);?$/.exec(body);
  if (newArrayMatch) {
    const idx = paramNames.indexOf(newArrayMatch[1]);
    if (idx >= 0) {
      return (...args: unknown[]) =>
        wrapCallFromJavaToJs(() => new Array(Number(args[idx]) || 0));
    }
  }

  // TeaVM main completion callback: `{if(typeof callback==='function'){callback();}}`
  const cbMatch =
    /^\{?\s*if\s*\(\s*typeof ([A-Za-z_$][A-Za-z0-9_$]*)\s*===\s*['"]function['"]\s*\)\s*\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\(\);\s*\}\s*\}?$/.exec(
      body
    );
  if (cbMatch && cbMatch[1] === cbMatch[2]) {
    const idx = paramNames.indexOf(cbMatch[1]);
    if (idx >= 0) {
      return (...args: unknown[]) =>
        wrapCallFromJavaToJs(() => {
          const cb = args[idx];
          if (typeof cb === "function") {
            (cb as () => void)();
          }
          return undefined;
        });
    }
  }

  // Property read: `return <p0>[<p1>];`
  const getIdxMatch = /^return ([A-Za-z_$][A-Za-z0-9_$]*)\[([A-Za-z_$][A-Za-z0-9_$]*)\];?$/.exec(
    body
  );
  if (getIdxMatch) {
    const oIdx = paramNames.indexOf(getIdxMatch[1]);
    const kIdx = paramNames.indexOf(getIdxMatch[2]);
    if (oIdx >= 0 && kIdx >= 0) {
      return (...args: unknown[]) =>
        wrapCallFromJavaToJs(() => (args[oIdx] as Record<string, unknown>)[String(args[kIdx])]);
    }
  }

  // Property write: `<p0>[<p1>] = <p2>;`
  const setIdxMatch =
    /^([A-Za-z_$][A-Za-z0-9_$]*)\[([A-Za-z_$][A-Za-z0-9_$]*)\]\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*);?$/.exec(
      body
    );
  if (setIdxMatch) {
    const oIdx = paramNames.indexOf(setIdxMatch[1]);
    const kIdx = paramNames.indexOf(setIdxMatch[2]);
    const vIdx = paramNames.indexOf(setIdxMatch[3]);
    if (oIdx >= 0 && kIdx >= 0 && vIdx >= 0) {
      return (...args: unknown[]) =>
        wrapCallFromJavaToJs(() => {
          const key = String(args[kIdx]);
          if (key === "__proto__" || key === "constructor" || key === "prototype") {
            return undefined;
          }
          (args[oIdx] as Record<string, unknown>)[key] = args[vIdx];
          return undefined;
        });
    }
  }

  // `return typeof <param>;`
  const typeofMatch = /^return typeof ([A-Za-z_$][A-Za-z0-9_$]*);?$/.exec(body);
  if (typeofMatch) {
    const idx = paramNames.indexOf(typeofMatch[1]);
    if (idx >= 0) {
      return (...args: unknown[]) => typeof args[idx];
    }
  }

  // Safe fallback for unsupported JSBody interop inside student Java code
  return () => {
    throw new Error("JSBody dinamico non consentito nella sandbox SafeGrade.");
  };
}

function buildDefaultImports(
  imports: Record<string, Record<string, unknown>>,
  userExports: Record<string, unknown>,
  hasStringBuiltins: boolean
): { supplyExports: (exp: Record<string, unknown>) => void } {
  const ctx: RuntimeContext = { exports: null, userExports };

  if (!hasStringBuiltins) {
    imports["wasm:js-string"] = {
      fromCharCode: (c: number) => String.fromCharCode(c),
      fromCharCodeArray: () => {
        throw new Error("Not supported");
      },
      intoCharCodeArray: () => {
        throw new Error("Not supported");
      },
      concat: (a: string, b: string) => a + b,
      charCodeAt: (s: string, i: number) => s.charCodeAt(i),
      length: (s: string) => s.length,
      substring: (s: string, a: number, b: number) => s.substring(a, b),
    };
  }

  imports.teavmDate = {
    currentTimeMillis: () => Date.now(),
    dateToString: (ts: number) => new Date(ts).toString(),
    getYear: (ts: number) => new Date(ts).getFullYear(),
    setYear: (ts: number, y: number) => {
      const d = new Date(ts);
      d.setFullYear(y);
      return d.getTime();
    },
    getMonth: (ts: number) => new Date(ts).getMonth(),
    setMonth: (ts: number, m: number) => {
      const d = new Date(ts);
      d.setMonth(m);
      return d.getTime();
    },
    getDate: (ts: number) => new Date(ts).getDate(),
    setDate: (ts: number, day: number) => {
      const d = new Date(ts);
      d.setDate(day);
      return d.getTime();
    },
    create: (y: number, m: number, d: number, h: number, min: number, s: number) =>
      new Date(y, m, d, h, min, s).getTime(),
    createFromUTC: (y: number, m: number, d: number, h: number, min: number, s: number) =>
      Date.UTC(y, m, d, h, min, s),
  };

  imports.teavmConsole = {
    readStdin: () => -1,
    putcharStderr: () => {},
    putcharStdout: () => {},
  };

  const stackRe = /.+:wasm-function\[[0-9]+]:0x([0-9a-f]+).*/;
  const valRegistry = new FinalizationRegistry<{ queue: unknown; ref: unknown }>((held) => {
    const report = ctx.exports?.["teavm.reportGarbageCollectedValue"];
    if (typeof report === "function") {
      (report as (q: unknown, r: unknown) => void)(held.queue, held.ref);
    }
  });
  const strRegistry = new FinalizationRegistry<unknown>((held) => {
    const report = ctx.exports?.["teavm.reportGarbageCollectedString"];
    if (typeof report === "function") {
      (report as (t: unknown) => void)(held);
    }
  });

  imports.teavm = {
    createWeakRef(target: WeakKey, ref: unknown, queue: unknown) {
      if (queue !== null) {
        valRegistry.register(target, { ref, queue });
      }
      return new WeakRef(target);
    },
    deref(wr: WeakRef<WeakKey>) {
      const v = wr.deref();
      return v !== undefined ? v : null;
    },
    createStringWeakRef(target: WeakKey, token: unknown) {
      strRegistry.register(target, token);
      return new WeakRef(target);
    },
    stringDeref(wr: WeakRef<WeakKey>) {
      return wr.deref();
    },
    takeStackTrace() {
      const stack = new Error().stack ?? "";
      const frames: number[] = [];
      for (const line of stack.split("\n")) {
        const m = stackRe.exec(line);
        if (m && m[1]) frames.push(parseInt(m[1], 16));
      }
      return {
        getStack: () =>
          frames.map((line) => ({
            className: "java.lang.Throwable",
            method: "wasm",
            file: "Main.java",
            line,
          })),
      };
    },
    decorateException(javaEx: unknown) {
      new TeaVmJavaError(ctx, javaEx);
    },
  };

  imports.teavmAsync = {
    offer(id: unknown, cb: (x: unknown) => void, targetTime: number) {
      const delay = Math.max(0, targetTime - Date.now());
      return setTimeout(() => cb(id), delay);
    },
    kill(timer: ReturnType<typeof setTimeout>) {
      clearTimeout(timer);
    },
  };

  imports.teavmMath = Math as unknown as Record<string, unknown>;

  // TeaVM JSO bridge (100% eval-free)
  const javaObjSym = Symbol("javaObject");
  const fnCacheSym = Symbol("functions");
  const fnOriginSym = Symbol("functionOrigin");
  const markerSym = Symbol("wrapperCallMarker");
  const javaToJsCache = new WeakMap<object, WeakRef<object>>();
  const jsToJavaObj = new WeakMap<object, WeakRef<object>>();
  const jsToJavaPrim = new Map<unknown, WeakRef<object>>();
  const primRegistry = new FinalizationRegistry<unknown>((k) => jsToJavaPrim.delete(k));
  const hashMap = new WeakMap<object, number>();
  let hashSeed = 2463534242;
  const nextHash = () => {
    let x = hashSeed;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    hashSeed = x;
    return x;
  };

  const wrapJsException = (e: unknown): unknown => {
    if (e && typeof e === "object" && JAVA_EXCEPTION_SYM in e) {
      return (e as Record<symbol, unknown>)[JAVA_EXCEPTION_SYM];
    }
    return (ctx.exports!["teavm.js.wrapException"] as (ex: unknown) => unknown)(e);
  };

  const rethrowJsAsJava = (e: unknown): never => {
    (ctx.exports!["teavm.js.throwException"] as (ex: unknown) => void)(wrapJsException(e));
    throw e;
  };

  const extractJsException = (e: unknown): unknown =>
    (ctx.exports!["teavm.js.extractException"] as (ex: unknown) => unknown)(e);

  const convertJavaException = (e: unknown): unknown => {
    const WasmEx = (
      WebAssembly as unknown as {
        Exception?: new (...a: unknown[]) => {
          is: (tag: unknown) => boolean;
          getArg: (tag: unknown, idx: number) => unknown;
        };
      }
    ).Exception;
    if (WasmEx && e instanceof WasmEx) {
      const tag = ctx.exports!["teavm.javaException"];
      const getJs = ctx.exports!["teavm.getJsException"] as (o: unknown) => unknown;
      if (e.is(tag)) {
        const obj = e.getArg(tag, 0);
        const extracted = extractJsException(obj);
        if (extracted !== null) return extracted;
        let jsErr = getJs(obj);
        if (typeof jsErr === "undefined") {
          jsErr = new TeaVmJavaError(ctx, obj);
        }
        return jsErr;
      }
    }
    return e;
  };

  const rethrowJavaAsJs = (e: unknown): never => {
    throw convertJavaException(e);
  };

  const wrapCallFromJavaToJs = (fn: () => unknown): unknown => {
    try {
      return fn();
    } catch (e) {
      return rethrowJsAsJava(e);
    }
  };

  const makeWrappedFn = (fn: (...a: unknown[]) => unknown, isVarargs: boolean) => {
    const arity = fn.length;
    return function (...args: unknown[]) {
      try {
        if (isVarargs && arity > 0) {
          const fixed = args.slice(0, arity - 1);
          while (fixed.length < arity - 1) fixed.push(undefined);
          fixed.push(args.slice(arity - 1));
          return fn(...fixed);
        }
        return fn(...args);
      } catch (e) {
        return rethrowJavaAsJs(e);
      }
    };
  };

  const makeWrappedMethod = (fn: (...a: unknown[]) => unknown, isVarargs: boolean) => {
    const paramCount = Math.max(0, fn.length - 1);
    return function (this: unknown, ...args: unknown[]) {
      try {
        if (isVarargs && paramCount > 0) {
          const fixed = args.slice(0, paramCount - 1);
          while (fixed.length < paramCount - 1) fixed.push(undefined);
          fixed.push(args.slice(paramCount - 1));
          return fn(this, ...fixed);
        }
        return fn(this, ...args);
      } catch (e) {
        return rethrowJavaAsJs(e);
      }
    };
  };

  const sanitizeIdent = (raw: string): string => {
    const s = raw || "JavaObject";
    return s.replace(/[^A-Za-z0-9_$]/g, "_");
  };

  const setProperty = (obj: Record<string, unknown> | null, prop: string, val: unknown) => {
    if (obj === null) {
      // Disallow global mutation from sandboxed Java
      return;
    }
    if (prop === "__proto__" || prop === "constructor" || prop === "prototype") return;
    obj[prop] = val;
  };

  const getProperty = (obj: Record<string, unknown> | null, prop: string) => {
    try {
      return obj !== null ? obj[prop] : lookupSafeGlobal(prop);
    } catch (e) {
      return rethrowJsAsJava(e);
    }
  };

  const jso: Record<string, unknown> = {
    stringBuiltinsSupported: () => hasStringBuiltins,
    isUndefined: (v: unknown) => typeof v === "undefined",
    emptyArray: () => [],
    appendToArray: (arr: unknown[], v: unknown) => arr.push(v),
    unwrapBoolean: (v: unknown) => (v ? 1 : 0),
    wrapBoolean: (v: unknown) => !!v,
    getProperty,
    setProperty,
    setPropertyPure: setProperty,
    global(name: string) {
      try {
        return lookupSafeGlobal(name);
      } catch (e) {
        return rethrowJsAsJava(e);
      }
    },
    createClass(
      rawName: string | null,
      parent: ((javaObj: unknown) => void) & { prototype: object } | null,
      ctor: ((...args: unknown[]) => unknown) | null
    ) {
      const className = sanitizeIdent(rawName ?? "JavaObject");
      let initSelf: (this: Record<symbol, unknown>, javaObj: unknown) => void;
      if (parent === null) {
        initSelf = function (javaObj: unknown) {
          this[javaObjSym] = javaObj;
          this[fnCacheSym] = null;
        };
      } else {
        initSelf = function (javaObj: unknown) {
          parent.call(this, javaObj);
        };
      }
      const exportedCtor = function (
        this: Record<symbol, unknown>,
        marker: unknown,
        javaObj: unknown
      ) {
        if (marker === markerSym) {
          initSelf.call(this, javaObj);
          return undefined;
        }
        if (ctor === null) {
          throw new Error("Questa classe non può essere istanziata direttamente.");
        }
        try {
          // eslint-disable-next-line prefer-rest-params
          return ctor.apply(null, Array.from(arguments));
        } catch (e) {
          return rethrowJavaAsJs(e);
        }
      };
      Object.defineProperty(exportedCtor, "name", { value: className });
      exportedCtor.prototype = Object.create(parent ? parent.prototype : Object.prototype);
      exportedCtor.prototype.constructor = exportedCtor;

      const internalCtor = function (this: Record<symbol, unknown>, javaObj: unknown) {
        return exportedCtor.call(this, markerSym, javaObj);
      } as unknown as Record<symbol, unknown> & { prototype: object };
      Object.defineProperty(internalCtor, "name", { value: className });
      internalCtor[markerSym] = exportedCtor;
      internalCtor.prototype = exportedCtor.prototype;
      return internalCtor;
    },
    exportClass: (cls: Record<symbol, unknown>) => cls[markerSym],
    defineMethod(
      cls: { prototype: Record<string, unknown> },
      name: string,
      fn: (...args: unknown[]) => unknown,
      isVarargs: boolean
    ) {
      cls.prototype[name] = makeWrappedMethod(fn, isVarargs);
    },
    defineStaticMethod(
      cls: Record<string, unknown>,
      name: string,
      fn: (...args: unknown[]) => unknown,
      isVarargs: boolean
    ) {
      cls[name] = makeWrappedFn(fn, isVarargs);
    },
    defineFunction: makeWrappedFn,
    defineProperty(
      cls: { prototype: object },
      name: string,
      getter: (self: unknown) => unknown,
      setter: ((self: unknown, v: unknown) => void) | null
    ) {
      const desc: PropertyDescriptor = {
        get() {
          try {
            return getter(this);
          } catch (e) {
            return rethrowJavaAsJs(e);
          }
        },
      };
      if (setter !== null) {
        desc.set = function (v: unknown) {
          try {
            setter(this, v);
          } catch (e) {
            rethrowJavaAsJs(e);
          }
        };
      }
      Object.defineProperty(cls.prototype, name, desc);
    },
    defineStaticProperty(
      cls: object,
      name: string,
      getter: () => unknown,
      setter: ((v: unknown) => void) | null
    ) {
      const desc: PropertyDescriptor = {
        get() {
          try {
            return getter();
          } catch (e) {
            return rethrowJavaAsJs(e);
          }
        },
      };
      if (setter !== null) {
        desc.set = function (v: unknown) {
          try {
            setter(v);
          } catch (e) {
            rethrowJavaAsJs(e);
          }
        };
      }
      Object.defineProperty(cls, name, desc);
    },
    javaObjectToJS(javaObj: object | null, Ctor: new (o: object) => object) {
      if (javaObj === null) return null;
      const existing = javaToJsCache.get(javaObj)?.deref();
      if (existing !== undefined) return existing;
      const inst = new Ctor(javaObj);
      javaToJsCache.set(javaObj, new WeakRef(inst));
      return inst;
    },
    unwrapJavaObject: (jsObj: Record<symbol, unknown>) => jsObj[javaObjSym],
    asFunction(obj: Record<string | symbol, unknown> | null | undefined, method: string) {
      if (obj == null) return null;
      let cache = obj[fnCacheSym] as Record<string, unknown> | null;
      if (cache === null) {
        cache = Object.create(null) as Record<string, unknown>;
        obj[fnCacheSym] = cache;
      }
      let fn = cache[method];
      if (typeof fn !== "function") {
        const bound = function (...args: unknown[]) {
          return (obj[method] as (...a: unknown[]) => unknown).apply(obj, args);
        } as ((...args: unknown[]) => unknown) & Record<symbol, unknown>;
        bound[fnOriginSym] = obj;
        cache[method] = bound;
        fn = bound;
      }
      return fn;
    },
    functionAsObject(
      fn: ((...args: unknown[]) => unknown) & Record<symbol, unknown> | null | undefined,
      method: string
    ) {
      if (fn == null) return null;
      const origin = fn[fnOriginSym] as Record<symbol, Record<string, unknown>> | undefined;
      if (origin !== undefined) {
        const cache = origin[fnCacheSym];
        if (cache !== undefined && cache[method] === fn) return origin;
      }
      return {
        [method](...args: unknown[]) {
          try {
            return fn(...args);
          } catch (e) {
            return rethrowJavaAsJs(e);
          }
        },
      };
    },
    wrapObject(val: unknown) {
      if (val === null) return null;
      if (typeof val === "object" || typeof val === "function" || typeof val === "symbol") {
        const rec = val as Record<symbol, unknown>;
        if (typeof rec[javaObjSym] === "object") return rec[javaObjSym];
        const key = val as object;
        const cached = jsToJavaObj.get(key)?.deref();
        if (cached !== undefined) return cached;
        const wrapped = (ctx.exports!["teavm.jso.createWrapper"] as (v: unknown) => object)(val);
        jsToJavaObj.set(key, new WeakRef(wrapped));
        return wrapped;
      }
      const cached = jsToJavaPrim.get(val)?.deref();
      if (cached !== undefined) return cached;
      const wrapped = (ctx.exports!["teavm.jso.createWrapper"] as (v: unknown) => object)(val);
      jsToJavaPrim.set(val, new WeakRef(wrapped));
      primRegistry.register(wrapped, val);
      return wrapped;
    },
    isPrimitive: (v: unknown, t: string) => typeof v === t || v === null,
    instanceOf: (v: unknown, c: new (...a: unknown[]) => unknown) => v instanceof c,
    instanceOfOrNull: (v: unknown, c: new (...a: unknown[]) => unknown) =>
      v === null || v instanceof c,
    sameRef: (a: unknown, b: unknown) => a === b,
    hashCode(v: unknown) {
      if (v !== null && (typeof v === "object" || typeof v === "function")) {
        const existing = hashMap.get(v as object);
        if (typeof existing === "number") return existing;
        const h = nextHash();
        hashMap.set(v as object, h);
        return h;
      }
      if (typeof v === "number") return v | 0;
      if (typeof v === "bigint") return Number(BigInt.asIntN(32, v));
      if (typeof v === "boolean") return v ? 1 : 0;
      return 0;
    },
    apply(instance: Record<string, unknown> | null, method: string, args: unknown[]) {
      try {
        if (instance === null) {
          const fn = lookupSafeGlobal(method) as (...a: unknown[]) => unknown;
          return fn(...args);
        }
        return (instance[method] as (...a: unknown[]) => unknown)(...args);
      } catch (e) {
        return rethrowJsAsJava(e);
      }
    },
    concatArray: (a: unknown[], b: unknown[]) => [...a, ...b],
    getJavaException: (e: Record<symbol, unknown>) => e[JAVA_EXCEPTION_SYM],
    getJSException: (e: unknown) =>
      (ctx.exports!["teavm.getJsException"] as (v: unknown) => unknown)(e),
    jsExports: () => ctx.userExports,
  };

  for (const name of [
    "wrapByte",
    "wrapShort",
    "wrapChar",
    "wrapInt",
    "wrapLong",
    "wrapFloat",
    "wrapDouble",
    "unwrapByte",
    "unwrapShort",
    "unwrapChar",
    "unwrapInt",
    "unwrapLong",
    "unwrapFloat",
    "unwrapDouble",
  ]) {
    jso[name] = (v: unknown) => v;
  }

  for (let arity = 0; arity < 32; arity += 1) {
    jso[`createFunction${arity}`] = (...spec: string[]) => {
      const paramNames = spec.slice(0, arity);
      const body = spec[arity] ?? "";
      return compileSafeJsBody(wrapCallFromJavaToJs, paramNames, body);
    };
    jso[`bindFunction${arity}`] = (
      fn: (...a: unknown[]) => unknown,
      ...bound: unknown[]
    ) => fn.bind(null, ...bound);
    jso[`callFunction${arity}`] = (
      fn: (...a: unknown[]) => unknown,
      ...args: unknown[]
    ) => {
      try {
        return fn(...args);
      } catch (e) {
        return rethrowJsAsJava(e);
      }
    };
    jso[`callMethod${arity}`] = (
      instance: Record<string, unknown> | null,
      method: string,
      ...args: unknown[]
    ) => {
      try {
        if (instance !== null) {
          return (instance[method] as (...a: unknown[]) => unknown)(...args);
        }
        const fn = lookupSafeGlobal(method) as (...a: unknown[]) => unknown;
        return fn(...args);
      } catch (e) {
        return rethrowJsAsJava(e);
      }
    };
    jso[`construct${arity}`] = (
      Ctor: new (...a: unknown[]) => unknown,
      ...args: unknown[]
    ) => {
      try {
        return new Ctor(...args);
      } catch (e) {
        return rethrowJsAsJava(e);
      }
    };
    jso[`arrayOf${arity}`] = (...args: unknown[]) => args;
  }

  imports.teavmJso = jso;

  return {
    supplyExports(exp: Record<string, unknown>) {
      ctx.exports = exp;
    },
  };
}

export async function loadTeaVmWasm(
  bytes: ArrayBuffer | Uint8Array,
  options: TeaVmLoadOptions = {}
): Promise<TeaVmProgram> {
  const hasStringBuiltins = await supportsJsStringBuiltins();
  const sourceBuf: ArrayBuffer =
    bytes instanceof ArrayBuffer
      ? bytes
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice().buffer;
  const mod = await (
    WebAssembly.compile as (
      source: BufferSource,
      opts?: Record<string, unknown>
    ) => Promise<WebAssembly.Module>
  )(sourceBuf, { builtins: ["js-string"] });

  const imports: Record<string, Record<string, unknown>> = {};
  const userExports: Record<string, unknown> = {};
  const hooks = buildDefaultImports(imports, userExports, hasStringBuiltins);

  const req = readMemoryRequirements(mod);
  const memOpts = options.memory ?? {};
  const dataSize = req.dataSize ?? 0;
  const heapOffset = alignUp(dataSize, 8);
  const minPages = Math.max(1, req.min ?? 0, memOpts.minSize ?? 0);
  const maxBytes = memOpts.maxSize ?? 256 * 1024 * 1024;
  const maxPages = Math.max(minPages, ((maxBytes - 1) >> 16) + 1);

  const memory = new WebAssembly.Memory({
    initial: minPages,
    maximum: maxPages,
  });

  imports.env = { memory };
  imports.teavmMemory = {
    linearMemory: () => memory.buffer,
    notifyHeapResized: () => {},
    heapOffset: new WebAssembly.Global({ value: "i32", mutable: false }, heapOffset),
    maxSize: new WebAssembly.Global({ value: "i32", mutable: false }, maxBytes),
  };

  if (options.installImports) {
    options.installImports(imports);
  }

  const instance = await WebAssembly.instantiate(mod, imports as WebAssembly.Imports);
  hooks.supplyExports(instance.exports as Record<string, unknown>);

  for (const key of Object.keys(instance.exports)) {
    const val = instance.exports[key];
    if (val instanceof WebAssembly.Global) {
      Object.defineProperty(userExports, key, {
        get: () => val.value,
        enumerable: true,
      });
    }
  }

  return {
    exports: userExports,
    instance,
    module: mod,
  };
}
