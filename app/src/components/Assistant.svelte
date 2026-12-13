<script lang="ts">
  // The Claude assistant (desktop app): draw a diagram from a description or a picture, rework the
  // open one, or analyse a scenario for clues, STRIDE issues and NIST / ISO 27001 controls.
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

  let text = $state("");
  let attachments = $state.raw<claude.Attachment[]>([]);
  let withDiagram = $state(true);
  let busy = $state<string | null>(null);
  let seconds = $state(0);
  let error = $state("");
  let result = $state.raw<claude.Analysis | null>(null);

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

  async function run(label: string, job: () => Promise<void>) {
    busy = label;
    error = "";
    seconds = 0;
    const tick = setInterval(() => seconds++, 1000);
    try {
      await job();
    } catch (e: any) {
      error = String(e?.message ?? e);
    } finally {
      clearInterval(tick);
      busy = null;
    }
  }

  const draw = (improve: boolean) => run(improve ? "Reworking the diagram" : "Drawing", async () => {
    if (!palette) throw new Error("The threat engine is still loading; try again in a moment.");
    const s = improve
      ? await claude.improve(text, attachments, palette, current() ?? "{}")
      : await claude.sketch(text, attachments, palette);
    if (!s.elements.length) throw new Error("Claude found nothing to draw. Describe the system, or attach a picture of it.");
    onsketch(s, improve);
  });

  const analyse = () => run("Analysing", async () => {
    result = await claude.analyse(text, attachments, withDiagram && hasModel ? current() : null);
  });

  const empty = $derived(!text.trim() && !attachments.length);
  const SEVERITY: Record<string, string> = { Critical: "crit", High: "high", Medium: "med", Low: "low" };
</script>

<aside class="assistant" aria-label="Claude assistant">
  <header>
    <Icon name="spark" /><b>Claude</b>
    <span class="who">your Claude Code account</span>
    <button class="btn icon" onclick={onclose} aria-label="Close the assistant"><Icon name="close" size={14} /></button>
  </header>

  <div class="ask">
    <textarea class="input" bind:value={text} onpaste={paste} rows="7" disabled={!!busy}
      placeholder="Describe a system, paste a problem statement or case study, or paste a screenshot of a diagram."></textarea>
    <div class="files">
      <button class="btn small" onclick={attach} disabled={!!busy}><Icon name="attach" size={14} />Attach</button>
      {#each attachments as a, i (i)}
        <span class="chip">{a.name}<button aria-label={`Remove ${a.name}`} onclick={() => (attachments = attachments.filter((_, j) => j !== i))}>×</button></span>
      {/each}
    </div>
    <div class="go">
      <button class="btn primary" onclick={() => draw(false)} disabled={!!busy || empty}>Draw diagram</button>
      {#if hasModel}<button class="btn" onclick={() => draw(true)} disabled={!!busy}>Improve current</button>{/if}
      <button class="btn" onclick={analyse} disabled={!!busy || (empty && !(hasModel && withDiagram))}>Analyse</button>
    </div>
    {#if hasModel}
      <label class="opt"><input type="checkbox" bind:checked={withDiagram} /> Analyse the open diagram too</label>
    {/if}
  </div>

  <div class="out" aria-live="polite">
    {#if busy}
      <p class="status">{busy}… {seconds}s</p>
    {:else if error}
      <p class="error">{error}</p>
    {/if}
    {#if result && !busy}
      <p class="summary">{result.summary}</p>
      {#if hasModel}
        <div class="bar">
          <button class="btn small" onclick={() => result && onnote(claude.asText(result))}>Save to Notes</button>
        </div>
      {/if}
      {#if result.clues.length}
        <h3>Clues</h3>
        <ul class="clues">{#each result.clues as c}<li><b>{c.clue}</b> {c.why}</li>{/each}</ul>
      {/if}
      <h3>Findings ({result.findings.length})</h3>
      {#each result.findings as f}
        <article class="finding">
          <div class="head"><span class="sev {SEVERITY[f.severity]}">{f.severity}</span><b>{f.title}</b></div>
          <div class="stride">{f.stride.join(" · ")} — {f.affected}</div>
          <p><span class="k">Evidence</span> {f.evidence}</p>
          <p><span class="k">Do</span> {f.recommendation}</p>
          {#if f.nist.length}<p><span class="k">NIST</span> {f.nist.join("; ")}</p>{/if}
          {#if f.iso.length}<p><span class="k">ISO 27001</span> {f.iso.join("; ")}</p>{/if}
        </article>
      {/each}
      {#if result.questions.length}
        <h3>Ask the owner</h3>
        <ul>{#each result.questions as q}<li>{q}</li>{/each}</ul>
      {/if}
    {/if}
    {#if !busy && !result && !error}
      <p class="hint">Claude runs through the Claude Code CLI on this computer, signed in as you. What you type and attach goes to Claude; nothing else from the computer does.</p>
    {/if}
  </div>
</aside>

<style>
  .assistant { position: fixed; top: 52px; right: 8px; bottom: 36px; width: min(440px, calc(100vw - 16px)); z-index: 30;
    display: flex; flex-direction: column; background: var(--panel); border: 1px solid var(--border-strong); border-radius: 8px;
    box-shadow: 0 8px 28px rgb(0 0 0 / 0.18); overflow: hidden; }
  header { display: flex; align-items: center; gap: var(--s-2); padding: var(--s-2) var(--s-3); border-bottom: 1px solid var(--border); }
  header .who { color: var(--muted); font-size: var(--fs-small); flex: 1; }
  .ask { display: flex; flex-direction: column; gap: var(--s-2); padding: var(--s-3); border-bottom: 1px solid var(--border); }
  .ask textarea { height: auto; resize: vertical; padding: var(--s-2); line-height: 1.45; }
  .files { display: flex; flex-wrap: wrap; gap: var(--s-1); align-items: center; }
  .chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 4px; background: var(--hover); font-size: var(--fs-small); }
  .chip button { border: 0; background: none; color: var(--muted); cursor: pointer; padding: 0 2px; }
  .go { display: flex; gap: var(--s-2); flex-wrap: wrap; }
  .opt { font-size: var(--fs-small); color: var(--muted); display: flex; gap: 6px; align-items: center; }
  .btn.small { height: 26px; padding: 0 var(--s-2); font-size: var(--fs-small); }
  .out { flex: 1; overflow: auto; padding: var(--s-3); }
  .status, .hint { color: var(--muted); }
  .error { color: var(--danger-600); white-space: pre-wrap; }
  .summary { margin-top: 0; }
  .bar { margin-bottom: var(--s-2); }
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
