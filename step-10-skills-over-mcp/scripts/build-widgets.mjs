import { build } from "esbuild";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const widgetsDir = join(root, "src", "widgets");
const outDir = join(root, "dist", "widgets");
const generatedDir = join(root, "src", "generated");

async function discoverEntries() {
  const entries = await readdir(widgetsDir, { withFileTypes: true }).catch(() => []);
  const widgets = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const base = join(widgetsDir, entry.name);
    for (const file of ["main.tsx", "main.ts", "index.tsx", "index.ts"]) {
      try {
        await readFile(join(base, file));
        widgets.push({ name: entry.name, entry: join(base, file) });
        break;
      } catch {}
    }
  }
  return widgets;
}

function html(shellTitle, js) {
  const safeJs = js.replaceAll("</script", "<\\/script").replaceAll("</script", "<\\/script");
  const safeTitle = shellTitle.replace(/[<>&"]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root{color-scheme:light dark;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;}
    html,body{min-height:360px;}
    body{margin:0;padding:12px;background:Canvas;color:CanvasText;box-sizing:border-box;}
    #root{min-height:336px;}
    .muted{opacity:.75}
    .error{color:#b42318;white-space:pre-wrap;word-break:break-word}
    button,input,select{font:inherit}
  </style>
</head>
<body>
  <div id="root"><p class="muted">Loading widget...</p></div>
  <script>
    (function () {
      function show(msg) {
        var root = document.getElementById('root');
        if (!root) return;
        root.innerHTML = '<p class="error" role="alert"></p>';
        var el = root.querySelector('.error');
        if (el) el.textContent = 'Widget error: ' + msg;
      }
      window.addEventListener('error', function (e) {
        show((e && e.message) || String(e));
      });
      window.addEventListener('unhandledrejection', function (e) {
        var r = e && e.reason;
        show((r && (r.stack || r.message)) || String(r));
      });
    })();
  </script>
  <script type="module">${safeJs}</script>
</body>
</html>`;
}

function constantName(name) {
  return name.replaceAll("-", "_").toUpperCase();
}

const widgets = await discoverEntries();
await mkdir(outDir, { recursive: true });
await mkdir(generatedDir, { recursive: true });
const htmlByWidget = new Map();
for (const widget of widgets) {
  const result = await build({
    entryPoints: [widget.entry],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    minify: true,
    write: false,
    sourcemap: false,
    loader: { ".ts": "ts", ".tsx": "tsx", ".css": "css" },
  });
  const jsFile =
    result.outputFiles.find((f) => f.path.endsWith(".js")) ??
    result.outputFiles[0];
  const js = jsFile?.text ?? "";
  if (!js.trim()) {
    throw new Error(`Widget build produced no JavaScript for ${widget.name} (${widget.entry})`);
  }
  const document = html(widget.name, js);
  htmlByWidget.set(widget.name, document);
  await writeFile(join(outDir, `${widget.name}.html`), document, "utf8");
  console.log(`built ${widget.name} (${js.length} chars)`);
}
if (widgets.length === 0) console.log("no widgets found (src/widgets/*/main.tsx)");

const exports = widgets.map((widget) => {
  const value = JSON.stringify(htmlByWidget.get(widget.name) ?? "");
  return `export const ${constantName(widget.name)}_HTML = ${value};`;
});
const mapEntries = widgets.map(
  (widget) => `  "${widget.name}": ${constantName(widget.name)}_HTML,`,
);
await writeFile(
  join(generatedDir, "widget-html.ts"),
  `${exports.join("\n")}\n\nexport const WIDGET_HTML: Record<string, string> = {\n${mapEntries.join("\n")}\n};\n`,
  "utf8",
);
await writeFile(
  join(generatedDir, "widget-html.ts"),
  `${exports.join("\n")}\n\nexport const WIDGET_HTML: Record<string, string> = {\n${mapEntries.join("\n")}\n};\n`,
  "utf8",
);
