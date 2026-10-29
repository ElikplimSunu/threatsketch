// A demo video of the web version: draw a small model from scratch, watch the threats appear,
// triage one, review, switch to TMT's layout, end on the report. Records the production build.
// Usage: npm run build && npx vite preview --port 4173 &  then  node scripts/demo-video.mjs [outDir]
// Frames come from Chrome's screencast (sharper than a recorded video); ffmpeg joins them, each
// shown until the next one, so the timing is real.
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] ?? "demo";
const base = process.argv[3] ?? "http://localhost:4173/";
const size = { width: 1440, height: 810 }; // 16:9
const scale = 4 / 3; // frames at 1920x1080
mkdirSync(join(out, "frames"), { recursive: true });

// a cursor and a caption bar, drawn into the page (a headless recording has neither)
const overlay = function draw() {
  if (!document.body) return addEventListener("DOMContentLoaded", draw, { once: true }); // too early
  if (document.getElementById("demo-cursor")) return;
  const style = document.createElement("style");
  style.textContent = `
    #demo-cursor { position: fixed; z-index: 2147483647; width: 22px; height: 22px; pointer-events: none;
      left: 0; top: 0; transform: translate(-3px, -2px); transition: transform 60ms linear; }
    #demo-cursor.down svg { transform: scale(0.85); }
    #demo-caption { position: fixed; z-index: 2147483646; left: 50%; bottom: 46px; transform: translateX(-50%);
      max-width: 860px; padding: 12px 20px; border-radius: 6px; background: rgba(24, 29, 35, 0.92); color: #fbfcfc;
      font: 500 19px/1.4 "IBM Plex Sans", system-ui, sans-serif; text-align: center; pointer-events: none;
      opacity: 0; transition: opacity 250ms ease; }
    #demo-caption.on { opacity: 1; }
    .demo-ripple { position: fixed; z-index: 2147483646; width: 34px; height: 34px; margin: -17px 0 0 -17px;
      border-radius: 50%; border: 3px solid #3e6f9b; pointer-events: none; animation: demo-ripple .6s ease-out forwards; }
    @keyframes demo-ripple { from { transform: scale(.3); opacity: 1 } to { transform: scale(1.4); opacity: 0 } }
    #demo-card { position: fixed; inset: 0; z-index: 2147483645; display: flex; flex-direction: column; align-items: center;
      justify-content: center; gap: 10px; background: #1f3f5c; color: #fbfcfc; font-family: "IBM Plex Sans", system-ui, sans-serif;
      opacity: 0; transition: opacity .6s ease; pointer-events: none; }
    #demo-card.on { opacity: 1; }
    #demo-card h1 { margin: 0 0 6px; font-size: 52px; font-weight: 600; letter-spacing: -0.01em; }
    #demo-card p { margin: 0; font-size: 23px; color: #cfdbe6; }`;
  document.head.appendChild(style);
  const cursor = document.createElement("div");
  cursor.id = "demo-cursor";
  cursor.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 13.8 L10.6 20.4 L13.2 19.2 L10.1 12.7 L16 12.7 Z" fill="#181d23" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  const caption = document.createElement("div");
  caption.id = "demo-caption";
  const card = document.createElement("div");
  card.id = "demo-card";
  document.body.append(card, cursor, caption);
  addEventListener("mousemove", (e) => (cursor.style.left = `${e.clientX}px`, cursor.style.top = `${e.clientY}px`), true);
  addEventListener("mousedown", (e) => {
    cursor.classList.add("down");
    const r = document.createElement("div");
    r.className = "demo-ripple";
    r.style.left = `${e.clientX}px`;
    r.style.top = `${e.clientY}px`;
    document.body.appendChild(r);
    setTimeout(() => r.remove(), 700);
  }, true);
  addEventListener("mouseup", () => cursor.classList.remove("down"), true);
};

const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: size, deviceScaleFactor: scale });
await context.addInitScript(overlay);
const page = await context.newPage();

const frames = []; // [file, timestamp in seconds]
let recording = false;
const cdp = await context.newCDPSession(page);
cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
  cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  if (!recording) return;
  const file = join(out, "frames", `${String(frames.length).padStart(5, "0")}.jpg`);
  writeFileSync(file, Buffer.from(data, "base64"));
  frames.push([file, metadata.timestamp]);
});
async function record(on) {
  if (on) await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, everyNthFrame: 1 });
  recording = on;
}
let at = { x: size.width / 2, y: size.height / 2 };

const pause = (ms) => page.waitForTimeout(ms);
async function say(text, ms = 2600) {
  await page.evaluate((t) => {
    const c = document.getElementById("demo-caption");
    c.textContent = t;
    c.classList.toggle("on", !!t);
  }, text);
  if (ms) await pause(ms);
}
async function card(lines, ms) {
  await page.evaluate((l) => {
    const c = document.getElementById("demo-card");
    if (l) c.innerHTML = `<h1></h1>${l.slice(1).map(() => "<p></p>").join("")}`;
    if (l) { c.querySelector("h1").textContent = l[0]; c.querySelectorAll("p").forEach((p, i) => (p.textContent = l[i + 1])); }
    c.classList.toggle("on", !!l);
  }, lines);
  await pause(ms);
}
async function moveTo(x, y, steps = 24) {
  await page.mouse.move(x, y, { steps });
  at = { x, y };
}
async function point(locator) {
  await locator.scrollIntoViewIfNeeded(); // a stencil low in the list, say
  const b = await locator.boundingBox();
  await moveTo(b.x + b.width / 2, b.y + b.height / 2);
  await pause(180);
}
async function click(locator) {
  await point(locator);
  await page.mouse.down();
  await page.mouse.up();
  await pause(350);
}
async function type(locator, text) {
  await click(locator);
  await locator.press("ControlOrMeta+a");
  await locator.pressSequentially(text, { delay: 45 });
  await locator.press("Enter");
  await pause(400);
}
async function typeArea(locator, text) { // a multi-line box: leaving it saves
  await click(locator);
  await locator.pressSequentially(text, { delay: 35 });
  await locator.blur();
  await pause(400);
}
const graph = (fn, arg) => page.evaluate(fn, arg);
const plus = async (id, side) => {
  const node = page.locator(`g.x6-node[data-cell-id="${id}"]`);
  const b = await node.boundingBox();
  await moveTo(b.x + b.width / 2, b.y + b.height / 2);
  await pause(250);
  return node.locator(`[port-group="${side}"] circle`);
};

// --- 1. start --------------------------------------------------------------------------------
await page.goto(base);
await page.getByTestId("engine-status").getByText("Knowledge Base").waitFor({ timeout: 60_000 });
await moveTo(1400, 790, 1); // out of the way of the card
await card(["ThreatSketch", "Microsoft TMT's threat modelling, on any computer", "The web version: nothing to install"], 50);
await record(true);
await pause(3400);
await card(null, 800);
await say("Open the web version, start a new threat model.", 1600);
await click(page.getByRole("button", { name: "New threat model" }));
await type(page.getByTestId("model-title"), "Course portal");
await say("Draw a data-flow diagram. The threats come from TMT's own SDL template.", 2400);

// --- 2. draw ---------------------------------------------------------------------------------
const added = [];
for (const [stencil, name, fresh] of [["Human User", "Student", "External interactor"], ["Web Application", "Course portal", "Process"], ["SQL Database", "Grades DB", "Data store"]]) {
  await click(page.getByRole("button", { name: new RegExp(`^${stencil}`) }));
  await page.waitForFunction((f) => document.querySelector("[data-testid=element-name]")?.value === f, fresh, { timeout: 8000 });
  await pause(300); // the stencil's analysis lands
  const id = await graph(() => window.threatsketch.editor.graph.getSelectedCells()[0]?.id);
  await type(page.getByTestId("element-name"), name);
  added.push(id);
}
const [student, portal, db] = added;
// lay them out the way you would by dragging, and frame the view
await graph(([a, b, c]) => {
  const g = window.threatsketch.editor.graph;
  g.getCellById(a).position(60, 230);
  g.getCellById(b).position(470, 210);
  g.getCellById(c).position(840, 240);
  g.zoomToFit({ padding: 120, maxScale: 1 });
}, added);
await pause(600);

await say("Hover a shape for its + handles. Click one to connect to the nearest shape.", 1200);
await click(await plus(student, "right"));
await type(page.getByTestId("element-name"), "Sign in");
await say("The threats appear as you draw: no export, no second tool.", 2200);
await click(await plus(portal, "right"));
await type(page.getByTestId("element-name"), "Save grade");
await click(await plus(db, "left"));
await type(page.getByTestId("element-name"), "Read grades");
await say("Two flows between the same shapes bow apart, as in TMT.", 2400);

// --- 3. trust boundary ---------------------------------------------------------------------------
await say("Add a trust boundary: threats change when data crosses it, as in TMT.", 600);
const pal = page.getByRole("button", { name: /^Generic Trust Border Boundary/ });
await pal.scrollIntoViewIfNeeded();
const from = await pal.boundingBox();
const portalBox = await page.locator(`g.x6-node[data-cell-id="${portal}"]`).boundingBox();
await moveTo(from.x + from.width / 2, from.y + from.height / 2);
await page.mouse.down();
await moveTo(portalBox.x - 40, portalBox.y - 70, 40);
await page.mouse.up();
await pause(300);
const dropped = await graph(() => window.threatsketch.editor.graph.getNodes().some((n) => n.shape === "trust-boundary-box"));
if (!dropped) await click(pal); // the drag did not take: add it from the list instead
await graph(([b, c]) => { // size it round the portal and the database, as you would by dragging its corner
  const g = window.threatsketch.editor.graph;
  const box = g.getNodes().find((n) => n.shape === "trust-boundary-box");
  const r = g.getCellById(b).getBBox().union(g.getCellById(c).getBBox());
  box.position(r.x - 50, r.y - 70);
  box.resize(r.width + 100, r.height + 120);
}, [portal, db]);
await type(page.getByTestId("element-name"), "University network");
await say("", 0);
await pause(1800);

// --- 4. triage -------------------------------------------------------------------------------
await say("Triage each threat: state, priority and a justification, saved TMT's way.", 600);
await click(page.getByTestId("threat-row").first());
await click(page.getByTestId("threat-state"));
await page.getByTestId("threat-state").selectOption("Mitigated");
await pause(500);
const just = page.getByTestId("threat-justification");
await click(just);
await just.pressSequentially("Students sign in with the university's single sign-on and MFA.", { delay: 30 });
await just.blur();
await pause(1600);

// --- 5. review -------------------------------------------------------------------------------
await moveTo(at.x - 200, at.y - 380);
const blank = await page.locator(".canvas").boundingBox();
await moveTo(blank.x + 60, blank.y + 60);
await page.mouse.click(blank.x + 60, blank.y + 60);
await pause(400);
await say("Before you hand it in, a review list says what a reader would trip over.", 2600);
await typeArea(page.locator(".props").getByLabel("Description", { exact: true }), "A course portal where students sign in to see their grades.");
await say("", 0);
await pause(1200);

// --- 6. TMT's layout --------------------------------------------------------------------------
await say("Coming from TMT? Switch to its menu bar, toolbar and Analysis view.", 600);
await click(page.getByRole("button", { name: "TMT layout" }));
await pause(800);
await click(page.getByRole("menuitem", { name: "View", exact: true }));
await pause(1200);
await click(page.getByRole("menuitemradio", { name: "Analysis view" }));
await pause(2200);
await click(page.getByRole("button", { name: "TMT layout" }));
await pause(600);

// --- 7. the report ----------------------------------------------------------------------------
await say("Export TMT's report as HTML or PDF, its CSV, or a .tm7 that opens in TMT.", 600);
await click(page.getByRole("button", { name: "Export", exact: true }));
await pause(2200);
await click(page.getByRole("button", { name: "Export", exact: true }));
const html = await graph(async () => window.threatsketch.engine.reportHtml(window.threatsketch.editor.snapshot()));
await page.setContent(html, { waitUntil: "load" });
await page.evaluate(overlay);
await moveTo(720, 450, 1);
await say("A report in TMT's layout, ready to print.", 2600);
for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 260); await pause(380); }
await say("", 300);
await moveTo(1400, 790, 12);
await card(["ThreatSketch", "Free and open source: github.com/ElikplimSunu/threatsketch", "In the browser, or for macOS, Windows and Linux"], 4200);

const end = Date.now() / 1000;
await record(false);
await cdp.send("Page.stopScreencast");
await page.close();
await context.close();
await browser.close();

// each frame lasts until the next; the last one until the recording stopped
const list = frames.map(([file, t], i) => `file '${file}'\nduration ${((frames[i + 1]?.[1] ?? end) - t).toFixed(4)}`);
writeFileSync(join(out, "frames.txt"), `${list.join("\n")}\nfile '${frames.at(-1)[0]}'\n`);
const mp4 = join(out, "threatsketch-demo.mp4");
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(out, "frames.txt"),
  "-vf", "scale=1920:1080:flags=lanczos,fps=30", "-c:v", "libx264", "-crf", "18", "-preset", "slow",
  "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4]);
console.log(`${frames.length} frames -> ${mp4}`);
