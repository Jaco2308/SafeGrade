/**
 * Interactive streaming I/O helpers for TeaVM WasmGC Java execution.
 *
 * Why this exists:
 * 1. TeaVM's `TConsoleInputStream` (`System.in`) inherits `InputStream.read(byte[], off, len)`
 *    which loops calling `read()` up to 8192 times until EOF (`-1`), stalling `InputStreamReader`
 *    and `BufferedReader.readLine()` in interactive sessions.
 * 2. TeaVM's `TScanner` drains the entire `Readable` until EOF (`-1`) before returning the first
 *    token, causing `Scanner.nextInt()` / `nextLine()` to loop asking for input indefinitely.
 *
 * We inject two small pure-Java classes in `package safegrade.runtime` strictly in-memory at
 * compile time (never touching signed runtime packs on disk) and rewrite only explicit `System.in`
 * and imported/qualified `Scanner` references outside comments/literals while preserving exact
 * line numbers for `javac` diagnostics.
 */

export const SAFEGRADE_STDIN_FILE = "__SafeGradeStdin.java";
export const SAFEGRADE_SCANNER_FILE = "Scanner.java";

export const SAFEGRADE_STDIN_JAVA = `package safegrade.runtime;

import java.io.IOException;
import java.io.InputStream;

public final class __SafeGradeStdin {
    private static final InputStream RAW = System.in;

    public static final InputStream in = new InputStream() {
        @Override
        public int read() throws IOException {
            return RAW.read();
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (b == null) {
                throw new NullPointerException();
            }
            if (off < 0 || len < 0 || len > b.length - off) {
                throw new IndexOutOfBoundsException();
            }
            if (len == 0) {
                return 0;
            }
            int first = RAW.read();
            if (first == -1) {
                return -1;
            }
            b[off] = (byte) first;
            int count = 1;
            if (first == '\\n') {
                return 1;
            }
            while (count < len) {
                int c = RAW.read();
                if (c == -1) {
                    break;
                }
                b[off + count] = (byte) c;
                count++;
                if (c == '\\n') {
                    break;
                }
            }
            return count;
        }
    };

    private __SafeGradeStdin() {
    }
}
`;

export const SAFEGRADE_SCANNER_JAVA = `package safegrade.runtime;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.CharBuffer;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.InputMismatchException;
import java.util.Iterator;
import java.util.Locale;
import java.util.NoSuchElementException;
import java.util.Objects;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class Scanner implements Iterator<String>, Closeable {
    private static final Pattern DEFAULT_DELIMITER = Pattern.compile("\\\\s+");

    private final InputStream byteIn;
    private final Readable readable;
    private final Charset charset;
    private final StringBuilder buf = new StringBuilder();
    private int pos = 0;
    private boolean eof = false;
    private boolean closed = false;
    private IOException lastException = null;
    private Pattern delimiter = DEFAULT_DELIMITER;
    private Locale locale = Locale.getDefault();
    private int defaultRadix = 10;

    private String peekedToken = null;
    private int peekedTokenEnd = -1;

    public Scanner(InputStream source) {
        this(source, StandardCharsets.UTF_8);
    }

    public Scanner(InputStream source, String charsetName) {
        this(source, Charset.forName(Objects.requireNonNull(charsetName, "charsetName")));
    }

    public Scanner(InputStream source, Charset charset) {
        this.byteIn = Objects.requireNonNull(source, "source");
        this.readable = null;
        this.charset = Objects.requireNonNull(charset, "charset");
    }

    public Scanner(String source) {
        this.byteIn = null;
        this.readable = null;
        this.charset = StandardCharsets.UTF_8;
        this.buf.append(Objects.requireNonNull(source, "source"));
        this.eof = true;
    }

    public Scanner(Readable source) {
        this.byteIn = null;
        this.readable = Objects.requireNonNull(source, "source");
        this.charset = StandardCharsets.UTF_8;
    }

    public Scanner(File source) throws FileNotFoundException {
        this(new FileInputStream(Objects.requireNonNull(source, "source")), StandardCharsets.UTF_8);
    }

    public Scanner(File source, String charsetName) throws FileNotFoundException {
        this(new FileInputStream(Objects.requireNonNull(source, "source")), charsetName);
    }

    public Scanner(File source, Charset charset) throws FileNotFoundException {
        this(new FileInputStream(Objects.requireNonNull(source, "source")), charset);
    }

    private void ensureOpen() {
        if (closed) {
            throw new IllegalStateException("Scanner closed");
        }
    }

    private void compactBuffer() {
        if (pos > 0 && (pos >= buf.length() || pos >= 512)) {
            buf.delete(0, pos);
            pos = 0;
        }
    }

    private boolean readChunk() {
        if (eof || closed) {
            return false;
        }
        if (byteIn != null) {
            try {
                ByteArrayOutputStream baos = new ByteArrayOutputStream(64);
                int b;
                while ((b = byteIn.read()) != -1) {
                    baos.write(b);
                    if (b == '\\n') {
                        break;
                    }
                }
                if (baos.size() == 0) {
                    eof = true;
                    return false;
                }
                buf.append(new String(baos.toByteArray(), charset));
                return true;
            } catch (IOException ex) {
                lastException = ex;
                eof = true;
                return false;
            }
        }
        if (readable != null) {
            try {
                CharBuffer cb = CharBuffer.allocate(1024);
                int n = readable.read(cb);
                if (n < 0) {
                    eof = true;
                    return false;
                }
                if (n == 0) {
                    return false;
                }
                cb.flip();
                buf.append(cb.toString());
                return true;
            } catch (IOException ex) {
                lastException = ex;
                eof = true;
                return false;
            }
        }
        eof = true;
        return false;
    }

    private String peekToken() {
        ensureOpen();
        peekedToken = null;
        peekedTokenEnd = -1;

        while (true) {
            if (pos < buf.length()) {
                Matcher lead = delimiter.matcher(buf);
                lead.region(pos, buf.length());
                if (lead.lookingAt() && lead.end() > pos) {
                    pos = lead.end();
                    compactBuffer();
                    if (pos >= buf.length()) {
                        if (eof) {
                            return null;
                        }
                        if (!readChunk()) {
                            return null;
                        }
                        continue;
                    }
                }
            }

            if (pos >= buf.length()) {
                if (eof) {
                    return null;
                }
                if (!readChunk()) {
                    return null;
                }
                continue;
            }

            Matcher sep = delimiter.matcher(buf);
            sep.region(pos, buf.length());
            boolean foundSep = false;
            int sepStart = -1;
            while (sep.find()) {
                if (sep.start() > pos) {
                    foundSep = true;
                    sepStart = sep.start();
                    break;
                }
                if (sep.end() > pos) {
                    pos = sep.end();
                    compactBuffer();
                    foundSep = false;
                    sepStart = -2;
                    break;
                }
            }
            if (sepStart == -2) {
                continue;
            }
            if (foundSep) {
                peekedToken = buf.substring(pos, sepStart);
                peekedTokenEnd = sepStart;
                return peekedToken;
            }
            if (!eof && readChunk()) {
                continue;
            }
            if (pos < buf.length()) {
                peekedToken = buf.substring(pos);
                peekedTokenEnd = buf.length();
                return peekedToken;
            }
            return null;
        }
    }

    private String consumePeekedToken() {
        String tok = peekedToken;
        pos = peekedTokenEnd;
        peekedToken = null;
        peekedTokenEnd = -1;
        compactBuffer();
        return tok;
    }

    private boolean usesCommaDecimal() {
        if (locale == null) {
            return false;
        }
        String lang = locale.getLanguage();
        return "it".equals(lang) || "de".equals(lang) || "fr".equals(lang)
                || "es".equals(lang) || "pt".equals(lang) || "nl".equals(lang)
                || "pl".equals(lang) || "ru".equals(lang);
    }

    private String normalizeDecimalToken(String tok) {
        if (usesCommaDecimal()) {
            if (tok.indexOf('.') >= 0) {
                throw new InputMismatchException();
            }
            return tok.replace(',', '.');
        }
        return tok;
    }

    @Override
    public boolean hasNext() {
        return peekToken() != null;
    }

    @Override
    public String next() {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        return consumePeekedToken();
    }

    public boolean hasNext(Pattern pattern) {
        Objects.requireNonNull(pattern, "pattern");
        String tok = peekToken();
        return tok != null && pattern.matcher(tok).matches();
    }

    public boolean hasNext(String pattern) {
        return hasNext(Pattern.compile(pattern));
    }

    public String next(Pattern pattern) {
        Objects.requireNonNull(pattern, "pattern");
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        if (!pattern.matcher(tok).matches()) {
            throw new InputMismatchException();
        }
        return consumePeekedToken();
    }

    public String next(String pattern) {
        return next(Pattern.compile(pattern));
    }

    public boolean hasNextLine() {
        ensureOpen();
        if (pos < buf.length()) {
            return true;
        }
        if (eof) {
            return false;
        }
        readChunk();
        return pos < buf.length();
    }

    public String nextLine() {
        ensureOpen();
        while (true) {
            for (int i = pos; i < buf.length(); i++) {
                char c = buf.charAt(i);
                if (c == '\\n') {
                    int end = (i > pos && buf.charAt(i - 1) == '\\r') ? i - 1 : i;
                    String line = buf.substring(pos, end);
                    pos = i + 1;
                    compactBuffer();
                    return line;
                }
                if (c == '\\r') {
                    if (i + 1 < buf.length()) {
                        String line = buf.substring(pos, i);
                        pos = (buf.charAt(i + 1) == '\\n') ? i + 2 : i + 1;
                        compactBuffer();
                        return line;
                    }
                    if (eof) {
                        String line = buf.substring(pos, i);
                        pos = i + 1;
                        compactBuffer();
                        return line;
                    }
                }
            }
            if (!eof && readChunk()) {
                continue;
            }
            if (pos < buf.length()) {
                String line = buf.substring(pos);
                pos = buf.length();
                compactBuffer();
                return line;
            }
            throw new NoSuchElementException("No line found");
        }
    }

    public boolean hasNextBoolean() {
        String tok = peekToken();
        return tok != null && ("true".equalsIgnoreCase(tok) || "false".equalsIgnoreCase(tok));
    }

    public boolean nextBoolean() {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        if ("true".equalsIgnoreCase(tok)) {
            consumePeekedToken();
            return true;
        }
        if ("false".equalsIgnoreCase(tok)) {
            consumePeekedToken();
            return false;
        }
        throw new InputMismatchException();
    }

    public boolean hasNextByte() {
        return hasNextByte(defaultRadix);
    }

    public boolean hasNextByte(int radix) {
        String tok = peekToken();
        if (tok == null) {
            return false;
        }
        try {
            Byte.parseByte(tok, radix);
            return true;
        } catch (NumberFormatException ex) {
            return false;
        }
    }

    public byte nextByte() {
        return nextByte(defaultRadix);
    }

    public byte nextByte(int radix) {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        try {
            byte val = Byte.parseByte(tok, radix);
            consumePeekedToken();
            return val;
        } catch (NumberFormatException ex) {
            throw new InputMismatchException();
        }
    }

    public boolean hasNextShort() {
        return hasNextShort(defaultRadix);
    }

    public boolean hasNextShort(int radix) {
        String tok = peekToken();
        if (tok == null) {
            return false;
        }
        try {
            Short.parseShort(tok, radix);
            return true;
        } catch (NumberFormatException ex) {
            return false;
        }
    }

    public short nextShort() {
        return nextShort(defaultRadix);
    }

    public short nextShort(int radix) {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        try {
            short val = Short.parseShort(tok, radix);
            consumePeekedToken();
            return val;
        } catch (NumberFormatException ex) {
            throw new InputMismatchException();
        }
    }

    public boolean hasNextInt() {
        return hasNextInt(defaultRadix);
    }

    public boolean hasNextInt(int radix) {
        String tok = peekToken();
        if (tok == null) {
            return false;
        }
        try {
            Integer.parseInt(tok, radix);
            return true;
        } catch (NumberFormatException ex) {
            return false;
        }
    }

    public int nextInt() {
        return nextInt(defaultRadix);
    }

    public int nextInt(int radix) {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        try {
            int val = Integer.parseInt(tok, radix);
            consumePeekedToken();
            return val;
        } catch (NumberFormatException ex) {
            throw new InputMismatchException();
        }
    }

    public boolean hasNextLong() {
        return hasNextLong(defaultRadix);
    }

    public boolean hasNextLong(int radix) {
        String tok = peekToken();
        if (tok == null) {
            return false;
        }
        try {
            Long.parseLong(tok, radix);
            return true;
        } catch (NumberFormatException ex) {
            return false;
        }
    }

    public long nextLong() {
        return nextLong(defaultRadix);
    }

    public long nextLong(int radix) {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        try {
            long val = Long.parseLong(tok, radix);
            consumePeekedToken();
            return val;
        } catch (NumberFormatException ex) {
            throw new InputMismatchException();
        }
    }

    public boolean hasNextFloat() {
        String tok = peekToken();
        if (tok == null) {
            return false;
        }
        try {
            Float.parseFloat(normalizeDecimalToken(tok));
            return true;
        } catch (RuntimeException ex) {
            return false;
        }
    }

    public float nextFloat() {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        try {
            float val = Float.parseFloat(normalizeDecimalToken(tok));
            consumePeekedToken();
            return val;
        } catch (RuntimeException ex) {
            throw new InputMismatchException();
        }
    }

    public boolean hasNextDouble() {
        String tok = peekToken();
        if (tok == null) {
            return false;
        }
        try {
            Double.parseDouble(normalizeDecimalToken(tok));
            return true;
        } catch (RuntimeException ex) {
            return false;
        }
    }

    public double nextDouble() {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        try {
            double val = Double.parseDouble(normalizeDecimalToken(tok));
            consumePeekedToken();
            return val;
        } catch (RuntimeException ex) {
            throw new InputMismatchException();
        }
    }

    public boolean hasNextBigInteger() {
        return hasNextBigInteger(defaultRadix);
    }

    public boolean hasNextBigInteger(int radix) {
        String tok = peekToken();
        if (tok == null) {
            return false;
        }
        try {
            new BigInteger(tok, radix);
            return true;
        } catch (NumberFormatException ex) {
            return false;
        }
    }

    public BigInteger nextBigInteger() {
        return nextBigInteger(defaultRadix);
    }

    public BigInteger nextBigInteger(int radix) {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        try {
            BigInteger val = new BigInteger(tok, radix);
            consumePeekedToken();
            return val;
        } catch (NumberFormatException ex) {
            throw new InputMismatchException();
        }
    }

    public boolean hasNextBigDecimal() {
        String tok = peekToken();
        if (tok == null) {
            return false;
        }
        try {
            new BigDecimal(normalizeDecimalToken(tok));
            return true;
        } catch (RuntimeException ex) {
            return false;
        }
    }

    public BigDecimal nextBigDecimal() {
        String tok = peekToken();
        if (tok == null) {
            throw new NoSuchElementException();
        }
        try {
            BigDecimal val = new BigDecimal(normalizeDecimalToken(tok));
            consumePeekedToken();
            return val;
        } catch (RuntimeException ex) {
            throw new InputMismatchException();
        }
    }

    public Pattern delimiter() {
        return delimiter;
    }

    public Scanner useDelimiter(Pattern pattern) {
        this.delimiter = Objects.requireNonNull(pattern, "pattern");
        return this;
    }

    public Scanner useDelimiter(String pattern) {
        this.delimiter = Pattern.compile(pattern);
        return this;
    }

    public Locale locale() {
        return locale;
    }

    public Scanner useLocale(Locale locale) {
        this.locale = Objects.requireNonNull(locale, "locale");
        return this;
    }

    public int radix() {
        return defaultRadix;
    }

    public Scanner useRadix(int radix) {
        if (radix < Character.MIN_RADIX || radix > Character.MAX_RADIX) {
            throw new IllegalArgumentException("radix:" + radix);
        }
        this.defaultRadix = radix;
        return this;
    }

    public Scanner reset() {
        this.delimiter = DEFAULT_DELIMITER;
        this.locale = Locale.getDefault();
        this.defaultRadix = 10;
        return this;
    }

    public Scanner skip(Pattern pattern) {
        ensureOpen();
        Objects.requireNonNull(pattern, "pattern");
        while (true) {
            if (pos < buf.length()) {
                Matcher m = pattern.matcher(buf);
                m.region(pos, buf.length());
                if (m.lookingAt()) {
                    pos = m.end();
                    compactBuffer();
                    return this;
                }
            }
            if (!eof && readChunk()) {
                continue;
            }
            throw new NoSuchElementException();
        }
    }

    public Scanner skip(String pattern) {
        return skip(Pattern.compile(pattern));
    }

    public IOException ioException() {
        return lastException;
    }

    @Override
    public void close() {
        if (closed) {
            return;
        }
        closed = true;
        if (byteIn != null && byteIn != __SafeGradeStdin.in && byteIn != System.in) {
            try {
                byteIn.close();
            } catch (IOException ex) {
                lastException = ex;
            }
        } else if (readable instanceof Closeable) {
            try {
                ((Closeable) readable).close();
            } catch (IOException ex) {
                lastException = ex;
            }
        }
    }
}
`;

interface JavaToken {
  kind: "code" | "ident" | "punct" | "trivia";
  text: string;
}

function isJavaIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36 ||
    c >= 128
  );
}

function isJavaIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isJavaIdentStart(ch) || (c >= 48 && c <= 57);
}

function tokenizeJava(code: string): JavaToken[] {
  const tokens: JavaToken[] = [];
  const n = code.length;
  let i = 0;

  while (i < n) {
    const ch = code[i];
    const next = i + 1 < n ? code[i + 1] : "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      let j = i + 1;
      while (j < n && (code[j] === " " || code[j] === "\t" || code[j] === "\r" || code[j] === "\n" || code[j] === "\f")) {
        j += 1;
      }
      tokens.push({ kind: "trivia", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      let j = i + 2;
      while (j < n && code[j] !== "\n") j += 1;
      tokens.push({ kind: "trivia", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j + 1 < n && !(code[j] === "*" && code[j + 1] === "/")) j += 1;
      j = j + 1 < n ? j + 2 : n;
      tokens.push({ kind: "trivia", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Text block """..."""
    if (ch === '"' && next === '"' && i + 2 < n && code[i + 2] === '"') {
      let j = i + 3;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === '"' && j + 2 < n && code[j + 1] === '"' && code[j + 2] === '"') {
          j += 3;
          break;
        }
        j += 1;
      }
      tokens.push({ kind: "code", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // String or char literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j += 1;
          break;
        }
        if (code[j] === "\n") break;
        j += 1;
      }
      tokens.push({ kind: "code", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Identifier
    if (isJavaIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isJavaIdentPart(code[j])) j += 1;
      tokens.push({ kind: "ident", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Single punctuation char
    tokens.push({ kind: "punct", text: ch });
    i += 1;
  }

  return tokens;
}

function countNewlines(s: string): number {
  let count = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

export interface PreparedJavaSources {
  studentCode: string;
  needsStdinHelper: boolean;
  needsScannerHelper: boolean;
}

/**
 * Rewrites `System.in` -> `safegrade.runtime.Stdin.in` and `java.util.Scanner` ->
 * `safegrade.runtime.Scanner` outside comments/literals, preserving exact line numbers.
 */
export function prepareJavaSourcesForStreamingIo(code: string): PreparedJavaSources {
  const tokens = tokenizeJava(code);
  const sigIndices: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].kind !== "trivia") {
      sigIndices.push(i);
    }
  }

  // Never shadow a student's own `class/interface/enum/record Scanner` declaration
  let declaresOwnScanner = false;
  let hasExplicitScannerImport = false;
  let mentionsScanner = false;
  for (let s = 0; s < sigIndices.length; s += 1) {
    const t = tokens[sigIndices[s]];
    if (t.kind === "ident" && t.text === "Scanner") {
      mentionsScanner = true;
    }
    if (
      t.kind === "ident" &&
      (t.text === "class" || t.text === "interface" || t.text === "enum" || t.text === "record") &&
      s + 1 < sigIndices.length &&
      tokens[sigIndices[s + 1]].kind === "ident" &&
      tokens[sigIndices[s + 1]].text === "Scanner"
    ) {
      declaresOwnScanner = true;
    }
    // Check `import java.util.Scanner;`
    if (
      t.kind === "ident" &&
      t.text === "import" &&
      s + 6 < sigIndices.length &&
      tokens[sigIndices[s + 1]].text === "java" &&
      tokens[sigIndices[s + 2]].text === "." &&
      tokens[sigIndices[s + 3]].text === "util" &&
      tokens[sigIndices[s + 4]].text === "." &&
      tokens[sigIndices[s + 5]].text === "Scanner" &&
      tokens[sigIndices[s + 6]].text === ";"
    ) {
      hasExplicitScannerImport = true;
    }
  }

  const replacements = new Map<number, { endIdx: number; text: string }>();
  let needsStdinHelper = false;
  let needsScannerHelper = false;
  let wildcardScannerInjected = false;

  for (let s = 0; s < sigIndices.length; s += 1) {
    const idx = sigIndices[s];
    const t = tokens[idx];

    // 1. `import java.util.Scanner;` -> `import safegrade.runtime.Scanner;`
    if (
      !declaresOwnScanner &&
      t.kind === "ident" &&
      t.text === "import" &&
      s + 6 < sigIndices.length &&
      tokens[sigIndices[s + 1]].text === "java" &&
      tokens[sigIndices[s + 2]].text === "." &&
      tokens[sigIndices[s + 3]].text === "util" &&
      tokens[sigIndices[s + 4]].text === "." &&
      tokens[sigIndices[s + 5]].text === "Scanner" &&
      tokens[sigIndices[s + 6]].text === ";"
    ) {
      const endIdx = sigIndices[s + 6];
      const raw = tokens
        .slice(idx, endIdx + 1)
        .map((tk) => tk.text)
        .join("");
      replacements.set(idx, {
        endIdx,
        text: `import safegrade.runtime.Scanner;${"\n".repeat(countNewlines(raw))}`,
      });
      needsScannerHelper = true;
      s += 6;
      continue;
    }

    // 2. `import java.util.*;` -> `import java.util.*; import safegrade.runtime.Scanner;`
    if (
      mentionsScanner &&
      !declaresOwnScanner &&
      !hasExplicitScannerImport &&
      !wildcardScannerInjected &&
      t.kind === "ident" &&
      t.text === "import" &&
      s + 6 < sigIndices.length &&
      tokens[sigIndices[s + 1]].text === "java" &&
      tokens[sigIndices[s + 2]].text === "." &&
      tokens[sigIndices[s + 3]].text === "util" &&
      tokens[sigIndices[s + 4]].text === "." &&
      tokens[sigIndices[s + 5]].text === "*" &&
      tokens[sigIndices[s + 6]].text === ";"
    ) {
      const endIdx = sigIndices[s + 6];
      const raw = tokens
        .slice(idx, endIdx + 1)
        .map((tk) => tk.text)
        .join("");
      replacements.set(idx, {
        endIdx,
        text: `import java.util.*; import safegrade.runtime.Scanner;${"\n".repeat(countNewlines(raw))}`,
      });
      needsScannerHelper = true;
      wildcardScannerInjected = true;
      s += 6;
      continue;
    }

    // 3. Qualified `java.util.Scanner` -> `safegrade.runtime.Scanner`
    if (
      !declaresOwnScanner &&
      t.kind === "ident" &&
      t.text === "java" &&
      (s === 0 || tokens[sigIndices[s - 1]].text !== ".") &&
      s + 4 < sigIndices.length &&
      tokens[sigIndices[s + 1]].text === "." &&
      tokens[sigIndices[s + 2]].text === "util" &&
      tokens[sigIndices[s + 3]].text === "." &&
      tokens[sigIndices[s + 4]].text === "Scanner"
    ) {
      const endIdx = sigIndices[s + 4];
      const raw = tokens
        .slice(idx, endIdx + 1)
        .map((tk) => tk.text)
        .join("");
      replacements.set(idx, {
        endIdx,
        text: `safegrade.runtime.Scanner${"\n".repeat(countNewlines(raw))}`,
      });
      needsScannerHelper = true;
      s += 4;
      continue;
    }

    // 4. `java.lang.System.in` -> `safegrade.runtime.Stdin.in`
    if (
      t.kind === "ident" &&
      t.text === "java" &&
      (s === 0 || tokens[sigIndices[s - 1]].text !== ".") &&
      s + 6 < sigIndices.length &&
      tokens[sigIndices[s + 1]].text === "." &&
      tokens[sigIndices[s + 2]].text === "lang" &&
      tokens[sigIndices[s + 3]].text === "." &&
      tokens[sigIndices[s + 4]].text === "System" &&
      tokens[sigIndices[s + 5]].text === "." &&
      tokens[sigIndices[s + 6]].text === "in"
    ) {
      const endIdx = sigIndices[s + 6];
      const raw = tokens
        .slice(idx, endIdx + 1)
        .map((tk) => tk.text)
        .join("");
      replacements.set(idx, {
        endIdx,
        text: `safegrade.runtime.__SafeGradeStdin.in${"\n".repeat(countNewlines(raw))}`,
      });
      needsStdinHelper = true;
      s += 6;
      continue;
    }

    // 5. `System.in` -> `safegrade.runtime.__SafeGradeStdin.in`
    if (
      t.kind === "ident" &&
      t.text === "System" &&
      (s === 0 || tokens[sigIndices[s - 1]].text !== ".") &&
      s + 2 < sigIndices.length &&
      tokens[sigIndices[s + 1]].text === "." &&
      tokens[sigIndices[s + 2]].text === "in"
    ) {
      const endIdx = sigIndices[s + 2];
      const raw = tokens
        .slice(idx, endIdx + 1)
        .map((tk) => tk.text)
        .join("");
      replacements.set(idx, {
        endIdx,
        text: `safegrade.runtime.__SafeGradeStdin.in${"\n".repeat(countNewlines(raw))}`,
      });
      needsStdinHelper = true;
      s += 2;
      continue;
    }
  }

  if (replacements.size === 0) {
    return {
      studentCode: code,
      needsStdinHelper: false,
      needsScannerHelper: false,
    };
  }

  let out = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const rep = replacements.get(i);
    if (rep) {
      out += rep.text;
      i = rep.endIdx;
    } else {
      out += tokens[i].text;
    }
  }

  return {
    studentCode: out,
    needsStdinHelper: needsStdinHelper || needsScannerHelper,
    needsScannerHelper,
  };
}

export function sanitizeJavaDiagnosticText(text: string): string {
  return text
    .replace(/safegrade\.runtime\.Scanner/g, "java.util.Scanner")
    .replace(/safegrade\.runtime\.__SafeGradeStdin\.in/g, "System.in")
    .replace(/safegrade\.runtime\.__SafeGradeStdin/g, "System.in");
}
