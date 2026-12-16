import { loadPHPRuntime, PHP } from "@php-wasm/universal";
import * as phpLoader from "../../../../runner-vendor/php_8_3.js";
import { SAFEGRADE_MYSQL_BRIDGE_PHP } from "../phpMysqlBridge";
import {
  MAX_SQL_PREVIEW_ROWS,
  truncateOutput,
  type PhpHttpRequestInput,
  type RunResult,
  type SqlStatementNotice,
  type SqlTableResult,
} from "../types";
import {
  lockdownWorkerNetwork,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from "./workerProtocol";

lockdownWorkerNetwork(false);

let phpInstance: PHP | null = null;
let lastSetupSignature: string | null = null;

function post(msg: WorkerOutboundMessage): void {
  self.postMessage(msg);
}

async function initPhp(files: Record<string, ArrayBuffer>): Promise<void> {
  const wasmBuf = files["php_8_3.wasm"];
  const mysqlJsonBuf = files["mysql-on-sqlite.json"];
  if (!wasmBuf || !mysqlJsonBuf) {
    throw new Error("Asset PHP/MySQL incompleti.");
  }
  const wasmBytes = new Uint8Array(wasmBuf);
  const wpMysqlFiles = JSON.parse(new TextDecoder().decode(mysqlJsonBuf)) as Record<
    string,
    string
  >;

  const runtimeId = await loadPHPRuntime(phpLoader as never, {
    instantiateWasm(
      imports: WebAssembly.Imports,
      receiveInstance: (inst: WebAssembly.Instance, mod: WebAssembly.Module) => void
    ) {
      WebAssembly.instantiate(wasmBytes, imports).then((res) => {
        receiveInstance(res.instance, res.module);
      });
      return {};
    },
  });

  const php = new PHP(runtimeId);
  php.mkdir("/wp-mysql");
  for (const [relPath, content] of Object.entries(wpMysqlFiles)) {
    const cleanRel = relPath.replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("..")) continue;
    const full = `/wp-mysql/${cleanRel}`;
    const lastSlash = full.lastIndexOf("/");
    if (lastSlash > 0) {
      php.mkdir(full.slice(0, lastSlash));
    }
    php.writeFile(full, content);
  }
  php.writeFile("/safegrade_bridge.php", SAFEGRADE_MYSQL_BRIDGE_PHP);
  phpInstance = php;
  lastSetupSignature = null;
}

function resetDatabaseFile(php: PHP): void {
  for (const path of ["/exam.sqlite", "/exam.sqlite-wal", "/exam.sqlite-shm"]) {
    try {
      if (php.fileExists(path)) {
        php.unlink(path);
      }
    } catch {
      // ignore if absent
    }
  }
}

async function ensureDatabaseReady(
  php: PHP,
  setupSql: string,
  forceReset: boolean
): Promise<string | null> {
  const sig = setupSql.trim();
  const dbExists = php.fileExists("/exam.sqlite");
  if (!forceReset && dbExists && lastSetupSignature === sig) {
    return null;
  }

  resetDatabaseFile(php);
  lastSetupSignature = sig;
  if (!sig) {
    return null;
  }

  php.writeFile("/safegrade_setup.sql", sig);
  php.writeFile(
    "/safegrade_init_db.php",
    `<?php
ini_set('display_errors', '0');
require_once '/safegrade_bridge.php';
try {
    $sql = file_get_contents('/safegrade_setup.sql');
    safegrade_apply_setup_sql($sql === false ? '' : $sql);
    echo json_encode(['ok' => true]);
} catch (Throwable $e) {
    echo json_encode(['ok' => false, 'error' => $e->getMessage()]);
}
`
  );

  const res = await php.run({ scriptPath: "/safegrade_init_db.php" });
  try {
    const parsed = JSON.parse(res.text.trim()) as { ok: boolean; error?: string };
    if (!parsed.ok) {
      return `Errore nello schema iniziale del database: ${parsed.error || "sconosciuto"}`;
    }
  } catch {
    if (res.exitCode !== 0 || res.errors) {
      return `Errore inizializzazione database: ${res.errors || res.text}`;
    }
  }
  return null;
}

async function runSql(
  php: PHP,
  code: string,
  setupSql: string,
  resetDb: boolean
): Promise<RunResult> {
  const startedAt = performance.now();
  const setupErr = await ensureDatabaseReady(php, setupSql, resetDb);
  if (setupErr) {
    return {
      ok: false,
      stdout: "",
      stderr: setupErr,
      exitCode: 1,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  php.writeFile("/student_query.sql", code);
  php.writeFile(
    "/safegrade_run_sql.php",
    `<?php
ini_set('display_errors', '0');
ini_set('memory_limit', '64M');
require_once '/safegrade_bridge.php';
$sql = file_get_contents('/student_query.sql');
$result = safegrade_run_sql_script($sql === false ? '' : $sql, ${MAX_SQL_PREVIEW_ROWS});
echo json_encode($result, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
`
  );

  try {
    const res = await php.run({ scriptPath: "/safegrade_run_sql.php" });
    const parsed = JSON.parse(res.text.trim()) as {
      ok: boolean;
      tables: SqlTableResult[];
      notices: SqlStatementNotice[];
      error: string;
    };
    const errT = truncateOutput(parsed.error || "");
    return {
      ok: parsed.ok,
      stdout: "",
      stderr: errT.text,
      exitCode: parsed.ok ? 0 : 1,
      durationMs: Math.round(performance.now() - startedAt),
      truncated: errT.truncated,
      sqlTables: parsed.tables,
      sqlNotices: parsed.notices,
    };
  } catch (err) {
    return {
      ok: false,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: 1,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
}

async function runPhp(
  php: PHP,
  code: string,
  setupSql: string,
  resetDb: boolean,
  phpRequest?: PhpHttpRequestInput
): Promise<RunResult> {
  const startedAt = performance.now();
  const setupErr = await ensureDatabaseReady(php, setupSql, resetDb);
  if (setupErr) {
    return {
      ok: false,
      stdout: "",
      stderr: setupErr,
      exitCode: 1,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  const trimmed = code.trim();
  const normalizedCode = trimmed.includes("<?") ? code : `<?php\n${code}\n`;
  php.writeFile("/student_raw.php", normalizedCode);

  const method = phpRequest?.method === "POST" ? "POST" : "GET";
  const params = phpRequest?.params ?? {};
  php.writeFile(
    "/safegrade_req.json",
    JSON.stringify({ method, params })
  );

  php.writeFile(
    "/safegrade_run_php.php",
    `<?php
ini_set('display_errors', '1');
ini_set('html_errors', '0');
ini_set('allow_url_fopen', '0');
ini_set('allow_url_include', '0');
ini_set('memory_limit', '64M');
error_reporting(E_ALL);

require_once '/safegrade_bridge.php';

$reqRaw = file_get_contents('/safegrade_req.json');
$req = is_string($reqRaw) ? json_decode($reqRaw, true) : null;
$method = (is_array($req) && ($req['method'] ?? '') === 'POST') ? 'POST' : 'GET';
$params = (is_array($req) && is_array($req['params'] ?? null)) ? $req['params'] : [];

$_GET = ($method === 'GET') ? $params : [];
$_POST = ($method === 'POST') ? $params : [];
$_REQUEST = $params;
$_SERVER['REQUEST_METHOD'] = $method;
$_SERVER['SCRIPT_NAME'] = '/index.php';
$_SERVER['PHP_SELF'] = '/index.php';
$_SERVER['QUERY_STRING'] = ($method === 'GET') ? http_build_query($params) : '';

$rawCode = file_get_contents('/student_raw.php');
$rewritten = safegrade_rewrite_pdo_mysql($rawCode === false ? '' : $rawCode);
file_put_contents('/student_exec.php', $rewritten);

unset($reqRaw, $req, $method, $params, $rawCode, $rewritten);

include '/student_exec.php';
`
  );

  try {
    const res = await php.run({ scriptPath: "/safegrade_run_php.php" });
    const rawStdout = res.text ?? "";
    const rawStderr = res.errors ?? "";
    const outT = truncateOutput(rawStdout);
    const errT = truncateOutput(rawStderr);
    const ok = res.exitCode === 0;
    return {
      ok,
      stdout: outT.text,
      stderr: errT.text,
      exitCode: res.exitCode,
      durationMs: Math.round(performance.now() - startedAt),
      truncated: outT.truncated || errT.truncated,
      htmlPreview: outT.text,
    };
  } catch (err) {
    const maybeResp = err as {
      response?: { text?: string; errors?: string; exitCode?: number };
      message?: string;
    };
    if (maybeResp && maybeResp.response) {
      const outT = truncateOutput(maybeResp.response.text ?? "");
      const errT = truncateOutput(
        maybeResp.response.errors || maybeResp.message || "Errore fatale PHP."
      );
      return {
        ok: false,
        stdout: outT.text,
        stderr: errT.text,
        exitCode: maybeResp.response.exitCode ?? 255,
        durationMs: Math.round(performance.now() - startedAt),
        truncated: outT.truncated || errT.truncated,
        htmlPreview: outT.text,
      };
    }
    return {
      ok: false,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: 1,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
}

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  if (msg.type === "init") {
    try {
      await initPhp(msg.files);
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
    if (!phpInstance) {
      post({
        type: "result",
        runId: msg.runId,
        result: {
          ok: false,
          stdout: "",
          stderr: "Motore PHP/SQL non inizializzato.",
          exitCode: 1,
          durationMs: 0,
        },
      });
      return;
    }
    const result =
      msg.language === "sql"
        ? await runSql(phpInstance, msg.code, msg.setupSql ?? "", Boolean(msg.resetDb))
        : await runPhp(
            phpInstance,
            msg.code,
            msg.setupSql ?? "",
            Boolean(msg.resetDb),
            msg.phpRequest
          );
    post({ type: "result", runId: msg.runId, result });
  }
};
