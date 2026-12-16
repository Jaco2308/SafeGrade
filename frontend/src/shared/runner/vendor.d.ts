declare module "*runner-vendor/quickjs-emscripten-module.mjs" {
  const QuickJSRaw: (moduleArg?: Record<string, unknown>) => Promise<unknown>;
  export default QuickJSRaw;
}

declare module "*runner-vendor/quickjs-ffi.mjs" {
  export const QuickJSFFI: new (module: unknown) => unknown;
}

declare module "*runner-vendor/php_8_3.js" {
  export function init(
    runtime: string,
    options?: Record<string, unknown>
  ): Promise<unknown>;
  const mod: Record<string, unknown>;
  export default mod;
}

declare module "*runner-vendor/pyodide.asm.js" {}

declare module "*runner-vendor/pyodide.mjs" {
  export function loadPyodide(options?: Record<string, unknown>): Promise<{
    runPythonAsync: (code: string) => Promise<unknown>;
    runPython: (code: string) => unknown;
    loadPackage: (names: string | string[]) => Promise<void>;
    globals: {
      set: (key: string, value: unknown) => void;
      get: (key: string) => unknown;
      delete: (key: string) => void;
    };
    FS: {
      writeFile: (path: string, data: string | Uint8Array) => void;
      unlink: (path: string) => void;
      analyzePath: (path: string) => { exists: boolean };
    };
  }>;
}

declare module "*runner-vendor/clang/clang-bundle.js" {
  export type YowaspTree = { [name: string]: YowaspTree | string | Uint8Array };
  export interface YowaspRunOptions {
    stdin?: ((byteLength: number) => Uint8Array | null) | null;
    stdout?: ((bytes: Uint8Array | null) => void) | null;
    stderr?: ((bytes: Uint8Array | null) => void) | null;
    decodeASCII?: boolean;
  }
  export class Exit extends Error {
    code: number;
    files: YowaspTree;
  }
  export const commands: {
    clang: (
      args?: string[],
      files?: YowaspTree,
      options?: YowaspRunOptions
    ) => Promise<YowaspTree>;
    "clang++": (
      args?: string[],
      files?: YowaspTree,
      options?: YowaspRunOptions
    ) => Promise<YowaspTree>;
  };
}

declare module "*runner-vendor/teavm-runtime.js" {
  export function load(
    source: string | ArrayBuffer | Uint8Array,
    options?: {
      installImports?: (imports: Record<string, Record<string, unknown>>) => void;
      noAutoImports?: boolean;
    }
  ): Promise<{
    exports: Record<string, unknown>;
    instance: WebAssembly.Instance;
    module: WebAssembly.Module;
  }>;
}

declare module "*runner-vendor/v86/libv86.mjs" {
  export interface V86BufferImage {
    buffer: ArrayBuffer;
  }
  export interface V86Config {
    wasm_fn?: (imports: WebAssembly.Imports) => Promise<WebAssembly.Exports>;
    memory_size?: number;
    vga_memory_size?: number;
    bios?: V86BufferImage;
    vga_bios?: V86BufferImage;
    bzimage?: V86BufferImage;
    initrd?: V86BufferImage;
    cmdline?: string;
    uart1?: boolean;
    uart2?: boolean;
    autostart?: boolean;
    disable_keyboard?: boolean;
    disable_mouse?: boolean;
    disable_speaker?: boolean;
  }
  export class V86 {
    constructor(options: V86Config);
    add_listener(event: "serial0-output-byte" | "serial1-output-byte" | "serial2-output-byte", cb: (byte: number) => void): void;
    add_listener(event: string, cb: (...args: unknown[]) => void): void;
    serial_send_bytes(serial: number, data: Uint8Array): void;
    stop(): Promise<void> | void;
    destroy(): Promise<void> | void;
  }
}
