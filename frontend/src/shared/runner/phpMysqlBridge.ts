/**
 * Pure-PHP school MySQL compatibility layer running inside PHP 8.3 WASM (MEMFS),
 * backed by WordPress's AST MySQL-on-SQLite engine (`WP_MySQL_On_SQLite`).
 *
 * Supports:
 * - Standard school `mysqli` (OOP + procedural + prepared statements `bind_param`/`get_result`)
 * - Standard school `new PDO("mysql:host=...;dbname=...", ...)` including emulated prepared statements (`?` and `:name`)
 * - Standalone MySQL script execution returning structured result tables (`SHOW TABLES`, `DESCRIBE`, `SELECT`, DML/DDL)
 * - Persistent `/exam.sqlite` across runs until explicit Reset DB
 */
export const SAFEGRADE_MYSQL_BRIDGE_PHP = String.raw`<?php
require_once '/wp-mysql/load.php';

if (!defined('MYSQLI_ASSOC')) define('MYSQLI_ASSOC', 1);
if (!defined('MYSQLI_NUM')) define('MYSQLI_NUM', 2);
if (!defined('MYSQLI_BOTH')) define('MYSQLI_BOTH', 3);

final class SafeGradeMysqlRegistry {
    private static ?WP_MySQL_On_SQLite $sharedPdo = null;

    public static function connect(?string $dbname = null): WP_MySQL_On_SQLite {
        $db = ($dbname !== null && trim($dbname) !== '') ? trim($dbname) : 'scuola';
        if (self::$sharedPdo === null) {
            $safeDb = str_replace(';', ';;', $db);
            self::$sharedPdo = new WP_MySQL_On_SQLite(
                'mysql-on-sqlite:path=/exam.sqlite;dbname=' . $safeDb,
                null,
                null,
                []
            );
            self::$sharedPdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
            self::$sharedPdo->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
        }
        return self::$sharedPdo;
    }

    public static function resetShared(): void {
        self::$sharedPdo = null;
    }
}

/**
 * Emulated prepared statement over WP_MySQL_On_SQLite (which translates SQL via query/exec).
 * Properly skips string literals, identifiers, and comments while binding ? and :named parameters.
 */
class SafeGradePreparedStatement implements IteratorAggregate {
    private WP_MySQL_On_SQLite $pdo;
    private string $sql;
    /** @var array<int|string, mixed> */
    private array $boundValues = [];
    /** @var array<int|string, int> */
    private array $boundTypes = [];
    private ?PDOStatement $executed = null;
    private int $defaultFetchMode = PDO::FETCH_ASSOC;

    public function __construct(WP_MySQL_On_SQLite $pdo, string $sql) {
        $this->pdo = $pdo;
        $this->sql = $sql;
    }

    public function setFetchMode(int $mode): bool {
        $this->defaultFetchMode = $mode;
        if ($this->executed !== null) {
            return $this->executed->setFetchMode($mode);
        }
        return true;
    }

    public function bindValue(string|int $param, mixed $value, int $type = PDO::PARAM_STR): bool {
        $key = is_string($param) ? ltrim($param, ':') : $param;
        $this->boundValues[$key] = $value;
        $this->boundTypes[$key] = $type;
        return true;
    }

    public function bindParam(string|int $param, mixed &$var, int $type = PDO::PARAM_STR): bool {
        $key = is_string($param) ? ltrim($param, ':') : $param;
        $this->boundValues[$key] = &$var;
        $this->boundTypes[$key] = $type;
        return true;
    }

    private function formatValue(mixed $val, ?int $type = null): string {
        if ($val === null || $type === PDO::PARAM_NULL) {
            return 'NULL';
        }
        if ($type === PDO::PARAM_BOOL || is_bool($val)) {
            return $val ? '1' : '0';
        }
        if ($type === PDO::PARAM_INT || is_int($val)) {
            return (string)(int)$val;
        }
        if (is_float($val)) {
            if (!is_finite($val)) return 'NULL';
            return sprintf('%.15G', $val);
        }
        $quoted = $this->pdo->quote((string)$val);
        if ($quoted === false) {
            return "'" . str_replace("'", "''", (string)$val) . "'";
        }
        return $quoted;
    }

    private function interpolate(?array $params): string {
        $useDirect = $params !== null;
        $namedMap = [];
        $posList = [];

        if ($useDirect) {
            $isList = array_is_list($params);
            if ($isList) {
                $posList = array_values($params);
            } else {
                foreach ($params as $k => $v) {
                    $namedMap[ltrim((string)$k, ':')] = $v;
                }
            }
        } else {
            foreach ($this->boundValues as $k => $v) {
                if (is_int($k)) {
                    $posList[$k - 1] = $v;
                } else {
                    $namedMap[$k] = $v;
                }
            }
        }

        $sql = $this->sql;
        $len = strlen($sql);
        $out = '';
        $posIndex = 0;
        $inSingle = false;
        $inDouble = false;
        $inBacktick = false;
        $inLineComment = false;
        $inBlockComment = false;

        for ($i = 0; $i < $len; $i++) {
            $ch = $sql[$i];
            $next = ($i + 1 < $len) ? $sql[$i + 1] : '';

            if ($inLineComment) {
                $out .= $ch;
                if ($ch === "\n") $inLineComment = false;
                continue;
            }
            if ($inBlockComment) {
                $out .= $ch;
                if ($ch === '*' && $next === '/') {
                    $out .= '/';
                    $inBlockComment = false;
                    $i++;
                }
                continue;
            }

            if (!$inSingle && !$inDouble && !$inBacktick) {
                if ($ch === '-' && $next === '-' && ($i + 2 >= $len || ctype_space($sql[$i + 2]))) {
                    $inLineComment = true;
                    $out .= '--';
                    $i++;
                    continue;
                }
                if ($ch === '#') {
                    $inLineComment = true;
                    $out .= '#';
                    continue;
                }
                if ($ch === '/' && $next === '*') {
                    $inBlockComment = true;
                    $out .= '/*';
                    $i++;
                    continue;
                }
                if ($ch === '?') {
                    if (!array_key_exists($posIndex, $posList)) {
                        throw new PDOException('Parametro posizionale ?' . ($posIndex + 1) . ' mancante in execute().');
                    }
                    $type = $useDirect ? null : ($this->boundTypes[$posIndex + 1] ?? null);
                    $out .= $this->formatValue($posList[$posIndex], $type);
                    $posIndex++;
                    continue;
                }
                if ($ch === ':' && $next !== '' && (ctype_alpha($next) || $next === '_')) {
                    $j = $i + 1;
                    while ($j < $len && (ctype_alnum($sql[$j]) || $sql[$j] === '_')) {
                        $j++;
                    }
                    $name = substr($sql, $i + 1, $j - $i - 1);
                    if (!array_key_exists($name, $namedMap)) {
                        throw new PDOException('Parametro nominale :' . $name . ' mancante in execute().');
                    }
                    $type = $useDirect ? null : ($this->boundTypes[$name] ?? null);
                    $out .= $this->formatValue($namedMap[$name], $type);
                    $i = $j - 1;
                    continue;
                }
            }

            if ($ch === "'" && !$inDouble && !$inBacktick) {
                if ($inSingle && $next === "'") {
                    $out .= "''";
                    $i++;
                    continue;
                }
                $escaped = ($i > 0 && $sql[$i - 1] === '\\');
                if (!$escaped) $inSingle = !$inSingle;
            } elseif ($ch === '"' && !$inSingle && !$inBacktick) {
                $escaped = ($i > 0 && $sql[$i - 1] === '\\');
                if (!$escaped) $inDouble = !$inDouble;
            } elseif ($ch === chr(96) && !$inSingle && !$inDouble) {
                $inBacktick = !$inBacktick;
            }

            $out .= $ch;
        }

        return $out;
    }

    public function execute(?array $params = null): bool {
        $boundSql = $this->interpolate($params);
        $stmt = $this->pdo->query($boundSql);
        if ($stmt === false) {
            return false;
        }
        $stmt->setFetchMode($this->defaultFetchMode);
        $this->executed = $stmt;
        return true;
    }

    public function fetch(int $mode = PDO::FETCH_DEFAULT, int $cursorOrientation = PDO::FETCH_ORI_NEXT, int $cursorOffset = 0): mixed {
        if ($this->executed === null) return false;
        return $this->executed->fetch($mode === PDO::FETCH_DEFAULT ? $this->defaultFetchMode : $mode, $cursorOrientation, $cursorOffset);
    }

    public function fetchAll(int $mode = PDO::FETCH_DEFAULT, mixed ...$args): array {
        if ($this->executed === null) return [];
        $eff = $mode === PDO::FETCH_DEFAULT ? $this->defaultFetchMode : $mode;
        return $this->executed->fetchAll($eff, ...$args);
    }

    public function fetchColumn(int $column = 0): mixed {
        if ($this->executed === null) return false;
        return $this->executed->fetchColumn($column);
    }

    public function fetchObject(?string $class = 'stdClass', array $constructorArgs = []): object|false {
        if ($this->executed === null) return false;
        return $this->executed->fetchObject($class ?? 'stdClass', $constructorArgs);
    }

    public function rowCount(): int {
        return $this->executed ? $this->executed->rowCount() : 0;
    }

    public function columnCount(): int {
        return $this->executed ? $this->executed->columnCount() : 0;
    }

    public function getColumnMeta(int $column): array|false {
        return $this->executed ? $this->executed->getColumnMeta($column) : false;
    }

    public function closeCursor(): bool {
        return $this->executed ? $this->executed->closeCursor() : true;
    }

    public function getIterator(): Traversable {
        return new ArrayIterator($this->fetchAll());
    }
}

class SafeGradeCompatPDO {
    private PDO $inner;
    private bool $isMysqlCompat = false;

    public function __construct(string $dsn, ?string $username = null, ?string $password = null, ?array $options = null) {
        if (stripos(trim($dsn), 'mysql:') === 0) {
            $dbname = 'scuola';
            if (preg_match('/dbname\s*=\s*([^;]+)/i', $dsn, $m)) {
                $dbname = trim($m[1]);
            }
            $this->inner = SafeGradeMysqlRegistry::connect($dbname);
            $this->isMysqlCompat = true;
            if (is_array($options)) {
                foreach ($options as $k => $v) {
                    if (is_int($k)) {
                        try { $this->inner->setAttribute($k, $v); } catch (Throwable $e) {}
                    }
                }
            }
        } else {
            $this->inner = new \PDO($dsn, $username, $password, $options);
        }
    }

    public function prepare(string $query, array $options = []): PDOStatement|SafeGradePreparedStatement|false {
        if ($this->isMysqlCompat && $this->inner instanceof WP_MySQL_On_SQLite) {
            return new SafeGradePreparedStatement($this->inner, $query);
        }
        return $this->inner->prepare($query, $options);
    }

    public function __call(string $name, array $args) {
        return $this->inner->$name(...$args);
    }

    public static function __callStatic(string $name, array $args) {
        return \PDO::$name(...$args);
    }
}

if (!class_exists('mysqli_sql_exception', false)) {
    class mysqli_sql_exception extends RuntimeException {}
}

if (!class_exists('mysqli_result', false)) {
    class mysqli_result implements IteratorAggregate {
        /** @var array<int, array<string, mixed>> */
        private array $rows;
        /** @var array<int, string> */
        private array $columns;
        private int $cursor = 0;
        public int $num_rows = 0;
        public int $field_count = 0;

        /** @param array<int, array<string, mixed>> $rows */
        public function __construct(array $rows, array $columns = []) {
            $this->rows = array_values($rows);
            $this->num_rows = count($this->rows);
            if (!empty($columns)) {
                $this->columns = array_values($columns);
            } elseif ($this->num_rows > 0) {
                $this->columns = array_keys($this->rows[0]);
            } else {
                $this->columns = [];
            }
            $this->field_count = count($this->columns);
        }

        public function fetch_assoc(): ?array {
            if ($this->cursor >= $this->num_rows) return null;
            return $this->rows[$this->cursor++];
        }

        public function fetch_row(): ?array {
            $assoc = $this->fetch_assoc();
            return $assoc === null ? null : array_values($assoc);
        }

        public function fetch_array(int $mode = MYSQLI_BOTH): ?array {
            $assoc = $this->fetch_assoc();
            if ($assoc === null) return null;
            if ($mode === MYSQLI_ASSOC) return $assoc;
            $num = array_values($assoc);
            if ($mode === MYSQLI_NUM) return $num;
            return array_merge($num, $assoc);
        }

        public function fetch_object(string $class = 'stdClass') {
            $assoc = $this->fetch_assoc();
            if ($assoc === null) return null;
            $obj = new $class();
            foreach ($assoc as $k => $v) {
                $obj->$k = $v;
            }
            return $obj;
        }

        public function fetch_all(int $mode = MYSQLI_NUM): array {
            $out = [];
            while (($row = $this->fetch_array($mode)) !== null) {
                $out[] = $row;
            }
            return $out;
        }

        public function fetch_fields(): array {
            $out = [];
            foreach ($this->columns as $col) {
                $f = new stdClass();
                $f->name = $col;
                $out[] = $f;
            }
            return $out;
        }

        public function data_seek(int $offset): bool {
            if ($offset < 0 || $offset > $this->num_rows) return false;
            $this->cursor = $offset;
            return true;
        }

        public function free(): void {}
        public function free_result(): void {}
        public function close(): void {}

        public function getIterator(): Traversable {
            return new ArrayIterator($this->rows);
        }
    }
}

if (!class_exists('mysqli_stmt', false)) {
    class mysqli_stmt {
        private mysqli $conn;
        private SafeGradePreparedStatement $stmt;
        private string $bindTypes = '';
        private array $boundValues = [];
        private ?mysqli_result $lastResult = null;
        public string $error = '';
        public int $errno = 0;
        public int $affected_rows = 0;
        public int $insert_id = 0;
        public int $num_rows = 0;

        public function __construct(mysqli $conn, SafeGradePreparedStatement $stmt) {
            $this->conn = $conn;
            $this->stmt = $stmt;
        }

        public function bind_param(string $types, mixed &...$vars): bool {
            $this->bindTypes = $types;
            $this->boundValues = [];
            foreach ($vars as $idx => &$v) {
                $this->boundValues[$idx] = &$v;
            }
            return true;
        }

        public function execute(?array $params = null): bool {
            try {
                if ($params !== null) {
                    $ok = $this->stmt->execute(array_values($params));
                } else {
                    foreach ($this->boundValues as $idx => $v) {
                        $t = $this->bindTypes[$idx] ?? 's';
                        $pdoType = match ($t) {
                            'i' => PDO::PARAM_INT,
                            default => PDO::PARAM_STR,
                        };
                        $val = ($t === 'd' && is_numeric($v)) ? (float)$v : $v;
                        $this->stmt->bindValue($idx + 1, $val, $pdoType);
                    }
                    $ok = $this->stmt->execute(null);
                }
                $this->affected_rows = $this->stmt->rowCount();
                $this->conn->affected_rows = $this->affected_rows;
                $lastId = (int)($this->conn->_pdo()->lastInsertId() ?: 0);
                $this->insert_id = $lastId;
                $this->conn->insert_id = $lastId;
                $this->lastResult = null;
                $this->error = '';
                $this->errno = 0;
                return $ok;
            } catch (Throwable $e) {
                $this->error = $e->getMessage();
                $this->errno = 1;
                $this->conn->error = $this->error;
                $this->conn->errno = 1;
                return false;
            }
        }

        public function get_result(): mysqli_result|false {
            try {
                if ($this->lastResult === null) {
                    $rows = $this->stmt->fetchAll(PDO::FETCH_ASSOC);
                    $cols = [];
                    $colCount = $this->stmt->columnCount();
                    for ($i = 0; $i < $colCount; $i++) {
                        $meta = $this->stmt->getColumnMeta($i);
                        $cols[] = $meta['name'] ?? ('col_' . $i);
                    }
                    $this->lastResult = new mysqli_result($rows, $cols);
                    $this->num_rows = $this->lastResult->num_rows;
                }
                return $this->lastResult;
            } catch (Throwable $e) {
                $this->error = $e->getMessage();
                $this->errno = 1;
                return false;
            }
        }

        public function close(): bool {
            $this->stmt->closeCursor();
            return true;
        }
    }
}

if (!class_exists('mysqli', false)) {
    class mysqli {
        private WP_MySQL_On_SQLite $pdo;
        public ?string $connect_error = null;
        public int $connect_errno = 0;
        public string $error = '';
        public int $errno = 0;
        public int $affected_rows = 0;
        public int $insert_id = 0;

        public function __construct(
            ?string $hostname = null,
            ?string $username = null,
            ?string $password = null,
            ?string $database = null,
            ?int $port = null,
            ?string $socket = null
        ) {
            try {
                $this->pdo = SafeGradeMysqlRegistry::connect($database);
            } catch (Throwable $e) {
                $this->connect_error = $e->getMessage();
                $this->connect_errno = 1;
            }
        }

        public function _pdo(): WP_MySQL_On_SQLite {
            return $this->pdo;
        }

        public function set_charset(string $charset): bool {
            return true;
        }

        public function select_db(string $database): bool {
            return true;
        }

        public function real_escape_string(string $str): string {
            $quoted = $this->pdo->quote($str);
            if (is_string($quoted) && strlen($quoted) >= 2 && $quoted[0] === "'" && $quoted[strlen($quoted) - 1] === "'") {
                return substr($quoted, 1, -1);
            }
            return addslashes($str);
        }

        public function escape_string(string $str): string {
            return $this->real_escape_string($str);
        }

        public function query(string $sql): mysqli_result|bool {
            try {
                $stmt = $this->pdo->query($sql);
                if ($stmt === false) {
                    $this->error = 'Errore esecuzione query SQL.';
                    $this->errno = 1;
                    return false;
                }
                $this->error = '';
                $this->errno = 0;
                $colCount = $stmt->columnCount();
                if ($colCount > 0) {
                    $cols = [];
                    for ($i = 0; $i < $colCount; $i++) {
                        $meta = $stmt->getColumnMeta($i);
                        $cols[] = $meta['name'] ?? ('col_' . $i);
                    }
                    $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
                    $this->affected_rows = count($rows);
                    return new mysqli_result($rows, $cols);
                }
                $this->affected_rows = $stmt->rowCount();
                $this->insert_id = (int)($this->pdo->lastInsertId() ?: 0);
                return true;
            } catch (Throwable $e) {
                $this->error = $e->getMessage();
                $this->errno = 1;
                return false;
            }
        }

        public function prepare(string $sql): mysqli_stmt|false {
            try {
                $this->error = '';
                $this->errno = 0;
                return new mysqli_stmt($this, new SafeGradePreparedStatement($this->pdo, $sql));
            } catch (Throwable $e) {
                $this->error = $e->getMessage();
                $this->errno = 1;
                return false;
            }
        }

        public function begin_transaction(): bool { return $this->pdo->beginTransaction(); }
        public function commit(): bool { return $this->pdo->commit(); }
        public function rollback(): bool { return $this->pdo->rollBack(); }
        public function close(): bool { return true; }
    }
}

if (!function_exists('mysqli_connect')) {
    function mysqli_connect(?string $h = null, ?string $u = null, ?string $p = null, ?string $db = null, ?int $port = null, ?string $sock = null): mysqli|false {
        $conn = new mysqli($h, $u, $p, $db, $port, $sock);
        return $conn->connect_errno ? false : $conn;
    }
    function mysqli_connect_error(): ?string { return null; }
    function mysqli_connect_errno(): int { return 0; }
    function mysqli_query(mysqli $c, string $q): mysqli_result|bool { return $c->query($q); }
    function mysqli_prepare(mysqli $c, string $q): mysqli_stmt|false { return $c->prepare($q); }
    function mysqli_stmt_bind_param(mysqli_stmt $s, string $t, mixed &...$v): bool { return $s->bind_param($t, ...$v); }
    function mysqli_stmt_execute(mysqli_stmt $s, ?array $p = null): bool { return $s->execute($p); }
    function mysqli_stmt_get_result(mysqli_stmt $s): mysqli_result|false { return $s->get_result(); }
    function mysqli_stmt_close(mysqli_stmt $s): bool { return $s->close(); }
    function mysqli_fetch_assoc(mysqli_result $r): ?array { return $r->fetch_assoc(); }
    function mysqli_fetch_row(mysqli_result $r): ?array { return $r->fetch_row(); }
    function mysqli_fetch_array(mysqli_result $r, int $m = MYSQLI_BOTH): ?array { return $r->fetch_array($m); }
    function mysqli_fetch_object(mysqli_result $r, string $cls = 'stdClass') { return $r->fetch_object($cls); }
    function mysqli_fetch_all(mysqli_result $r, int $m = MYSQLI_NUM): array { return $r->fetch_all($m); }
    function mysqli_num_rows(mysqli_result $r): int { return $r->num_rows; }
    function mysqli_insert_id(mysqli $c): int { return $c->insert_id; }
    function mysqli_affected_rows(mysqli $c): int { return $c->affected_rows; }
    function mysqli_real_escape_string(mysqli $c, string $s): string { return $c->real_escape_string($s); }
    function mysqli_error(mysqli $c): string { return $c->error; }
    function mysqli_errno(mysqli $c): int { return $c->errno; }
    function mysqli_set_charset(mysqli $c, string $cs): bool { return $c->set_charset($cs); }
    function mysqli_select_db(mysqli $c, string $db): bool { return $c->select_db($db); }
    function mysqli_free_result(mysqli_result $r): void { $r->free(); }
    function mysqli_close(mysqli $c): bool { return $c->close(); }
}

/**
 * Syntax-safe rewrite of new PDO(...) / new \PDO(...) into new \SafeGradeCompatPDO(...)
 * using PHP's own tokenizer (token_get_all), never altering strings or comments.
 */
function safegrade_rewrite_pdo_mysql(string $code): string {
    $tokens = token_get_all($code);
    $out = '';
    $n = count($tokens);
    for ($i = 0; $i < $n; $i++) {
        $tok = $tokens[$i];
        if (is_array($tok) && $tok[0] === T_NEW) {
            $out .= $tok[1];
            $j = $i + 1;
            $ws = '';
            while ($j < $n && is_array($tokens[$j]) && $tokens[$j][0] === T_WHITESPACE) {
                $ws .= $tokens[$j][1];
                $j++;
            }
            if ($j < $n && is_array($tokens[$j])) {
                if ($tokens[$j][0] === T_STRING && strcasecmp($tokens[$j][1], 'PDO') === 0) {
                    $out .= $ws . '\\SafeGradeCompatPDO';
                    $i = $j;
                } elseif (defined('T_NAME_FULLY_QUALIFIED') && $tokens[$j][0] === T_NAME_FULLY_QUALIFIED && strcasecmp($tokens[$j][1], '\\PDO') === 0) {
                    $out .= $ws . '\\SafeGradeCompatPDO';
                    $i = $j;
                } elseif ($tokens[$j][0] === T_NS_SEPARATOR && ($j + 1) < $n && is_array($tokens[$j + 1]) && $tokens[$j + 1][0] === T_STRING && strcasecmp($tokens[$j + 1][1], 'PDO') === 0) {
                    $out .= $ws . '\\SafeGradeCompatPDO';
                    $i = $j + 1;
                }
            }
            continue;
        }
        $out .= is_array($tok) ? $tok[1] : $tok;
    }
    return $out;
}

/**
 * Splits a multi-statement MySQL script cleanly while preserving string literals and comments.
 * @return array<int, string>
 */
function safegrade_split_sql(string $sql): array {
    $stmts = [];
    $buf = '';
    $len = strlen($sql);
    $inSingle = false;
    $inDouble = false;
    $inBacktick = false;
    $inLineComment = false;
    $inBlockComment = false;

    for ($i = 0; $i < $len; $i++) {
        $ch = $sql[$i];
        $next = ($i + 1 < $len) ? $sql[$i + 1] : '';

        if ($inLineComment) {
            if ($ch === "\n") $inLineComment = false;
            continue;
        }
        if ($inBlockComment) {
            if ($ch === '*' && $next === '/') {
                $inBlockComment = false;
                $i++;
            }
            continue;
        }

        if (!$inSingle && !$inDouble && !$inBacktick) {
            if ($ch === '-' && $next === '-' && ($i + 2 >= $len || ctype_space($sql[$i + 2]))) {
                $inLineComment = true;
                $i++;
                continue;
            }
            if ($ch === '#') {
                $inLineComment = true;
                continue;
            }
            if ($ch === '/' && $next === '*') {
                $inBlockComment = true;
                $i++;
                continue;
            }
            if ($ch === ';') {
                $trimmed = trim($buf);
                if ($trimmed !== '') $stmts[] = $trimmed;
                $buf = '';
                continue;
            }
        }

        if ($ch === "'" && !$inDouble && !$inBacktick) {
            if ($inSingle && $next === "'") {
                $buf .= "''";
                $i++;
                continue;
            }
            $escaped = ($i > 0 && $sql[$i - 1] === '\\');
            if (!$escaped) $inSingle = !$inSingle;
        } elseif ($ch === '"' && !$inSingle && !$inBacktick) {
            $escaped = ($i > 0 && $sql[$i - 1] === '\\');
            if (!$escaped) $inDouble = !$inDouble;
        } elseif ($ch === chr(96) && !$inSingle && !$inDouble) {
            $inBacktick = !$inBacktick;
        }

        $buf .= $ch;
    }

    $trimmed = trim($buf);
    if ($trimmed !== '') $stmts[] = $trimmed;
    return $stmts;
}

function safegrade_apply_setup_sql(string $setupSql): void {
    $pdo = SafeGradeMysqlRegistry::connect('scuola');
    foreach (safegrade_split_sql($setupSql) as $stmt) {
        if (preg_match('/^\s*(CREATE\s+DATABASE|USE)\b/i', $stmt)) {
            continue;
        }
        $pdo->exec($stmt);
    }
}

/**
 * Executes a standalone MySQL script and returns structured result tables and notices.
 * @return array{ok: bool, tables: array<int, mixed>, notices: array<int, mixed>, error: string}
 */
function safegrade_run_sql_script(string $sql, int $maxRows = 500): array {
    $pdo = SafeGradeMysqlRegistry::connect('scuola');
    $tables = [];
    $notices = [];
    $stmts = safegrade_split_sql($sql);

    foreach ($stmts as $idx => $stmtSql) {
        if (preg_match('/^\s*(CREATE\s+DATABASE|USE)\b/i', $stmtSql)) {
            $notices[] = [
                'statement' => $stmtSql,
                'affectedRows' => 0,
                'message' => 'Database attivo: scuola',
            ];
            continue;
        }

        try {
            $stmt = $pdo->query($stmtSql);
            if ($stmt === false) {
                return [
                    'ok' => false,
                    'tables' => $tables,
                    'notices' => $notices,
                    'error' => 'Errore durante l’esecuzione dello statement #' . ($idx + 1),
                ];
            }
            $colCount = $stmt->columnCount();
            if ($colCount > 0) {
                $cols = [];
                for ($c = 0; $c < $colCount; $c++) {
                    $meta = $stmt->getColumnMeta($c);
                    $cols[] = $meta['name'] ?? ('col_' . $c);
                }
                $allRows = $stmt->fetchAll(PDO::FETCH_NUM);
                $totalRows = count($allRows);
                $truncated = $totalRows > $maxRows;
                $slice = $truncated ? array_slice($allRows, 0, $maxRows) : $allRows;
                $cleanRows = [];
                foreach ($slice as $row) {
                    $cleanRow = [];
                    foreach ($row as $cell) {
                        if ($cell === null || is_int($cell) || is_float($cell) || is_string($cell)) {
                            $cleanRow[] = $cell;
                        } else {
                            $cleanRow[] = (string)$cell;
                        }
                    }
                    $cleanRows[] = $cleanRow;
                }
                $tables[] = [
                    'statement' => $stmtSql,
                    'columns' => $cols,
                    'rows' => $cleanRows,
                    'totalRows' => $totalRows,
                    'truncated' => $truncated,
                ];
            } else {
                $affected = $stmt->rowCount();
                $notices[] = [
                    'statement' => $stmtSql,
                    'affectedRows' => $affected,
                    'message' => $affected === 1
                        ? 'Query eseguita (1 riga modificata).'
                        : 'Query eseguita (' . $affected . ' righe modificate).',
                ];
            }
        } catch (Throwable $e) {
            return [
                'ok' => false,
                'tables' => $tables,
                'notices' => $notices,
                'error' => 'Errore SQL (statement #' . ($idx + 1) . '): ' . $e->getMessage(),
            ];
        }
    }

    return [
        'ok' => true,
        'tables' => $tables,
        'notices' => $notices,
        'error' => '',
    ];
}
`;
