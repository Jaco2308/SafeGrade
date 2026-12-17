import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const markedEntryUrl = import.meta.resolve("marked");
const sourcePath = path.resolve(__dirname, "../frontend/src/shared/safeMarkdown.ts");
const sourceCode = fs.readFileSync(sourcePath, "utf8");

const transpiled = ts
  .transpileModule(sourceCode, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  })
  .outputText.replace(/from\s+["']marked["']/g, `from ${JSON.stringify(markedEntryUrl)}`);

const { renderSafeMarkdownHtml } = await import(
  `data:text/javascript;base64,${Buffer.from(transpiled, "utf8").toString("base64")}`
);

const cases = [
  // 1. HTML / CSS — closed options (auto monospace <code>)
  {
    name: "HTML/CSS: raw <pre> option auto-renders monospace <code>",
    inline: true,
    input: "<pre>",
    expected: "<code>&lt;pre&gt;</code>",
  },
  {
    name: "HTML/CSS: raw <p> option auto-renders monospace <code>",
    inline: true,
    input: "<p>",
    expected: "<code>&lt;p&gt;</code>",
  },
  {
    name: "HTML/CSS: raw <br> option auto-renders monospace <code>",
    inline: true,
    input: "<br>",
    expected: "<code>&lt;br&gt;</code>",
  },
  {
    name: "HTML/CSS: raw <hr> option auto-renders monospace <code>",
    inline: true,
    input: "<hr>",
    expected: "<code>&lt;hr&gt;</code>",
  },
  {
    name: "HTML/CSS: explicit backticked `<br>` renders identical single <code> (no double wrap)",
    inline: true,
    input: "`<br>`",
    expected: "<code>&lt;br&gt;</code>",
  },
  {
    name: "HTML/CSS: HTML entities (&nbsp;, &lt;, &copy;) auto-render monospace <code>",
    inline: true,
    input: "&nbsp; &lt; &gt; &amp; &copy;",
    expected: "<code>&amp;nbsp; &amp;lt; &amp;gt; &amp;amp; &amp;copy;</code>",
  },
  {
    name: "HTML/CSS: backticked HTML entity renders monospace <code>",
    inline: true,
    input: "`&nbsp;`",
    expected: "<code>&amp;nbsp;</code>",
  },
  {
    name: "HTML/CSS: form/input elements escaped in <code> instead of stripped",
    inline: true,
    input: '<input type="text" required>',
    expected: "<code>&lt;input type=&quot;text&quot; required&gt;</code>",
  },
  {
    name: "HTML/CSS: CSS declaration, selector, combinator & rule block auto-render <code>",
    inline: true,
    input: "list-style-type: none;",
    expected: "<code>list-style-type: none;</code>",
  },
  {
    name: "HTML/CSS: multi-declaration CSS option renders cohesive <code> linearly (ReDoS-safe)",
    inline: true,
    input: "color: red; margin: 0 auto;",
    expected: "<code>color: red; margin: 0 auto;</code>",
  },
  {
    name: "Security: CodeQL ReDoS witness finishes linearly without backtracking",
    inline: true,
    input: "a:" + " :;a:".repeat(40),
    expected: "a:" + " :;a:".repeat(40),
  },
  {
    name: "HTML/CSS: CSS selector with combinator auto-renders <code>",
    inline: true,
    input: "ul > li:first-child",
    expected: "<code>ul &gt; li:first-child</code>",
  },
  {
    name: "HTML/CSS: multiple CSS block comments on same line",
    inline: true,
    input: "/* primo */ body { color: red; } /* secondo */",
    expected: "<code>/* primo */ body { color: red; } /* secondo */</code>",
  },
  {
    name: "HTML/CSS: mixed prose + inline tags + paired tag + entity in block prompt",
    inline: false,
    input:
      'Cosa fa <br> rispetto a <p>Ciao</p> e &nbsp;?\n<!-- commento -->\n<div class="box">\n  <span>Test</span>\n</div>',
    includes: [
      "<code>&lt;br&gt;</code>",
      "<code>&lt;p&gt;Ciao&lt;/p&gt;</code>",
      "<code>&amp;nbsp;</code>",
      "<pre><code>&lt;!-- commento --&gt;</code></pre>",
      "<pre><code>&lt;div class=&quot;box&quot;&gt;\n  &lt;span&gt;Test&lt;/span&gt;\n&lt;/div&gt;</code></pre>",
    ],
    excludes: ["<div", "<span", "<!--"],
  },

  // 2. JavaScript
  {
    name: "JavaScript: DOM statement + arithmetic + exponentiation + regex escapes",
    inline: true,
    input: 'const re = /\\d+\\.\\d+/; const x = 2**3 + a*b; el.innerHTML = "<div>";',
    expected:
      "<code>const re = /\\d+\\.\\d+/; const x = 2**3 + a*b; el.innerHTML = &quot;&lt;div&gt;&quot;;</code>",
  },
  {
    name: "JavaScript: camelCase API name auto-renders <code>",
    inline: true,
    input: "getElementById",
    expected: "<code>getElementById</code>",
  },
  {
    name: "JavaScript: double-backtick template literal renders monospace",
    inline: true,
    input: "``const s = `Ciao ${nome}`;``",
    expected: "<code>const s = `Ciao ${nome}`;</code>",
  },

  // 3. Python
  {
    name: "Python: dunder __init__, *args, **kwargs, 2**3, a*b as cohesive <code>",
    inline: true,
    input: "def __init__(self, *args, **kwargs): return 2**3 + a*b",
    expected: "<code>def __init__(self, *args, **kwargs): return 2**3 + a*b</code>",
  },
  {
    name: "Python: __name__ == '__main__' and underscore-wrapped identifier",
    inline: true,
    input: 'if __name__ == "__main__": x = _val_1_',
    expected: "<code>if __name__ == &quot;__main__&quot;: x = _val_1_</code>",
  },
  {
    name: "Python: dunder embedded inside Italian prose prompt",
    inline: false,
    input: "A cosa serve il metodo __init__ rispetto a __str__ in Python?",
    expected:
      "<p>A cosa serve il metodo <code>__init__</code> rispetto a <code>__str__</code> in Python?</p>\n",
  },

  // 4. SQL
  {
    name: "SQL: query with placeholders <colonna>/<tabella>, /* hint */, <>, *",
    inline: true,
    input: "SELECT <colonna> FROM <tabella> /* hint */ WHERE a*b <> 0 /* end */;",
    expected:
      "<code>SELECT &lt;colonna&gt; FROM &lt;tabella&gt; /* hint */ WHERE a*b &lt;&gt; 0 /* end */;</code>",
  },
  {
    name: "SQL: Italian table/column names still auto-render cohesive <code>",
    inline: true,
    input: "SELECT codice, valore FROM tabella WHERE voto >= 6;",
    expected: "<code>SELECT codice, valore FROM tabella WHERE voto &gt;= 6;</code>",
  },

  // 5. PHP
  {
    name: "PHP: <?php ... ?> and escaped dollar \\$totale",
    inline: true,
    input: '<?php echo "Prezzo: \\$totale <br>"; ?>',
    expected: "<code>&lt;?php echo &quot;Prezzo: \\$totale &lt;br&gt;&quot;; ?&gt;</code>",
  },
  {
    name: "PHP: multi-line raw <?php ... ?> block renders <pre><code>",
    inline: false,
    input: "<?php\nclass A { public function __construct() {} }\n<?= $x; ?>\n?>",
    includes: ["<pre><code>&lt;?php", "__construct()", "&lt;?= $x; ?&gt;"],
    excludes: ["<strong>", "<?php"],
  },

  // 6. C
  {
    name: "C: #include <stdio.h>, pointers, block comments, string/char escapes",
    inline: true,
    input:
      '#include <stdio.h> /* io */ int *p = &x, *q = &y; char c = \'\\\\\'; printf("a \\"b\\"\\n");',
    expected:
      "<code>#include &lt;stdio.h&gt; /* io */ int *p = &amp;x, *q = &amp;y; char c = &#39;\\\\&#39;; printf(&quot;a \\&quot;b\\&quot;\\n&quot;);</code>",
  },

  // 7. C++
  {
    name: "C++: templates std::vector<std::pair<int, std::string>>, Template<typename T>, <<",
    inline: true,
    input: "std::vector<std::pair<int, std::string>> v; Template<typename T> cout << a << endl;",
    expected:
      "<code>std::vector&lt;std::pair&lt;int, std::string&gt;&gt; v; Template&lt;typename T&gt; cout &lt;&lt; a &lt;&lt; endl;</code>",
  },
  {
    name: "C++: generic type embedded in Italian prompt stays cohesive",
    inline: false,
    input: "Differenza tra std::vector<int> e std::list<int> in C++.",
    expected:
      "<p>Differenza tra <code>std::vector&lt;int&gt;</code> e <code>std::list&lt;int&gt;</code> in C++.</p>\n",
  },

  // 8. Java
  {
    name: "Java: nested generics Map<String, List<Integer>> and Javadoc /** ... **/",
    inline: true,
    input: "/** doc **/ Map<String, List<Integer>> m = new HashMap<>();",
    expected: "<code>/** doc **/ Map&lt;String, List&lt;Integer&gt;&gt; m = new HashMap&lt;&gt;();</code>",
  },
  {
    name: "Java: nested generic embedded in Italian prompt stays cohesive",
    inline: false,
    input: "Spiega la differenza tra ArrayList<String> e Map<String, List<Integer>>.",
    expected:
      "<p>Spiega la differenza tra <code>ArrayList&lt;String&gt;</code> e <code>Map&lt;String, List&lt;Integer&gt;&gt;</code>.</p>\n",
  },

  // 9. C POSIX (Processi)
  {
    name: "C POSIX: #include <unistd.h> embedded in Italian prompt",
    inline: false,
    input: "A cosa servono #include <unistd.h> e #include <sys/wait.h> con __LINE__?",
    expected:
      "<p>A cosa servono <code>#include &lt;unistd.h&gt;</code> e <code>#include &lt;sys/wait.h&gt;</code> con <code>__LINE__</code>?</p>\n",
  },
  {
    name: "C POSIX: function call option fork() auto-renders <code>",
    inline: true,
    input: "fork()",
    expected: "<code>fork()</code>",
  },

  // Italian prose safety — ZERO false positives!
  {
    name: "Prose safety: plain Italian option with parenthetical stays prose",
    inline: true,
    input: "Inserisce un'interruzione di riga (a capo) senza aprire un nuovo paragrafo.",
    expected: "Inserisce un&#39;interruzione di riga (a capo) senza aprire un nuovo paragrafo.",
  },
  {
    name: "Prose safety: Italian option with colon stays prose",
    inline: true,
    input: "Serve a collegare un foglio di stile esterno: CSS",
    expected: "Serve a collegare un foglio di stile esterno: CSS",
  },
  {
    name: "Prose safety: Italian option with hyphenated technical term stays prose",
    inline: true,
    input: "Un elemento block-level",
    expected: "Un elemento block-level",
  },
  {
    name: "Prose safety: Vero / Falso / Tutte le precedenti stay prose",
    inline: true,
    input: "Tutte le precedenti",
    expected: "Tutte le precedenti",
  },
  {
    name: "Prose safety: Italian option mentioning == stays prose (no false whole wrap)",
    inline: true,
    input: "Il simbolo == confronta due valori tra loro",
    expected: "Il simbolo == confronta due valori tra loro",
  },
  {
    name: "Prose safety: mixed prose + inline tags only wraps the tags",
    inline: true,
    input: "Nota: il tag <br> va a capo e <hr> traccia una linea.",
    expected: "Nota: il tag <code>&lt;br&gt;</code> va a capo e <code>&lt;hr&gt;</code> traccia una linea.",
  },
  {
    name: "Prose safety: math comparison a<b e c>d is NOT falsely treated as generic",
    inline: true,
    input: "Se a<b e c>d allora il risultato è vero",
    expected: "Se a&lt;b e c&gt;d allora il risultato è vero",
  },

  // Security / XSS hardening (pre-DOMPurify)
  {
    name: "Security: raw <script>, <img onerror>, <svg onload>, <iframe> escaped",
    inline: false,
    input:
      '<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n<svg onload=alert(1)>\n<iframe src="https://evil.test"></iframe>',
    includes: [
      "&lt;script&gt;alert(1)&lt;/script&gt;",
      "&lt;img src=x onerror=alert(1)&gt;",
      "&lt;svg onload=alert(1)&gt;",
    ],
    excludes: ["<script", "<img", "<svg", "<iframe"],
  },

  // Authentic Markdown preserved
  {
    name: "Markdown: bold, italic, underscore prose italic, code, strikethrough, autolink",
    inline: true,
    input: "**Grassetto**, *corsivo*, _corsivo con spazi_, `<br>`, ~~barrato~~, <https://example.com>",
    expected:
      '<strong>Grassetto</strong>, <em>corsivo</em>, <em>corsivo con spazi</em>, <code>&lt;br&gt;</code>, <del>barrato</del>, <a href="https://example.com">https://example.com</a>',
  },
  {
    name: "Markdown: standalone URL autolink option stays clickable link",
    inline: true,
    input: "<https://w3schools.com>",
    expected: '<a href="https://w3schools.com">https://w3schools.com</a>',
  },
  {
    name: "Markdown: explicit backslash escape for \\*non corsivo\\*",
    inline: true,
    input: "\\*non corsivo\\*",
    expected: "*non corsivo*",
  },
  {
    name: "Markdown: bold wrapping an un-backticked tag formats both cleanly",
    inline: false,
    input: '**Attenzione:** il tag <input type="text"> è vuoto.',
    expected: "<p><strong>Attenzione:</strong> il tag <code>&lt;input type=&quot;text&quot;&gt;</code> è vuoto.</p>\n",
  },
  {
    name: "Markdown: block lists, fenced code and Markdown image preserved",
    inline: false,
    input:
      "**Domanda:** analizza **questo `<pre>`**:\n\n- Voce 1\n- Voce 2\n\n![Schema](/exam/tok/assets/abc)\n\n```c\n#include <stdio.h>\n```",
    includes: [
      "<strong>Domanda:</strong>",
      "<strong>questo <code>&lt;pre&gt;</code></strong>",
      "<ul>\n<li>Voce 1</li>\n<li>Voce 2</li>\n</ul>",
      '<img src="/exam/tok/assets/abc" alt="Schema">',
      '<pre><code class="language-c">#include &lt;stdio.h&gt;\n</code></pre>',
    ],
  },
];

let passed = 0;
for (const tc of cases) {
  const actual = renderSafeMarkdownHtml(tc.input, tc.inline);
  if (tc.expected !== undefined) {
    assert.equal(actual, tc.expected, `FAILED [${tc.name}]\n  input:  ${tc.input}\n  actual: ${actual}`);
  }
  if (tc.includes) {
    for (const needle of tc.includes) {
      assert.ok(
        actual.includes(needle),
        `FAILED [${tc.name}] missing ${JSON.stringify(needle)}\n  actual: ${actual}`
      );
    }
  }
  if (tc.excludes) {
    for (const forbidden of tc.excludes) {
      assert.ok(
        !actual.includes(forbidden),
        `FAILED [${tc.name}] unexpectedly contained ${JSON.stringify(forbidden)}\n  actual: ${actual}`
      );
    }
  }
  passed += 1;
}

console.log(`PASS safeMarkdown regression suite: ${passed}/${cases.length} cases verified across all 9 languages.`);
