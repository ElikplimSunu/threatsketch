<script lang="ts">
  import { onMount } from "svelte";
  import Assistant from "./components/Assistant.svelte";
  import Icon from "./components/Icon.svelte";
  import MenuBar, { type Menu } from "./components/MenuBar.svelte";
  import Notes, { type Note } from "./components/Notes.svelte";
  import Palette from "./components/Palette.svelte";
  import Properties from "./components/Properties.svelte";
  import ThreatList from "./components/ThreatList.svelte";
  import { engine, type EngineState } from "./engine/client";
  import { Editor } from "./lib/editor";
  import * as claude from "./lib/claude";
  import * as files from "./lib/files";
  import * as updates from "./lib/updates";
  import type { Kind } from "./lib/shapes";
  import type { AnalyzeResult, Cell, Model, Palette as PaletteT } from "./lib/types";

  let canvas: HTMLDivElement | undefined = $state();
  let editor: Editor | null = null;

  let engineState = $state<EngineState>(engine.state);
  let palette = $state.raw<PaletteT | null>(null);
  let categories = $state.raw<string[]>([]);
  let model = $state.raw<Model | null>(null);
  let analysis = $state.raw<AnalyzeResult | null>(null);
  let version = $state(0); // bumped whenever the model changes underneath, to refresh what derives from it
  let selectedCell = $state<string | null>(null);
  let selectedThreat = $state<string | null>(null);
  let diagram = $state(0);
  let fileName = $state("");
  let handle: files.Handle | undefined;
  let dirty = $state(false);
  let focusName = $state(0);
  let notice = $state<{ text: string; tone: "info" | "error" } | null>(null);
  let threatHeight = $state(280);
  let draft = $state.raw(files.loadDraft());
  let dropping = $state(false);
  let renaming = $state<number | null>(null);
  let theme = $state<string>(readTheme());
  const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";
  let update = $state.raw<updates.Update | null>(null);

  // TMT's two views: Design shows the stencils and element properties, Analysis the threat list
  // and threat properties. Each pane can also be shown or hidden from the View menu.
  type View = "design" | "analysis";
  const LAYOUT: Record<View, { stencils: boolean; threats: boolean; props: boolean; notes: boolean }> = {
    design: { stencils: true, threats: false, props: true, notes: false },
    analysis: { stencils: false, threats: true, props: true, notes: false },
  };
  let bottom = $state<"threats" | "notes">("threats"); // the pane in front when both are open
  let view = $state<View>("design");
  let panes = $state({ ...LAYOUT.design });
  function setView(v: View) {
    view = v;
    panes = { ...LAYOUT[v] };
    bottom = "threats";
  }
  function showNotes(on = !panes.notes) {
    panes.notes = on;
    if (on) bottom = "notes";
  }

  // TMT's window (menu bar, toolbar, Design and Analysis views) is an option. The default layout
  // keeps the stencils, threat list and properties in view, so threats appear as you draw.
  type Layout = "simple" | "tmt";
  const LAYOUT_KEY = "threatsketch.layout";
  let layout = $state<Layout>(storedLayout());
  function storedLayout(): Layout {
    try { return localStorage.getItem(LAYOUT_KEY) === "tmt" ? "tmt" : "simple"; } catch { return "simple"; }
  }
  function setLayout(l: Layout) {
    layout = l;
    try { localStorage.setItem(LAYOUT_KEY, l); } catch { /* a private window: not remembered */ }
    setView(view);
  }
  const shown = $derived(layout === "tmt" ? panes : { stencils: true, threats: true, props: true, notes: panes.notes });
  let exportOpen = $state(false);
  let assistantOpen = $state(false);
  const REPO = "https://github.com/ElikplimSunu/threatsketch";

  onMount(() => {
    const off = engine.onState(async (s) => {
      engineState = s;
      if (s.status === "ready" && !palette) {
        palette = await engine.palette();
        editor?.setPalette(palette);
        categories = await engine.categories();
      }
    });
    const keys = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); if (model) save(e.shiftKey); }
      if (mod && e.key.toLowerCase() === "o") { e.preventDefault(); open(); }
      // the desktop app only: a browser keeps Ctrl+N for a new window and Ctrl+/- for page zoom
      if (files.isDesktop && mod && e.key.toLowerCase() === "n") { e.preventDefault(); newModel(); }
      if (files.isDesktop && mod && model && (e.key === "=" || e.key === "+")) { e.preventDefault(); editor?.zoom(0.1); }
      if (files.isDesktop && mod && model && e.key === "-") { e.preventDefault(); editor?.zoom(-0.1); }
    };
    const leave = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    if (files.isDesktop) selftest().then((testing) => { if (!testing) updates.checkDesktop().then((u) => (update = u)); });
    updates.watchWeb((u) => (update = u));
    files.onOpenedFiles(async (opened) => { if (await confirmDiscard()) await openBytes(opened[0]); });
    // installed web app: files opened with ThreatSketch from Finder or Explorer arrive here
    (window as any).launchQueue?.setConsumer(async (params: { files: FileSystemFileHandle[] }) => {
      const h = params.files[0];
      if (!h) return;
      const f = await h.getFile();
      await openBytes({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), handle: /\.json$/i.test(f.name) ? h : undefined });
    });
    window.addEventListener("keydown", keys);
    window.addEventListener("beforeunload", leave);
    return () => { off(); window.removeEventListener("keydown", keys); window.removeEventListener("beforeunload", leave); };
  });

  /** Desktop smoke test (see src-tauri/src/lib.rs): open the example, report, quit. */
  async function selftest() {
    const { invoke } = await import("@tauri-apps/api/core");
    const mode = await invoke<string>("selftest_mode");
    if (!mode) return false;
    if (mode === "update") {
      const u = await updates.checkDesktop();
      if (u) { await u.apply(); return true; } // restarts into the new version, which reports
    }
    const started = performance.now();
    const { getVersion } = await import("@tauri-apps/api/app");
    const report: Record<string, unknown> = { ua: navigator.userAgent, version: await getVersion() };
    try {
      await new Promise<void>((ok, fail) => engine.onState((s) => (s.status === "ready" ? ok() : s.status === "failed" ? fail(new Error(s.error)) : null)));
      report.engineMs = Math.round(performance.now() - started);
      report.phases = (engine.state as any).phases;
      const t = performance.now();
      const m = await fetch(`${import.meta.env.BASE_URL}examples/online-shop.json`).then((r) => r.json());
      const r = await engine.analyze(m);
      report.analyzeMs = Math.round(performance.now() - t);
      report.threats = r.threats.length;
      await load(m, "online-shop.json");
      await new Promise((r) => setTimeout(r, 500));
      report.cells = editor?.graph.getCellCount();
      report.drawn = document.querySelectorAll(".x6-node, .x6-edge").length;
    } catch (e: any) {
      report.error = String(e?.message ?? e);
    }
    await invoke("selftest_report", { report: JSON.stringify(report) });
    return true;
  }

  async function applyUpdate() {
    if (!update) return;
    if (dirty && editor) files.saveDraft({ model: editor.snapshot(), name: fileName }); // offered again after the restart
    dirty = false;
    try {
      await update.apply();
    } catch (e: any) {
      say(`The update could not be installed: ${e?.message ?? e}`, "error");
    }
  }

  function ensureEditor() {
    if (editor || !canvas) return editor;
    editor = new Editor(canvas, {
      analysed: (r) => {
        analysis = r;
        if (r.counts.added || r.counts.refreshed || r.counts.stale) dirty = true; // new threats to save
        model = editor!.model;
        version++;
        files.saveDraft({ model: editor!.model, name: fileName });
      },
      selected: (id) => {
        selectedCell = id;
        selectedThreat = null; // selectThreat sets it again after selecting the flow
      },
      changed: () => { dirty = true; version++; },
      failed: (m) => say(m, "error"),
      edit: () => focusName++,
    });
    if (palette) editor.setPalette(palette);
    (window as any).threatsketch = { editor, engine }; // for automated tests and the browser console
    return editor;
  }

  function say(text: string, tone: "info" | "error" = "info") {
    notice = { text, tone };
    setTimeout(() => { if (notice?.text === text) notice = null; }, tone === "error" ? 8000 : 4000);
  }

  // --- files -------------------------------------------------------------------------------

  async function load(next: Model, name: string, h?: files.Handle) {
    try {
      await show(next, name, h);
    } catch (e: any) {
      say(`Could not open ${name || "the model"}: ${e?.message ?? e}`, "error");
      throw e;
    }
  }

  async function show(next: Model, name: string, h?: files.Handle) {
    if (!next?.detail?.diagrams?.length) throw new Error("This file is not a threat model (no diagrams found).");
    model = next;
    fileName = name;
    handle = h;
    analysis = null;
    selectedCell = selectedThreat = null;
    diagram = 0;
    await Promise.resolve(); // let the canvas mount
    ensureEditor()!.open(next);
    dirty = false;
    version++;
  }

  async function openBytes(o: files.Opened) {
    try {
      if (/\.tm7$/i.test(o.name)) {
        const r = await engine.importTm7(o.bytes, files.baseName(o.name));
        await load(r.model, `${files.baseName(o.name)}.json`);
        dirty = true;
        say(`Imported ${o.name} from Microsoft TMT${r.warnings.length ? ` (${r.warnings.length} notes)` : ""}. Save to keep it as a .json model.`);
      } else {
        await load(JSON.parse(new TextDecoder().decode(o.bytes)), o.name, o.handle);
      }
    } catch (e: any) {
      if (!notice) say(`Could not open ${o.name}: ${e?.message ?? e}`, "error");
    }
  }

  async function confirmDiscard() {
    return !dirty || files.ask("You have unsaved changes. Discard them?");
  }

  async function open() {
    if (!(await confirmDiscard())) return;
    const o = await files.pickFile().catch((e) => { say(String(e?.message ?? e), "error"); return null; });
    if (o) await openBytes(o);
  }

  async function newModel() {
    if (!(await confirmDiscard())) return;
    const m = await engine.newModel("Untitled threat model");
    await load(m, "");
    focusTitle();
  }

  async function example() {
    if (!(await confirmDiscard())) return;
    const m = await fetch(`${import.meta.env.BASE_URL}examples/online-shop.json`).then((r) => r.json());
    await load(m, "online-shop.json");
  }

  async function restore() {
    if (!draft) return;
    await load(draft.model, draft.name);
    dirty = true;
  }

  async function closeModel() {
    if (!(await confirmDiscard())) return;
    editor?.close(); // no shortcut or engine result brings the closed model back
    model = analysis = null;
    fileName = "";
    handle = undefined;
    selectedCell = selectedThreat = null;
    dirty = false;
    files.clearDraft();
    draft = null;
  }

  /** File > Threat Model Information: the model's properties, in the properties pane. */
  function modelInfo() {
    editor?.graph.cleanSelection();
    selectedThreat = null;
    panes.props = true;
    focusTitle();
  }

  function focusTitle() {
    setTimeout(() => document.querySelector<HTMLInputElement>("[data-testid=model-title]")?.select(), 50);
  }

  const baseName = () => files.baseName(fileName) || (model?.summary.title || "threat-model").replace(/[^\w.-]+/g, "-");

  async function save(as = false) {
    if (!editor) return;
    const text = JSON.stringify(editor.snapshot(), null, 2);
    try {
      const used = await files.saveText(text, `${baseName()}.json`, "application/json", as ? undefined : handle);
      if (used) { handle = used; fileName = files.handleName(used); }
      else if (!files.canSaveInPlace) fileName ||= `${baseName()}.json`;
      else if (!handle) return; // cancelled
      dirty = false;
      files.clearDraft();
      say(files.canSaveInPlace ? `Saved ${fileName}` : `Downloaded ${baseName()}.json`);
    } catch (e: any) {
      say(`Could not save: ${e?.message ?? e}`, "error");
    }
  }

  async function exportAs(kind: "json" | "tm7" | "csv" | "html" | "pdf") {
    exportOpen = false;
    if (!editor) return;
    const m = editor.snapshot();
    try {
      if (kind === "json") await files.saveText(JSON.stringify(m, null, 2), `${baseName()}.json`, "application/json");
      if (kind === "tm7") {
        const r = await engine.exportTm7(m);
        await files.saveText(r.text, `${baseName()}.tm7`, "application/xml");
        if (r.warnings.length) say(`Exported for TMT with ${r.warnings.length} notes: ${r.warnings[0]}`);
      }
      if (kind === "csv") await files.saveText(await engine.reportCsv(m), `${baseName()}.csv`, "text/csv");
      if (kind === "html") await files.saveText(await engine.reportHtml(m), `${baseName()}.report.html`, "text/html");
      if (kind === "pdf") {
        // the browser's own PDF: the report opens with its print dialog, where Save as PDF is a choice
        const autoPrint = "<" + "script>addEventListener('load',()=>setTimeout(print,300))<" + "/script>";
        const html = (await engine.reportHtml(m)).replace("</" + "head>", autoPrint + "</" + "head>");
        await files.showHtml(html, `${baseName()}.report.html`);
      }
    } catch (e: any) {
      say(`Export failed: ${e?.message ?? e}`, "error");
    }
  }

  async function report() {
    if (!editor) return;
    try {
      await files.showHtml(await engine.reportHtml(editor.snapshot()), `${baseName()}.report.html`);
    } catch (e: any) {
      say(`Could not show the report: ${e?.message ?? e}`, "error");
    }
  }

  // --- editing -----------------------------------------------------------------------------

  function add(kind: Kind, stencil: string | null, at?: { x: number; y: number }) {
    if (!editor) return;
    editor.add(kind, stencil, at);
    focusName++;
  }

  function dropOnCanvas(e: DragEvent) {
    dropping = false;
    const payload = e.dataTransfer?.getData("application/x-threatsketch");
    if (payload && editor) {
      e.preventDefault();
      const { kind, stencil } = JSON.parse(payload);
      add(kind, stencil, editor.clientToLocal(e.clientX, e.clientY));
    }
  }

  async function dropFile(e: DragEvent) {
    const file = e.dataTransfer?.files?.[0];
    dropping = false;
    if (!file) return;
    e.preventDefault();
    if (await confirmDiscard()) await openBytes(await files.readFile(file));
  }

  function selectThreat(key: string) {
    if (layout === "tmt" && !panes.threats) setView("analysis");
    const t = analysis?.threats.find((x) => x.key === key);
    if (t && editor) {
      const d = editor.model.detail.diagrams.findIndex((dg) => dg.cells.some((c) => c.id === t.cell));
      if (d >= 0 && d !== diagram) switchDiagram(d);
      editor.select(t.cell); // fires "selected", which clears the threat; set it after
      selectedCell = t.cell;
    }
    selectedThreat = key;
  }

  function showCell(id: string) {
    selectedThreat = null;
    editor?.select(id);
  }

  function updateModel(field: string, value: string) {
    if (!editor) return;
    const m = editor.model;
    if (field === "title" || field === "owner" || field === "description") m.summary[field] = value;
    else if (field === "reviewer") m.detail.reviewer = value;
    else if (field === "Assumptions" || field === "ExternalDependencies") {
      // TMT-only fields; tm7 export and the report read them here (SPEC 11)
      const tdtm = ((m as any).tdtm ??= {});
      ((tdtm.tm7 ??= {}).meta ??= {})[field] = value;
    } else if (field === "contributors") m.detail.contributors = value.split(",").map((n) => n.trim()).filter(Boolean).map((name) => ({ name }));
    model = { ...m } as Model; // new reference for the header; the editor keeps the same object
    editor.model = m;
    editor.modelEdited();
    dirty = true;
    files.saveDraft({ model: m, name: fileName });
  }

  /** TMT's Notes, kept with the model (`tdtm.tm7.notes`, which .tm7 import and export carry). */
  function setNotes(next: Note[]) {
    if (!editor) return;
    const m = editor.model as any;
    ((m.tdtm ??= {}).tm7 ??= {}).notes = next;
    model = { ...m } as Model;
    editor.model = m;
    editor.modelEdited(); // an engine result in flight is stale now: it must not drop the note
    dirty = true;
    files.saveDraft({ model: m, name: fileName });
  }

  // --- diagrams ----------------------------------------------------------------------------

  function switchDiagram(i: number) {
    if (!editor) return;
    editor.loadDiagram(i);
    diagram = i;
    selectedCell = null;
    version++;
  }

  function addDiagram(title?: string, cells: Cell[] = []) {
    if (!editor) return;
    const m = editor.snapshot();
    const ids = m.detail.diagrams.map((d) => Number(d.id)).filter((n) => !Number.isNaN(n));
    const id = ids.length ? Math.max(...ids) + 1 : 0;
    m.detail.diagrams.push({
      id, title: title || `Diagram ${m.detail.diagrams.length + 1}`, diagramType: "STRIDE",
      placeholder: "New STRIDE diagram description", thumbnail: "./public/content/images/thumbnail.stride.jpg",
      version: m.version ?? "2.6.2", cells,
    });
    m.detail.diagramTop = (m.detail.diagramTop ?? 0) + 1;
    switchDiagram(m.detail.diagrams.length - 1);
    dirty = true;
  }

  // --- assistant ---------------------------------------------------------------------------

  /** The assistant's diagram: a new model if none is open, else a new diagram beside the others. */
  async function claudeSketch(s: claude.Sketch, improved: boolean) {
    const cells = claude.toCells(s);
    const title = improved ? `${diagrams[diagram] ?? s.title} (improved)` : s.title;
    if (!model) {
      const m = await engine.newModel(s.title);
      Object.assign(m.detail.diagrams[0], { title, cells });
      await load(m, "");
    } else {
      addDiagram(title, cells);
      editor?.analyse();
    }
    dirty = true;
    editor?.fit();
    if (s.assumptions.length) addNote(`Assumptions for "${title}":\n${s.assumptions.map((a) => `- ${a}`).join("\n")}`);
    say(`Drew ${s.elements.length} elements and ${s.flows.length} flows${s.assumptions.length ? "; its assumptions are in Notes" : ""}.`);
  }

  function addNote(message: string) {
    const notes: Note[] = (editor?.model as any)?.tdtm?.tm7?.notes ?? [];
    const id = String(Math.max(0, ...notes.map((n) => Number(n.Id) || 0)) + 1);
    setNotes([...notes, { Id: id, Message: message, Date: new Date().toISOString(), AddedBy: "Assistant" }]);
  }

  function renameDiagram(i: number, title: string) {
    renaming = null;
    if (!editor || !title.trim()) return;
    editor.model.detail.diagrams[i].title = title.trim();
    dirty = true;
    version++;
    editor.analyse();
  }

  async function deleteDiagram(i: number) {
    if (!editor || editor.model.detail.diagrams.length < 2) return;
    if (!(await files.ask(`Delete the diagram "${editor.model.detail.diagrams[i].title}" and its threats?`))) return;
    editor.snapshot();
    editor.model.detail.diagrams.splice(i, 1);
    switchDiagram(Math.max(0, i - 1));
    editor.analyse();
    dirty = true;
  }

  // --- derived -----------------------------------------------------------------------------

  const cell = $derived.by(() => {
    version;
    if (!selectedCell || !editor) return null;
    const data = editor.dataOf(selectedCell);
    const kind = editor.kindOf(selectedCell);
    return data && kind ? { id: selectedCell, kind, data, line: editor.lineStyleOf(selectedCell) } : null;
  });
  const threat = $derived(analysis?.threats.find((t) => t.key === selectedThreat) ?? null);
  const cellThreats = $derived(analysis?.threats.filter((t) => t.cell === selectedCell) ?? []);
  const names = $derived.by(() => {
    version;
    const out: Record<string, string> = {};
    for (const d of model?.detail.diagrams ?? []) for (const c of d.cells) out[c.id] = c.data?.name ?? "";
    return out;
  });
  const diagrams = $derived.by(() => { version; return model?.detail.diagrams.map((d) => d.title) ?? []; });
  const empty = $derived.by(() => { version; return !!model && !(model.detail.diagrams[diagram]?.cells.length); });
  const open_ = $derived(analysis?.threats.filter((t) => t.state === "Not Started" || t.state === "Needs Investigation").length ?? 0);
  const warnings = $derived(analysis?.warnings ?? []);

  // --- menus (TMT 7.3's, with ThreatSketch's exports where TMT has none) ---------------------

  const menus = $derived.by((): Menu[] => {
    version;
    const none = !model;
    const file: Menu = { label: "File", items: [
      { label: "New model", shortcut: `${MOD}N`, action: newModel },
      { label: "Open…", shortcut: `${MOD}O`, action: open },
      { label: "Save", shortcut: `${MOD}S`, action: () => save(), disabled: none },
      { label: "Save as…", shortcut: `${MOD}Shift+S`, action: () => save(true), disabled: none },
      "-",
      { label: "Export as TMT model (.tm7)…", action: () => exportAs("tm7"), disabled: none },
      { label: "Save a copy (.json)…", action: () => exportAs("json"), disabled: none },
      "-",
      { label: "Threat model information…", action: modelInfo, disabled: none },
      { label: "Close model", action: closeModel, disabled: none },
    ] };
    if (none) return [file, help()];
    const many = diagrams.length > 1;
    return [
      file,
      { label: "Edit", items: [
        { label: "Undo", shortcut: `${MOD}Z`, action: () => editor?.undo() },
        { label: "Redo", shortcut: MOD === "⌘" ? "⌘Shift+Z" : "Ctrl+Y", action: () => editor?.redo() },
        "-",
        { label: "Copy", shortcut: `${MOD}C`, action: () => editor?.copy() },
        { label: "Cut", shortcut: `${MOD}X`, action: () => editor?.cut() },
        { label: "Paste", shortcut: `${MOD}V`, action: () => editor?.paste() },
        { label: "Delete", shortcut: "Del", action: () => editor?.removeSelected() },
        "-",
        { label: "Select all", shortcut: `${MOD}A`, action: () => editor?.selectAll() },
      ] },
      { label: "View", items: [
        { label: "Design view", action: () => setView("design"), checked: view === "design", radio: true },
        { label: "Analysis view", action: () => setView("analysis"), checked: view === "analysis", radio: true },
        "-",
        { label: "Zoom in", shortcut: `${MOD}+`, action: () => editor?.zoom(0.1) },
        { label: "Zoom out", shortcut: `${MOD}-`, action: () => editor?.zoom(-0.1) },
        { label: "Fit to window", action: () => editor?.fit() },
        "-",
        { label: "Stencils", action: () => (panes.stencils = !panes.stencils), checked: panes.stencils },
        { label: "Threat list", action: () => (panes.threats = !panes.threats), checked: panes.threats },
        { label: "Properties", action: () => (panes.props = !panes.props), checked: panes.props },
        { label: "Notes", action: () => showNotes(), checked: panes.notes },
        { label: "Reset window layout", action: () => { setView(view); threatHeight = 280; } },
        "-",
        { label: "TMT layout (menus, toolbar, views)", action: () => setLayout("simple"), checked: true },
      ] },
      { label: "Diagram", items: [
        { label: "Add new diagram", action: () => addDiagram() },
        { label: "Delete diagram", action: () => deleteDiagram(diagram), disabled: !many },
        { label: "Rename diagram…", action: () => (renaming = diagram) },
        "-",
        ...diagrams.map((title, i) => ({ label: title, action: () => switchDiagram(i), checked: i === diagram, radio: true })),
      ] },
      { label: "Reports", items: [
        { label: "Create full report…", action: report },
        { label: "Save full report (.html)…", action: () => exportAs("html") },
        { label: "Save full report as PDF (print dialog)…", action: () => exportAs("pdf") },
        "-",
        { label: "Export threat list (.csv)…", action: () => exportAs("csv") },
      ] },
      help(),
    ];
  });

  function help(): Menu {
    return { label: "Help", items: [
      { label: "Coming from Microsoft TMT", action: () => files.openUrl(`${REPO}/blob/main/docs/coming-from-tmt.md`) },
      { label: "Microsoft Threat Modeling Tool", action: () => files.openUrl("https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool") },
      { label: "Microsoft Security Development Lifecycle (SDL)", action: () => files.openUrl("https://www.microsoft.com/en-us/securityengineering/sdl") },
      { label: "Report an issue…", action: () => files.openUrl(`${REPO}/issues`) },
      "-",
      { label: "About ThreatSketch", action: () => say(`ThreatSketch, engine ${engineState.status === "ready" ? engineState.version : "starting"}. Threats from Microsoft TMT's SDL TM Knowledge Base template. MIT licence.`) },
    ] };
  }

  // --- layout ------------------------------------------------------------------------------

  function resize(e: PointerEvent) {
    const start = e.clientY, h = threatHeight;
    const move = (m: PointerEvent) => (threatHeight = Math.min(window.innerHeight - 220, Math.max(120, h + start - m.clientY)));
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function readTheme() {
    try { return localStorage.getItem("threatsketch:theme") ?? "auto"; } catch { return "auto"; }
  }
  function toggleTheme() {
    const dark = theme === "dark" || (theme === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
    theme = dark ? "light" : "dark";
    try { localStorage.setItem("threatsketch:theme", theme); } catch { /* not kept */ }
  }
  $effect(() => {
    if (theme === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  });
</script>

<svelte:window
  ondragover={(e) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); dropping = true; } }}
  ondragleave={(e) => { if (!e.relatedTarget) dropping = false; }}
  ondrop={dropFile}
/>

<div class="app" class:has-model={!!model}
  style="--threats: {shown.threats || shown.notes ? threatHeight : 0}px; --pal: {shown.stencils ? 240 : 0}px; --props: {shown.props ? 320 : 0}px; --tool: {model && layout === "tmt" ? 36 : 0}px">
  <header class="top">
    <div class="brand">
      <img class="mark" src="{import.meta.env.BASE_URL}favicon.svg" alt="" width="22" height="22" />
      <span class="name">ThreatSketch</span>
    </div>
    {#if layout === "tmt"}<MenuBar {menus} />{/if}
    {#if model}
      <div class="doc">
        <button class="doctitle" onclick={modelInfo} title="Model properties">
          {model.summary.title || "Untitled threat model"}
        </button>
        <span class="file">{fileName || "not saved yet"}{#if dirty}<span class="dirty" title="Unsaved changes">•</span>{/if}</span>
      </div>
      {#if layout === "simple"}
        <div class="tools">
          <button class="btn icon" onclick={() => editor?.undo()} title={`Undo (${MOD}Z)`} aria-label="Undo"><Icon name="undo" /></button>
          <button class="btn icon" onclick={() => editor?.redo()} title={`Redo (${MOD}Shift+Z)`} aria-label="Redo"><Icon name="redo" /></button>
          <button class="btn icon" class:on={panes.notes} onclick={() => showNotes()} title="Notes" aria-label="Notes" aria-pressed={panes.notes}><Icon name="note" /></button>
        </div>
      {/if}
    {/if}
    <div class="actions">
      {#if claude.available}
        <button class="btn icon" class:on={assistantOpen} onclick={() => (assistantOpen = !assistantOpen)} title="Assistant: ask, draw, improve or analyse"
          aria-label="Assistant" aria-pressed={assistantOpen}><Icon name="spark" /></button>
      {/if}
      <button class="btn icon" onclick={toggleTheme} title="Light or dark" aria-label="Toggle theme"><Icon name={theme === "dark" ? "sun" : "moon"} /></button>
      <button class="btn icon" class:on={layout === "tmt"} onclick={() => setLayout(layout === "tmt" ? "simple" : "tmt")}
        title={layout === "tmt" ? "Back to the simple layout" : "TMT's layout: menu bar, toolbar, Design and Analysis views"}
        aria-label="TMT layout" aria-pressed={layout === "tmt"}><Icon name="panel" /></button>
      {#if model && layout === "simple"}
        <button class="btn" onclick={newModel}><Icon name="new" />New</button>
        <button class="btn" onclick={open}><Icon name="open" />Open</button>
        <div class="menu">
          <button class="btn" onclick={() => (exportOpen = !exportOpen)} aria-expanded={exportOpen} aria-haspopup="menu"><Icon name="export" />Export</button>
          {#if exportOpen}
            <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
            <div class="scrim" onclick={() => (exportOpen = false)}></div>
            <div class="dropdown" role="menu">
              <button role="menuitem" onclick={() => exportAs("tm7")}><b>Microsoft TMT model</b><span>.tm7, opens in TMT 7</span></button>
              <button role="menuitem" onclick={() => exportAs("pdf")}><b>Threat report (PDF)</b><span>opens the print dialog: choose Save as PDF</span></button>
              <button role="menuitem" onclick={() => exportAs("html")}><b>Threat report</b><span>.html, TMT's Full Report layout</span></button>
              <button role="menuitem" onclick={() => exportAs("csv")}><b>Threat list</b><span>.csv, TMT's export columns</span></button>
              <button role="menuitem" onclick={() => exportAs("json")}><b>Save a copy</b><span>.json, opens in Threat Dragon too</span></button>
            </div>
          {/if}
        </div>
        <button class="btn outline" onclick={report}><Icon name="report" />Report</button>
      {/if}
      {#if model}
        <button class="btn primary" onclick={() => save()} title={`Save (${MOD}S)`}><Icon name="save" />Save</button>
      {/if}
    </div>
  </header>

  {#if model && layout === "tmt"}
    <!-- TMT's toolbar, in its order -->
    <div class="toolbar" role="toolbar" aria-label="Tools">
      <button class="btn icon" onclick={open} title={`Open (${MOD}O)`} aria-label="Open"><Icon name="open" /></button>
      <span class="div"></span>
      <button class="btn icon" class:on={view === "design"} onclick={() => setView("design")} title="Design view" aria-label="Design view" aria-pressed={view === "design"}><Icon name="design" /></button>
      <button class="btn icon" class:on={view === "analysis"} onclick={() => setView("analysis")} title="Analysis view" aria-label="Analysis view" aria-pressed={view === "analysis"}><Icon name="analysis" /></button>
      <span class="div"></span>
      <button class="btn icon" onclick={() => addDiagram()} title="Add new diagram" aria-label="Add new diagram"><Icon name="diagramadd" /></button>
      <button class="btn icon" onclick={() => deleteDiagram(diagram)} disabled={diagrams.length < 2} title="Delete diagram" aria-label="Delete diagram"><Icon name="diagramdel" /></button>
      <span class="div"></span>
      <button class="btn icon" onclick={() => editor?.copy()} title={`Copy (${MOD}C)`} aria-label="Copy"><Icon name="copy" /></button>
      <button class="btn icon" onclick={() => editor?.cut()} title={`Cut (${MOD}X)`} aria-label="Cut"><Icon name="cut" /></button>
      <button class="btn icon" onclick={() => editor?.paste()} title={`Paste (${MOD}V)`} aria-label="Paste"><Icon name="paste" /></button>
      <span class="div"></span>
      <button class="btn icon" onclick={() => editor?.undo()} title={`Undo (${MOD}Z)`} aria-label="Undo"><Icon name="undo" /></button>
      <button class="btn icon" onclick={() => editor?.redo()} title={`Redo (${MOD}Shift+Z)`} aria-label="Redo"><Icon name="redo" /></button>
      <span class="div"></span>
      <button class="btn icon" onclick={() => editor?.zoom(0.1)} aria-label="Zoom in" title={`Zoom in (${MOD}+)`}><Icon name="zoomin" /></button>
      <button class="btn icon" onclick={() => editor?.zoom(-0.1)} aria-label="Zoom out" title={`Zoom out (${MOD}-)`}><Icon name="zoomout" /></button>
      <button class="btn icon" onclick={() => editor?.fit()} aria-label="Fit to screen" title="Fit to window"><Icon name="fit" /></button>
      <span class="div"></span>
      <button class="btn icon" class:on={panes.notes} onclick={() => showNotes()} title="Notes" aria-label="Notes" aria-pressed={panes.notes}><Icon name="note" /></button>
    </div>
  {/if}

  {#if model && shown.stencils}
    <Palette {palette} onadd={(k, s) => add(k, s)} />
  {/if}

  <main class="stage" class:hidden={!model}>
    <div class="tabs" role="tablist" aria-label="Diagrams">
      {#each diagrams as title, i}
        {#if renaming === i}
          <!-- svelte-ignore a11y_autofocus -->
          <input class="tabedit" value={title} autofocus
            onblur={(e) => renameDiagram(i, e.currentTarget.value)}
            onkeydown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") renaming = null; }} />
        {:else}
          <button role="tab" class="tab" class:on={i === diagram} aria-selected={i === diagram}
            onclick={() => switchDiagram(i)} ondblclick={() => (renaming = i)} title="Double-click to rename">
            {title}
            {#if diagrams.length > 1 && i === diagram}
              <span class="x" role="button" tabindex="-1" aria-label="Delete diagram"
                onclick={(e) => { e.stopPropagation(); deleteDiagram(i); }} onkeydown={() => {}}><Icon name="close" size={12} /></span>
            {/if}
          </button>
        {/if}
      {/each}
      <button class="tab add" onclick={() => addDiagram()} title="New diagram" aria-label="New diagram"><Icon name="plus" size={14} /></button>
    </div>
    <div class="canvaswrap" role="application" aria-label="Diagram canvas"
      ondragover={(e) => { if (e.dataTransfer?.types.includes("application/x-threatsketch")) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } }}
      ondrop={dropOnCanvas}>
      <div class="canvas" bind:this={canvas}></div>
      {#if empty}
        <div class="hint">
          <b>Empty diagram</b>
          <span>Click or drag a stencil from the left. Hover an element and drag its <i>+</i> to draw a data flow.</span>
        </div>
      {/if}
      {#if layout === "simple"}
        <div class="zoom">
          <button class="btn icon" onclick={() => editor?.zoom(-0.1)} aria-label="Zoom out" title={`Zoom out (${MOD}scroll)`}><Icon name="zoomout" /></button>
          <button class="btn icon" onclick={() => editor?.fit()} aria-label="Fit to screen" title="Fit to screen"><Icon name="fit" /></button>
          <button class="btn icon" onclick={() => editor?.zoom(0.1)} aria-label="Zoom in" title={`Zoom in (${MOD}scroll)`}><Icon name="zoomin" /></button>
        </div>
      {/if}
    </div>
  </main>

  {#if model && (shown.threats || shown.notes)}
    {@const notes = (model as any).tdtm?.tm7?.notes ?? []}
    {@const front = shown.threats && shown.notes ? bottom : shown.notes ? "notes" : "threats"}
    <section class="threatpane" class:tabbed={shown.threats && shown.notes}>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="resizer" onpointerdown={resize} title="Drag to resize"></div>
      {#if shown.threats && shown.notes}
        <div class="panetabs" role="tablist" aria-label="Bottom panes">
          <button role="tab" class:on={front === "threats"} aria-selected={front === "threats"} onclick={() => (bottom = "threats")}>Threat List</button>
          <button role="tab" class:on={front === "notes"} aria-selected={front === "notes"} onclick={() => (bottom = "notes")}>Notes - {notes.length ? `${notes.length} ${notes.length === 1 ? "entry" : "entries"}` : "no entries"}</button>
        </div>
      {/if}
      {#if front === "notes"}
        <Notes {notes} onchange={setNotes} />
      {:else}
      <ThreatList threats={analysis?.threats ?? []} selected={selectedThreat} onselect={selectThreat} onexport={() => exportAs("csv")} loading={engineState.status === "loading"} />
      {/if}
    </section>
  {/if}

  {#if model && shown.props}
    <Properties
      {model} {cell} {threat} {cellThreats} {palette} {names} {focusName} review={analysis?.review ?? []}
      info={selectedCell ? analysis?.elements[selectedCell] : undefined}
      onmodel={updateModel}
      onupdate={(id, change) => editor?.update(id, change)}
      online={(id, style) => { editor?.setLineStyle(id, style); version++; }}
      onstencil={(id, s, a) => editor?.setElement(id, s, a)}
      onthreat={(key, edit) => editor?.setThreat(key, edit)}
      {categories}
      onselectthreat={selectThreat}
      onshowcell={showCell}
      ondelete={() => editor?.removeSelected()}
    />
  {/if}

  <footer class="status">
    <span class="engine {engineState.status}" data-testid="engine-status">
      <span class="pulse"></span>
      {#if engineState.status === "loading"}Starting the threat engine…
      {:else if engineState.status === "ready"}SDL TM Knowledge Base · engine {engineState.version}
      {:else}Threat engine failed: {engineState.error}{/if}
    </span>
    {#if analysis}
      {#if layout === "tmt"}
        <button class="count" onclick={() => setView("analysis")} title="Analysis view" data-testid="threat-count">{analysis.threats.length} threats</button>
      {:else}
        <span data-testid="threat-count">{analysis.threats.length} threats</span>
      {/if}
      <span>{open_} open</span>
    {/if}
    {#if warnings.length}
      <span class="warn" title={warnings.join("\n")}><Icon name="warning" size={13} />{warnings.length} {warnings.length === 1 ? "note" : "notes"}</span>
    {/if}
    <span class="grow"></span>
    {#if model}<span class="muted">{dirty ? "Unsaved changes (a draft is kept in this browser)" : "All changes saved"}</span>{/if}
  </footer>

  {#if !model}
    <div class="welcome">
      <div class="start">
        <h1>ThreatSketch</h1>
        <p class="lede">Data-flow diagrams, threat-modelled with Microsoft TMT's SDL rules.</p>
        <h2>Start</h2>
        <button class="row" onclick={newModel}><Icon name="new" /><span>New threat model</span></button>
        <button class="row" onclick={open}><Icon name="open" /><span>Open a file…</span><span class="kbd">{MOD}O</span></button>
        <button class="row" onclick={example}><Icon name="report" /><span>Open the example</span><span class="hint2">online shop, 38 threats</span></button>
        {#if draft}
          <h2>Unsaved work</h2>
          <button class="row" onclick={restore}>
            <Icon name="undo" /><span>Restore unsaved work</span>
            <span class="hint2">{draft.model?.summary?.title || "Untitled"}, {new Date(draft.at).toLocaleString()}</span>
          </button>
        {/if}
        <p class="fine">Opens Threat Dragon <code>.json</code> and Microsoft TMT <code>.tm7</code> files; you can also drop one here. Models stay on this computer{claude.available ? ", unless you use the assistant" : ""}.</p>
      </div>
    </div>
  {/if}

  {#if dropping}
    <div class="dropzone"><div>Drop a <b>.json</b> or <b>.tm7</b> model to open it</div></div>
  {/if}
  {#if update}
    <div class="update" role="status">
      <span>{update.version ? `ThreatSketch ${update.version} is available.` : "A new version of ThreatSketch is ready."}</span>
      <button class="btn primary" onclick={applyUpdate}>{files.isDesktop ? "Install and restart" : "Reload"}</button>
      <button class="btn icon" onclick={() => (update = null)} aria-label="Later"><Icon name="close" size={14} /></button>
    </div>
  {/if}
  {#if claude.available}
    <!-- hidden, not removed, when closed: the conversation (and a request in flight) carries on -->
    <div hidden={!assistantOpen}>
    <Assistant {palette} hasModel={!!model} onclose={() => (assistantOpen = false)} onsketch={claudeSketch}
      onnote={(t) => { addNote(t); showNotes(true); say("Saved the analysis to Notes."); }}
      current={() => (editor && model ? claude.describe(editor.snapshot().detail.diagrams[diagram], analysis) : null)} />
    </div>
  {/if}
  {#if notice}
    <div class="toast {notice.tone}" role="status">{notice.text}<button class="btn icon" onclick={() => (notice = null)} aria-label="Dismiss"><Icon name="close" size={14} /></button></div>
  {/if}
</div>

<style>
  .app {
    height: 100%;
    display: grid;
    grid-template-columns: var(--pal) minmax(0, 1fr) var(--props);
    grid-template-rows: 44px var(--tool) minmax(0, 1fr) var(--threats) 28px;
    grid-template-areas: "top top top" "tool tool tool" "pal stage props" "threats threats props" "status status status";
  }
  .app:not(.has-model) { grid-template-rows: 44px 0 minmax(0, 1fr) 0 28px; grid-template-areas: "top top top" "tool tool tool" "stage stage stage" "threats threats threats" "status status status"; }
  .toolbar { grid-area: tool; display: flex; align-items: center; gap: 2px; padding: 0 var(--s-2); background: var(--panel); border-bottom: 1px solid var(--border); }
  .toolbar .div { width: 1px; height: 18px; margin: 0 var(--s-1); background: var(--border); }
  .on { background: var(--hover); color: var(--text); }
  .count { border: 0; background: none; padding: 0; color: inherit; font: inherit; }
  .count:hover { color: var(--text); text-decoration: underline; }
  .app > :global(.palette) { grid-area: pal; }
  .app > :global(.props) { grid-area: props; }

  .top { grid-area: top; display: flex; align-items: center; gap: var(--s-3); padding: 0 var(--s-3); background: var(--panel); border-bottom: 1px solid var(--border); }
  .brand { display: flex; align-items: center; gap: var(--s-2); font-weight: 600; padding-right: var(--s-3); height: 24px; }
  .has-model .brand { border-right: 1px solid var(--border); }
  .mark { display: block; width: 22px; height: 22px; }
  .doc { display: flex; flex-direction: column; min-width: 0; line-height: 1.3; }
  .doctitle { border: 0; background: none; padding: 0; font-weight: 500; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 360px; }
  .doctitle:hover { color: var(--accent-text); }
  .file { font-size: var(--fs-caption); color: var(--muted); }
  .dirty { color: var(--accent); margin-left: var(--s-1); }
  .actions { margin-left: auto; display: flex; align-items: center; gap: var(--s-1); }
  .tools { display: flex; gap: 2px; margin-left: var(--s-2); }
  .menu { position: relative; }
  .scrim { position: fixed; inset: 0; z-index: 20; }
  .dropdown { position: absolute; right: 0; top: 32px; z-index: 21; width: 264px; padding: var(--s-1); background: var(--panel); border: 1px solid var(--border-strong); border-radius: var(--r-2); box-shadow: var(--shadow-pop); }
  .dropdown button { display: grid; width: 100%; padding: 6px var(--s-2); border: 0; border-radius: var(--r-1); background: none; text-align: left; }
  .dropdown button:hover { background: var(--hover); }
  .dropdown b { font-weight: 500; }
  .dropdown span { font-size: var(--fs-small); color: var(--muted); }

  .stage { grid-area: stage; display: grid; grid-template-rows: 32px minmax(0, 1fr); min-height: 0; min-width: 0; }
  .stage.hidden { visibility: hidden; }
  .tabs { display: flex; align-items: flex-end; gap: 2px; padding: 0 var(--s-2); background: var(--panel-2); border-bottom: 1px solid var(--border); overflow-x: auto; }
  .tab { display: inline-flex; align-items: center; gap: var(--s-1); height: 28px; padding: 0 var(--s-3); border: 1px solid transparent; border-bottom: 0; border-radius: var(--r-1) var(--r-1) 0 0; background: none; color: var(--muted); white-space: nowrap; }
  .tab:hover { color: var(--text); }
  .tab.on { background: var(--canvas); border-color: var(--border); color: var(--text); font-weight: 500; margin-bottom: -1px; height: 29px; }
  .tab.add { padding: 0 var(--s-2); }
  .x { display: inline-grid; place-items: center; width: 16px; height: 16px; border-radius: var(--r-1); color: var(--muted); }
  .x:hover { background: var(--hover); color: var(--text); }
  .tabedit { height: 24px; margin-bottom: 2px; padding: 0 var(--s-2); border: 1px solid var(--accent); border-radius: var(--r-1); background: var(--panel); outline: none; box-shadow: var(--focus); }
  .canvaswrap { position: relative; min-height: 0; }
  .canvas { position: absolute; inset: 0; }
  .hint { position: absolute; left: var(--s-6); top: var(--s-5); display: grid; gap: var(--s-1); max-width: 340px; color: var(--muted); pointer-events: none; }
  .hint b { color: var(--text); font-weight: 600; font-size: var(--fs-h3); }
  .hint i { font-style: normal; font-weight: 600; color: var(--accent-text); }
  .zoom { position: absolute; right: var(--s-3); bottom: var(--s-3); display: flex; gap: 2px; padding: 2px; background: var(--panel); border: 1px solid var(--border-strong); border-radius: var(--r-2); }

  .threatpane { grid-area: threats; position: relative; min-height: 0; border-top: 1px solid var(--border-strong); }
  .threatpane.tabbed { display: grid; grid-template-rows: 30px minmax(0, 1fr); }
  .panetabs { display: flex; gap: 2px; padding: 0 var(--s-2); align-items: flex-end; background: var(--panel-2); border-bottom: 1px solid var(--border); }
  .panetabs button { height: 26px; padding: 0 var(--s-3); border: 1px solid transparent; border-bottom: 0; border-radius: var(--r-1) var(--r-1) 0 0; background: none; color: var(--muted); font-size: var(--fs-small); }
  .panetabs button.on { background: var(--panel); border-color: var(--border); color: var(--text); margin-bottom: -1px; height: 27px; }
  .resizer { position: absolute; left: 0; right: 0; top: -4px; height: 8px; z-index: 5; cursor: row-resize; }
  .resizer:hover { background: linear-gradient(transparent 3px, var(--accent) 3px, var(--accent) 5px, transparent 5px); }

  .status { grid-area: status; display: flex; align-items: center; gap: var(--s-4); padding: 0 var(--s-3); font-size: var(--fs-small); color: var(--muted); background: var(--panel); border-top: 1px solid var(--border); }
  .engine { display: inline-flex; align-items: center; gap: var(--s-2); }
  .pulse { width: 6px; height: 6px; border-radius: 50%; background: var(--faint); }
  .engine.ready .pulse { background: var(--st-ok); }
  .engine.failed { color: var(--danger); }
  .engine.failed .pulse { background: var(--danger); }
  .warn { display: inline-flex; align-items: center; gap: var(--s-1); color: var(--st-inv); cursor: help; }
  .grow { flex: 1; }

  .welcome { position: fixed; inset: 44px 0 28px; overflow: auto; background: var(--bg); }
  .start { max-width: 520px; margin: 12vh 0 var(--s-8) 14vw; }
  h1 { margin: 0; font-size: var(--fs-h1); font-weight: 600; }
  .lede { margin: var(--s-1) 0 var(--s-8); color: var(--muted); }
  h2 { margin: var(--s-6) 0 var(--s-2); font-size: var(--fs-small); font-weight: 600; color: var(--muted); }
  .row { display: flex; align-items: center; gap: var(--s-3); width: 100%; height: 36px; padding: 0 var(--s-2); margin-left: calc(-1 * var(--s-2)); border: 0; border-radius: var(--r-1); background: none; text-align: left; color: var(--accent-text); }
  .row:hover { background: var(--hover); }
  .row :global(.icon) { color: var(--muted); }
  .row .kbd, .row .hint2 { margin-left: auto; font-size: var(--fs-small); color: var(--muted); }
  .kbd { font-family: var(--mono); }
  .fine { margin: var(--s-8) 0 0; font-size: var(--fs-small); color: var(--muted); max-width: 420px; }
  .fine code { font: var(--fs-caption) var(--mono); }

  .dropzone { position: fixed; inset: 0; z-index: 40; display: grid; place-items: center; background: rgb(47 93 135 / 0.08); border: 2px dashed var(--accent); pointer-events: none; }
  .dropzone div { padding: var(--s-3) var(--s-5); background: var(--panel); border: 1px solid var(--border-strong); border-radius: var(--r-2); box-shadow: var(--shadow-pop); }
  .update { position: fixed; right: var(--s-4); bottom: 40px; z-index: 45; display: flex; align-items: center; gap: var(--s-2); padding: var(--s-1) var(--s-1) var(--s-1) var(--s-3); background: var(--panel); border: 1px solid var(--border-strong); border-radius: var(--r-2); box-shadow: var(--shadow-pop); }
  .toast { position: fixed; left: 50%; bottom: 40px; transform: translateX(-50%); z-index: 50; display: flex; align-items: center; gap: var(--s-2); max-width: min(640px, 90vw); padding: var(--s-1) var(--s-1) var(--s-1) var(--s-3); background: var(--neutral-900); color: var(--neutral-0); border-radius: var(--r-2); box-shadow: var(--shadow-pop); }
  .toast.error { background: var(--danger-600); }
  .toast .btn { color: inherit; }
  .toast .btn:hover { background: rgb(255 255 255 / 0.12); }
</style>
