<script lang="ts">
  // The assistant (desktop app), as a conversation: ask anything, draw a diagram from a description
  // or a picture, rework the open one, or analyse a scenario; every follow-up builds on the turns
  // before it. Attachments belong to the conversation and go with each turn.
  import { tick } from "svelte";
  import Icon from "./Icon.svelte";
  import * as claude from "../lib/claude";
  import type { Palette } from "../lib/types";

  let { palette, hasModel, current, onsketch, onnote, onclose }: {
    palette: Palette | null;
    hasModel: boolean;
    current: () => string | null; // the open diagram, as claude.describe gives it
    onsketch: (s: claude.Sketch, improved: boolean) => void;
    onnote: (text: string) => void;
    onclose: () => void;
  } = $props();

  type Entry =
    | { role: "user"; text: string; action: string }
    | { role: "assistant"; kind: "answer"; text: string }
    | { role: "assistant"; kind: "analysis"; analysis: claude.Analysis }
    | { role: "assistant"; kind: "sketch"; sketch: claude.Sketch }
    | { role: "error"; text: string };

  let thread = $state.raw<Entry[]>([]);
  let text = $state("");
  let attachments = $state.raw<claude.Attachment[]>([]);
  let withDiagram = $state(true);
  let busy = $state<string | null>(null);
  let seconds = $state(0);
  let log: HTMLDivElement | undefined = $state();

  /** The thread as the model reads it: errors left out. */
  const history = (): claude.Turn[] => thread.flatMap((e): claude.Turn[] => {
    if (e.role === "user") return [{ role: "user", text: e.action === "Ask" ? e.text : `(${e.action}) ${e.text}` }];
    if (e.role === "error") return [];
    if (e.kind === "answer") return [{ role: "assistant", text: e.text }];
    if (e.kind === "analysis") return [{ role: "assistant", text: claude.asText(e.analysis) }];
    return [{ role: "assistant", text: claude.sketchText(e.sketch) }];
  });

  async function attach() {
    const [dialog, fs] = await Promise.all([import("@tauri-apps/plugin-dialog"), import("@tauri-apps/plugin-fs")]);
    const paths = await dialog.open({
      multiple: true, directory: false,
      filters: [{ name: "Pictures, PDFs and text", extensions: ["png", "jpg", "jpeg", "gif", "webp", "pdf", "txt", "md", "json"] }],
    });
    for (const p of paths ?? []) attachments = [...attachments, { name: p.split(/[\\/]/).pop()!, bytes: await fs.readFile(p) }];
  }

  // a screenshot pasted into the text box comes along as an attachment
  async function paste(e: ClipboardEvent) {
    const pics = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
    if (!pics.length) return;
    e.preventDefault();
    for (const f of pics) {
      const name = `pasted-${attachments.length + 1}.${f.type.split("/")[1] || "png"}`;
      attachments = [...attachments, { name, bytes: new Uint8Array(await f.arrayBuffer()) }];
    }
  }

  const scroll = () => tick().then(() => log?.scrollTo({ top: log.scrollHeight, behavior: "smooth" }));

  async function run(action: string, job: (said: string, before: claude.Turn[], diagram: string | null) => Promise<Entry>) {
    const said = text.trim();
    const before = history();
    const diagram = withDiagram && hasModel ? current() : null;
    thread = [...thread, { role: "user", text: said || "(see the attachments)", action }];
    text = "";
    busy = action;
    seconds = 0;
    scroll();
    const timer = setInterval(() => seconds++, 1000);
    try {
      thread = [...thread, await job(said, before, diagram)];
    } catch (e: any) {
      thread = [...thread, { role: "error", text: String(e?.message ?? e) }];
    } finally {
      clearInterval(timer);
      busy = null;
      scroll();
    }
  }

  const send = () => run("Ask", async (said, before, diagram) =>
    ({ role: "assistant", kind: "answer", text: await claude.chat(said || "Look at the attachments.", attachments, diagram, before) }));

  const draw = (improve: boolean) => run(improve ? "Improve current" : "Draw diagram", async (said, before) => {
    if (!palette) throw new Error("The threat engine is still loading; try again in a moment.");
    const s = improve
      ? await claude.improve(said, attachments, palette, current() ?? "{}", before)
      : await claude.sketch(said, attachments, palette, before);
    if (!s.elements.length) throw new Error("Nothing to draw. Describe the system, or attach a picture of it.");
    onsketch(s, improve);
    return { role: "assistant", kind: "sketch", sketch: s };
  });

  const analyse = () => run("Analyse", async (said, before, diagram) =>
    ({ role: "assistant", kind: "analysis", analysis: await claude.analyse(said, attachments, diagram, before) }));

  function reset() {
    thread = [];
    attachments = [];
    text = "";
  }

  const empty = $derived(!text.trim() && !attachments.length && !thread.length);
  const SEVERITY: Record<string, string> = { Critical: "crit", High: "high", Medium: "med", Low: "low" };
</script>

<aside class="assistant" aria-label="Assistant">
  <header>
    <Icon name="spark" /><b>Assistant</b>
    <span class="grow"></span>
    {#if thread.length}<button class="btn small" onclick={reset} disabled={!!busy}>New chat</button>{/if}
    <button class="btn icon" onclick={onclose} aria-label="Close the assistant"><Icon name="close" size={14} /></button>
  </header>

  <div class="log" bind:this={log} aria-live="polite">
    {#each thread as e, i (i)}
      {#if e.role === "user"}
        <div class="asked"><span class="act">{e.action}</span>{e.text}</div>
      {:else if e.role === "error"}
        <p class="error">{e.text}</p>
      {:else if e.kind === "answer"}
        <div class="reply text">{e.text}</div>
      {:else if e.kind === "sketch"}
        <div class="reply">Drew <b>{e.sketch.title}</b>: {e.sketch.elements.length} elements, {e.sketch.flows.length} flows{e.sketch.boundaries.length ? `, ${e.sketch.boundaries.length} trust boundaries` : ""}.{#if e.sketch.assumptions.length} Assumptions are in Notes.{/if}</div>
      {:else}
        {@const a = e.analysis}
        <div class="reply">
          <p class="summary">{a.summary}</p>
          {#if hasModel}<button class="btn small" onclick={() => onnote(claude.asText(a))}>Save to Notes</button>{/if}
          {#if a.clues.length}
            <h3>Clues</h3>
            <ul class="clues">{#each a.clues as c}<li><b>{c.clue}</b> {c.why}</li>{/each}</ul>
          {/if}
          <h3>Findings ({a.findings.length})</h3>
          {#each a.findings as f}
            <article class="finding">
              <div class="head"><span class="sev {SEVERITY[f.severity]}">{f.severity}</span><b>{f.title}</b></div>
              <div class="stride">{f.stride.join(" · ")}: {f.affected}</div>
              <p><span class="k">Evidence</span> {f.evidence}</p>
              <p><span class="k">Do</span> {f.recommendation}</p>
              {#if f.nist.length}<p><span class="k">NIST</span> {f.nist.join("; ")}</p>{/if}
              {#if f.iso.length}<p><span class="k">ISO 27001</span> {f.iso.join("; ")}</p>{/if}
            </article>
          {/each}
          {#if a.questions.length}
            <h3>Ask the owner</h3>
            <ul>{#each a.questions as q}<li>{q}</li>{/each}</ul>
          {/if}
        </div>
      {/if}
    {:else}
      <p class="hint">Describe a system, paste a problem statement or case study, or paste a screenshot of a diagram. Then ask, draw, or analyse, and keep going: every follow-up builds on the conversation.</p>
      <p class="hint">It runs on Claude Code on this computer (2.1.248 or later), signed in to your own account. What you write, your attachments and, when ticked, the open diagram are sent to Anthropic. Nothing is sent until you ask, draw or analyse.</p>
    {/each}
    {#if busy}<p class="status">{busy}… {seconds}s</p>{/if}
  </div>

  <div class="ask">
    <textarea class="input" bind:value={text} onpaste={paste} rows="3" disabled={!!busy}
      onkeydown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !empty) { e.preventDefault(); send(); } }}
      placeholder={thread.length ? "Ask a follow-up, or ask to add to or change a reply" : "Describe a system or paste a scenario"}></textarea>
    <div class="files">
      <button class="btn small" onclick={attach} disabled={!!busy}><Icon name="attach" size={14} />Attach</button>
      {#each attachments as a, i (i)}
        <span class="chip">{a.name}<button aria-label={`Remove ${a.name}`} onclick={() => (attachments = attachments.filter((_, j) => j !== i))}>×</button></span>
      {/each}
      {#if hasModel}<label class="opt"><input type="checkbox" bind:checked={withDiagram} /> include the open diagram</label>{/if}
    </div>
    <div class="go">
      <button class="btn primary" onclick={send} disabled={!!busy || empty} title="Ask (⌘/Ctrl+Enter)">Ask</button>
      <button class="btn" onclick={() => draw(false)} disabled={!!busy || empty}>Draw diagram</button>
      {#if hasModel}<button class="btn" onclick={() => draw(true)} disabled={!!busy}>Improve current</button>{/if}
      <button class="btn" onclick={analyse} disabled={!!busy || (empty && !(hasModel && withDiagram))}>Analyse</button>
    </div>
  </div>
</aside>

<style>
  .assistant { position: fixed; top: 52px; right: 8px; bottom: 36px; width: min(460px, calc(100vw - 16px)); z-index: 30;
    display: flex; flex-direction: column; background: var(--panel); border: 1px solid var(--border-strong); border-radius: 8px;
    box-shadow: 0 8px 28px rgb(0 0 0 / 0.18); overflow: hidden; }
  header { display: flex; align-items: center; gap: var(--s-2); padding: var(--s-2) var(--s-3); border-bottom: 1px solid var(--border); }
  .grow { flex: 1; }
  .log { flex: 1; overflow: auto; padding: var(--s-3); display: flex; flex-direction: column; gap: var(--s-2); }
  /* a running log: each request a muted line under a rule, its reply as plain text beneath */
  .asked { color: var(--muted); font-size: var(--fs-small); white-space: pre-wrap; padding-top: var(--s-3); border-top: 1px solid var(--border); }
  .asked:first-child { padding-top: 0; border-top: 0; }
  .act { font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; font-size: 11px; margin-right: var(--s-2); color: var(--text); }
  .reply { line-height: 1.5; }
  .reply.text { white-space: pre-wrap; }
  .ask { display: flex; flex-direction: column; gap: var(--s-2); padding: var(--s-3); border-top: 1px solid var(--border); }
  .ask textarea { height: auto; resize: vertical; padding: var(--s-2); line-height: 1.45; }
  .files { display: flex; flex-wrap: wrap; gap: var(--s-1); align-items: center; }
  .chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 4px; background: var(--hover); font-size: var(--fs-small); }
  .chip button { border: 0; background: none; color: var(--muted); cursor: pointer; padding: 0 2px; }
  .go { display: flex; gap: var(--s-2); flex-wrap: wrap; }
  .opt { font-size: var(--fs-small); color: var(--muted); display: flex; gap: 6px; align-items: center; margin-left: auto; }
  .btn.small { height: 26px; padding: 0 var(--s-2); font-size: var(--fs-small); }
  .status, .hint { color: var(--muted); margin: 0; }
  .error { color: var(--danger-600); white-space: pre-wrap; margin: 0; }
  .summary { margin-top: 0; }
  h3 { font-size: var(--fs-small); text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: var(--s-4) 0 var(--s-2); }
  ul { margin: 0; padding-left: 18px; }
  li { margin-bottom: 6px; }
  .clues b { font-weight: 600; }
  .finding { border: 1px solid var(--border); border-radius: 6px; padding: var(--s-2) var(--s-3); margin-bottom: var(--s-2); }
  .finding p { margin: 4px 0; font-size: var(--fs-small); }
  .finding .head { display: flex; gap: var(--s-2); align-items: baseline; }
  .stride { color: var(--muted); font-size: var(--fs-small); margin: 2px 0 6px; }
  .k { font-weight: 600; margin-right: 4px; }
  .sev { font-size: 11px; font-weight: 600; padding: 1px 6px; border-radius: 3px; background: var(--hover); }
  .sev.crit, .sev.high { background: var(--danger-100); color: var(--danger-600); }
  .sev.med { background: var(--warning-100); color: var(--warning-600); }
  .sev.low { background: var(--success-100); color: var(--success-600); }
</style>
