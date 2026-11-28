/**
 * Dev utility: poke the live Antigravity renderer over CDP.
 *
 *   node tools/cdp-probe.mjs --list
 *   node tools/cdp-probe.mjs "window.__promptEnhancer.diag()"
 *   node tools/cdp-probe.mjs "document.querySelector('.agy-composer-footer').children.length" --port=9222
 *   node tools/cdp-probe.mjs --shot=out.png --clip=460,700,800,200
 *
 * Port defaults to whatever DevToolsActivePort advertises.
 */
import fs from "node:fs";
import { CdpSession, discoverCdpPort, isWorkbenchTarget, listTargets } from "../src/daemon/cdp.mjs";

const argv = process.argv.slice(2);
const flag = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const positional = argv.filter((a) => !a.startsWith("--"));

const explicit = Number(flag("port") || 0);
const port = explicit || (await discoverCdpPort({}));
if (!port) {
  console.error("找不到 Antigravity 调试端口（需要 --remote-debugging-port 启动）");
  process.exit(1);
}

const targets = ((await listTargets(port)) || []).filter(isWorkbenchTarget);
if (!targets.length) {
  console.error(`端口 ${port} 上没有可用的页面目标`);
  process.exit(1);
}

if (argv.includes("--list")) {
  for (const t of targets) console.log(`${t.id}\t${t.url}`);
  process.exit(0);
}

const target = targets[0];
const session = await new CdpSession(target.webSocketDebuggerUrl).connect();

try {
  if (flag("shot")) {
    const out = flag("shot");
    const params = { format: "png" };
    const clip = flag("clip");
    if (clip) {
      const [x, y, width, height] = clip.split(",").map(Number);
      params.clip = { x, y, width, height, scale: 2 };
    }
    const res = await session.send("Page.captureScreenshot", params);
    fs.writeFileSync(out, Buffer.from(res.data, "base64"));
    console.log(`saved ${out}`);
  } else {
    const expression = positional[0] || "location.href";
    const value = await session.evaluate(expression, { awaitPromise: true });
    console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  }
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
} finally {
  session.close();
}
