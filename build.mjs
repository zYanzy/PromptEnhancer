import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Optional override, e.g. `node build.mjs --out=/tmp/app.html`. Useful when the
// default dist/ path is read-only for the current sandbox.
const outArg = process.argv.find((a) => a.startsWith("--out="));
const OUT_PATH = outArg
  ? path.resolve(outArg.slice("--out=".length))
  : path.join(__dirname, "dist/app.html");

const result = await esbuild.build({
  entryPoints: [path.join(__dirname, "src/app.js")],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
});

const bundledJs = result.outputFiles[0].text;
const template = fs.readFileSync(path.join(__dirname, "src/app.html"), "utf8");
const finalHtml = template.replace(
  "/* __INLINE_BUNDLE__ */",
  () => bundledJs.replace(/<\/script>/gi, "<\\/script>")
);

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, finalHtml, "utf8");
console.log(`Built ${path.relative(__dirname, OUT_PATH)} (${Buffer.byteLength(finalHtml, "utf8")} bytes)`);

// --- composer injector (loaded by daemon.mjs over CDP) -----------------------
// Kept unminified on purpose: the file is small and devtools debugging of the
// injected page script matters more than shaving a few KB.
const injector = await esbuild.build({
  entryPoints: [path.join(__dirname, "src/inject/injector.js")],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: false,
  legalComments: "none",
});
const injectPath = path.join(__dirname, "dist/inject.js");
fs.mkdirSync(path.dirname(injectPath), { recursive: true });
fs.writeFileSync(injectPath, injector.outputFiles[0].text, "utf8");
console.log(
  `Built ${path.relative(__dirname, injectPath)} (${Buffer.byteLength(
    injector.outputFiles[0].text,
    "utf8"
  )} bytes)`
);
