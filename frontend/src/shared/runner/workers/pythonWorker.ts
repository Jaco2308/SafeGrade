import "../../../../runner-vendor/pyodide.asm.js";
import { loadPyodide } from "../../../../runner-vendor/pyodide.mjs";
import { readLineFromSab } from "../interactiveStdin";
import { truncateOutput, type RunResult } from "../types";
import {
  lockdownWorkerNetwork,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from "./workerProtocol";

// Keep fetch temporarily patchable for in-memory Pyodide boot, lock down all other network/storage APIs immediately.
lockdownWorkerNetwork(true);

const MEM_BASE = "https://safegrade-mem.local/";

type PyodideInstance = Awaited<ReturnType<typeof loadPyodide>>;

let pyodide: PyodideInstance | null = null;
let lastSetupSignature: string | null = null;

function post(msg: WorkerOutboundMessage): void {
  self.postMessage(msg);
}

function contentTypeFor(file: string): string {
  if (file.endsWith(".wasm")) return "application/wasm";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".zip") || file.endsWith(".whl")) return "application/zip";
  return "application/octet-stream";
}

async function initPython(files: Record<string, ArrayBuffer>): Promise<void> {
  const memMap = new Map<string, Uint8Array>();
  for (const [name, buf] of Object.entries(files)) {
    memMap.set(name, new Uint8Array(buf));
  }

  const lockBuf = files["pyodide-lock.json"];
  if (!lockBuf) {
    throw new Error("File pyodide-lock.json mancante.");
  }
  const lockFileContents = JSON.parse(new TextDecoder().decode(lockBuf)) as Record<
    string,
    unknown
  >;

  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!raw.startsWith(MEM_BASE)) {
      throw new TypeError("Accesso alla rete disabilitato nella sandbox Python.");
    }
    const clean = raw.slice(MEM_BASE.length).split("?")[0].split("#")[0];
    const bytes = memMap.get(clean);
    if (!bytes) {
      return new Response("Not Found", { status: 404 });
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Response(copy, {
      status: 200,
      headers: {
        "content-type": contentTypeFor(clean),
        "content-length": String(copy.byteLength),
      },
    });
  };

  pyodide = await loadPyodide({
    indexURL: MEM_BASE,
    lockFileContents,
    packageBaseUrl: MEM_BASE,
  });

  await pyodide.loadPackage("sqlite3");

  // Boot complete: permanently disable fetch too (defense in depth on top of Worker CSP connect-src 'none').
  memMap.clear();
  lockdownWorkerNetwork(false);

  // Define reusable runner helper inside Python
  pyodide.runPython(`
import io, sys, traceback, sqlite3, re, os

def _safegrade_init_sqlite(setup_sql):
    if os.path.exists('/exam.sqlite'):
        os.remove('/exam.sqlite')
    if not setup_sql or not setup_sql.strip():
        return ''
    cleaned = re.sub(r'(?im)^\\s*(CREATE\\s+DATABASE|USE)\\b[^;]*;?', '', setup_sql)
    cleaned = re.sub(r'(?i)\\bINT\\s+AUTO_INCREMENT\\s+PRIMARY\\s+KEY\\b', 'INTEGER PRIMARY KEY AUTOINCREMENT', cleaned)
    cleaned = re.sub(r'(?i)\\bAUTO_INCREMENT\\b', 'AUTOINCREMENT', cleaned)
    conn = sqlite3.connect('/exam.sqlite')
    try:
        conn.executescript(cleaned)
        conn.commit()
    except Exception as exc:
        return str(exc)
    finally:
        conn.close()
    return ''

class _SafeGradeOutStream:
    def __init__(self, emit_cb):
        self._chunks = []
        self._emit = emit_cb
    def write(self, s):
        if not s:
            return 0
        text = str(s)
        self._chunks.append(text)
        if self._emit is not None:
            self._emit(text)
        return len(text)
    def flush(self):
        pass
    def getvalue(self):
        return ''.join(self._chunks)

class _SafeGradeNeedsInput(BaseException):
    pass

def _sg_nullish(value):
    # Pyodide converts JS null to pyodide.ffi.jsnull (JsNull), NOT None.
    return value is None or type(value).__name__ == 'JsNull'

def _sg_cb(value):
    return None if _sg_nullish(value) else value

class _SafeGradeInStream:
    encoding = 'utf-8'
    errors = 'replace'
    def __init__(self, initial_text, read_cb, request_more=False, echo_in=None):
        self._buf = '' if _sg_nullish(initial_text) else str(initial_text or '')
        self._read_cb = _sg_cb(read_cb)
        self._request_more = (not _sg_nullish(request_more)) and bool(request_more)
        self._echo_in = _sg_cb(echo_in)
        self._eof = False
    def isatty(self):
        return False
    def readable(self):
        return True
    def __iter__(self):
        return self
    def __next__(self):
        line = self.readline()
        if not line:
            raise StopIteration
        return line
    def readline(self, size=-1):
        if not self._buf and not self._eof:
            if self._read_cb is not None:
                line = self._read_cb()
                if _sg_nullish(line):
                    self._eof = True
                else:
                    self._buf += str(line)
            elif self._request_more:
                raise _SafeGradeNeedsInput()
        if not self._buf:
            return ''
        nl = self._buf.find('\\n')
        if nl == -1:
            chunk = self._buf
            self._buf = ''
        else:
            chunk = self._buf[:nl + 1]
            self._buf = self._buf[nl + 1:]
        if size is not None and size >= 0 and len(chunk) > size:
            self._buf = chunk[size:] + self._buf
            chunk = chunk[:size]
        if self._echo_in is not None and chunk:
            self._echo_in(chunk)
        return chunk
    def read(self, size=-1):
        if size is None or size < 0:
            parts = []
            while True:
                line = self.readline()
                if not line:
                    break
                parts.append(line)
            return ''.join(parts)
        out = []
        rem = size
        while rem > 0:
            line = self.readline(rem)
            if not line:
                break
            out.append(line)
            rem -= len(line)
        return ''.join(out)

def _safegrade_exec(code, stdin_text, emit_out=None, emit_err=None, read_line=None, request_more=False, echo_in=None):
    old_out, old_err, old_in = sys.stdout, sys.stderr, sys.stdin
    out_buf = _SafeGradeOutStream(_sg_cb(emit_out))
    err_buf = _SafeGradeOutStream(_sg_cb(emit_err))
    sys.stdout = out_buf
    sys.stderr = err_buf
    sys.stdin = _SafeGradeInStream(stdin_text, read_line, request_more, echo_in)
    exit_code = 0
    try:
        compiled = compile(code, '<esercizio.py>', 'exec')
        ns = {'__name__': '__main__', '__file__': 'esercizio.py'}
        exec(compiled, ns, ns)
    except _SafeGradeNeedsInput:
        return (-2, out_buf.getvalue(), err_buf.getvalue())
    except SystemExit as se:
        if isinstance(se.code, int):
            exit_code = se.code
        elif se.code is not None:
            err_buf.write(str(se.code) + '\\n')
            exit_code = 1
    except BaseException:
        exit_code = 1
        tb_lines = traceback.format_exception(*sys.exc_info())
        filtered = [l for l in tb_lines if '_safegrade_exec' not in l]
        err_buf.write(''.join(filtered))
    finally:
        sys.stdout, sys.stderr, sys.stdin = old_out, old_err, old_in
    return (exit_code, out_buf.getvalue(), err_buf.getvalue())
`);
}

async function runPython(
  runId: number,
  code: string,
  stdin: string,
  setupSql: string,
  resetDb: boolean,
  interactive: boolean,
  stdinClosed: boolean,
  stdinBuffer?: SharedArrayBuffer
): Promise<RunResult> {
  if (!pyodide) {
    return {
      ok: false,
      stdout: "",
      stderr: "Motore Python non inizializzato.",
      exitCode: 1,
      durationMs: 0,
    };
  }

  const startedAt = performance.now();
  const sig = setupSql.trim();
  const dbExists = pyodide.FS.analyzePath("/exam.sqlite").exists;
  if (resetDb || (sig && (!dbExists || lastSetupSignature !== sig))) {
    lastSetupSignature = sig;
    pyodide.globals.set("_sg_setup", sig);
    const setupErr = String(pyodide.runPython("_safegrade_init_sqlite(_sg_setup)") || "");
    pyodide.globals.delete("_sg_setup");
    if (setupErr) {
      return {
        ok: false,
        stdout: "",
        stderr: `Errore nello schema SQL iniziale: ${setupErr}`,
        exitCode: 1,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }
  }

  let outStreamed = 0;
  let errStreamed = 0;
  const emitOut = (chunk: string) => {
    if (outStreamed < 64 * 1024) {
      outStreamed += chunk.length;
      post({ type: "stdout-chunk", runId, text: chunk });
    }
  };
  const emitErr = (chunk: string) => {
    if (errStreamed < 64 * 1024) {
      errStreamed += chunk.length;
      post({ type: "stderr-chunk", runId, text: chunk });
    }
  };
  const emitIn =
    !stdinBuffer && interactive
      ? (chunk: string) => {
          post({ type: "stdin-echo", runId, text: chunk });
        }
      : undefined;
  const readInteractiveLine = stdinBuffer
    ? () => {
        const res = readLineFromSab(stdinBuffer, () => {
          post({ type: "stdin-request", runId });
        });
        if (res.status === "line") return res.text;
        return undefined;
      }
    : undefined;
  const requestMore = interactive && !stdinBuffer && !stdinClosed;

  pyodide.globals.set("_sg_code", code);
  pyodide.globals.set("_sg_stdin", stdin);
  pyodide.globals.set("_sg_emit_out", emitOut);
  pyodide.globals.set("_sg_emit_err", emitErr);
  pyodide.globals.set("_sg_read_line", readInteractiveLine);
  pyodide.globals.set("_sg_req_more", requestMore);
  pyodide.globals.set("_sg_echo_in", emitIn);
  try {
    const raw = pyodide.runPython(
      "_safegrade_exec(_sg_code, _sg_stdin, _sg_emit_out, _sg_emit_err, _sg_read_line, _sg_req_more, _sg_echo_in)"
    ) as {
      toJs?: () => [number, string, string];
      destroy?: () => void;
    };
    const [exitCode, stdout, stderr] = raw.toJs ? raw.toJs() : [1, "", "Errore interno Python"];
    raw.destroy?.();

    const outT = truncateOutput(stdout);
    const errT = truncateOutput(stderr);
    if (exitCode === -2) {
      return {
        ok: true,
        needsInput: true,
        stdout: outT.text,
        stderr: errT.text,
        exitCode: 0,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }
    return {
      ok: exitCode === 0,
      stdout: outT.text,
      stderr: errT.text,
      exitCode,
      durationMs: Math.round(performance.now() - startedAt),
      truncated: outT.truncated || errT.truncated,
    };
  } finally {
    pyodide.globals.delete("_sg_code");
    pyodide.globals.delete("_sg_stdin");
    pyodide.globals.delete("_sg_emit_out");
    pyodide.globals.delete("_sg_emit_err");
    pyodide.globals.delete("_sg_read_line");
    pyodide.globals.delete("_sg_req_more");
    pyodide.globals.delete("_sg_echo_in");
  }
}

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  if (msg.type === "init") {
    try {
      await initPython(msg.files);
      post({ type: "ready" });
    } catch (err) {
      post({
        type: "init-error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === "run") {
    const result = await runPython(
      msg.runId,
      msg.code,
      msg.stdin ?? "",
      msg.setupSql ?? "",
      Boolean(msg.resetDb),
      Boolean(msg.interactive),
      Boolean(msg.stdinClosed),
      msg.interactive ? msg.stdinBuffer : undefined
    );
    post({ type: "result", runId: msg.runId, result });
  }
};
