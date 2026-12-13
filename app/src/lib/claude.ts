// The Claude assistant: draws diagrams from text or pictures, reworks the open diagram, and analyses
// a scenario. The desktop app runs it through the person's own Claude Code sign-in (`claude -p`,
// src-tauri/src/lib.rs); the browser version has no assistant. Claude answers in JSON shaped by the
// schemas below; turning that into Threat Dragon cells happens here, with the stencils named in
// `@tmt:` tags so the engine resolves them as it does hand-written ones.
import { newCell, type Kind } from "./shapes";
import type { AnalyzeResult, Cell, Diagram, Model, Palette } from "./types";

export const available = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window; // the desktop app

export type Attachment = { name: string; bytes: Uint8Array };
/** One turn of the conversation, as text: each request carries the ones before it. */
export type Turn = { role: "user" | "assistant"; text: string };

// ponytail: the whole conversation is resent each turn (stateless); trim old turns if chats get long
async function ask<T>(prompt: string, system: string, schema: object, attachments: Attachment[], history: Turn[]): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  const before = history.map((t) => `[${t.role === "user" ? "User" : "You"}]\n${t.text}`).join("\n\n");
  if (before) prompt = `The conversation so far:\n\n${before}\n\n[User, now]\n${prompt}`;
  return invoke<T>("ask_claude", {
    prompt, system, schema: JSON.stringify(schema),
    attachments: attachments.map((a) => ({ name: a.name, bytes: Array.from(a.bytes) })),
  });
}

// --- diagrams --------------------------------------------------------------------------------

type NodeKind = "actor" | "process" | "store";
export type Sketch = {
  title: string;
  elements: { id: string; name: string; kind: NodeKind; stencil: string; notes: string }[];
  flows: { from: string; to: string; name: string; stencil: string; notes: string }[];
  boundaries: { name: string; members: string[] }[];
  assumptions: string[];
};

const str = { type: "string" };
const SKETCH_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["title", "elements", "flows", "boundaries", "assumptions"],
  properties: {
    title: str,
    elements: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["id", "name", "kind", "stencil", "notes"],
      properties: { id: str, name: str, kind: { enum: ["actor", "process", "store"] }, stencil: str, notes: str } } },
    flows: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["from", "to", "name", "stencil", "notes"],
      properties: { from: str, to: str, name: str, stencil: str, notes: str } } },
    boundaries: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["name", "members"], properties: { name: str, members: { type: "array", items: str } } } },
    assumptions: { type: "array", items: str },
  },
};

function sketchSystem(palette: Palette) {
  const names = (k: keyof Palette) => palette[k].filter((s) => !s.generic).map((s) => s.name).join("; ");
  return `You are a threat-modelling assistant inside ThreatSketch, a tool in the style of Microsoft's Threat Modeling Tool (SDL TM Knowledge Base template). You produce STRIDE data-flow diagrams.

Model the system as external interactors (kind "actor": people and systems outside your control), processes (kind "process": running code) and data stores (kind "store"), connected by data flows. Every flow goes from one element id to another; a request and its response are two flows. Put elements in trust boundaries where the privilege or ownership changes (internet vs. DMZ vs. internal network, user device vs. server, your cloud vs. a third party). An element belongs to at most one boundary; leave untrusted outsiders outside all boundaries.

For each element and flow, pick the closest stencil from the template, by exact name, or "" for the generic one:
- actor stencils: ${names("actor")}
- process stencils: ${names("process")}
- store stencils: ${names("store")}
- flow stencils: ${names("flow")}

Use short, specific names (e.g. "Orders DB", "Submit order"), never "Process" or "Data flow". Put anything the diagram cannot show (protocols, auth, data classification) in notes, one short sentence. List the assumptions you had to make. Ids are short slugs, unique in the diagram.`;
}

/** Draw a diagram from a description and/or attached pictures and documents. */
export function sketch(request: string, attachments: Attachment[], palette: Palette, history: Turn[] = []) {
  const prompt = `Draw the data-flow diagram for this system. If a picture of an existing diagram is attached, redraw it faithfully, then fix what a threat modeller would (missing flows, boundaries, stores).\n\n${request || "(see the attachments)"}`;
  return ask<Sketch>(prompt, sketchSystem(palette), SKETCH_SCHEMA, attachments, history);
}

/** Rework the open diagram as asked; the answer becomes a new diagram next to it. */
export function improve(request: string, attachments: Attachment[], palette: Palette, current: string, history: Turn[] = []) {
  const prompt = `This is the current diagram (JSON):\n${current}\n\nReturn the complete improved diagram. Keep what is right, with the same names. ${request ? `What to change:\n${request}` : "Fix what a threat modeller would: missing flows, boundaries, stores, vague names, wrong stencils."}`;
  return ask<Sketch>(prompt, sketchSystem(palette), SKETCH_SCHEMA, attachments, history);
}

/** A drawn diagram as a turn of the conversation. */
export function sketchText(s: Sketch): string {
  const name = new Map(s.elements.map((e) => [e.id, e.name]));
  return [
    `Drew "${s.title}".`,
    `Elements: ${s.elements.map((e) => `${e.name} (${e.kind}${e.stencil ? `, ${e.stencil}` : ""})`).join("; ")}`,
    `Flows: ${s.flows.map((f) => `${name.get(f.from)} -> ${name.get(f.to)}: ${f.name}`).join("; ")}`,
    s.boundaries.length && `Boundaries: ${s.boundaries.map((b) => `${b.name} [${b.members.map((m) => name.get(m)).join(", ")}]`).join("; ")}`,
    s.assumptions.length && `Assumptions: ${s.assumptions.join("; ")}`,
  ].filter(Boolean).join("\n");
}

/** The open diagram as Claude reads it: elements with stencils, flows by element id, boundaries. */
export function describe(diagram: Diagram, analysis: AnalyzeResult | null): string {
  const info = analysis?.elements ?? {};
  const nodes = diagram.cells.filter((c) => ["tm.Actor", "tm.Process", "tm.Store"].includes(c.data?.type));
  const kind = (c: Cell) => ({ "tm.Actor": "actor", "tm.Process": "process", "tm.Store": "store" })[c.data.type as string];
  const visible = (c: Cell) => String(c.data?.description ?? "").replace(TAG_LINES, "").trim();
  return JSON.stringify({
    title: diagram.title,
    elements: nodes.map((c) => ({ id: c.id, name: c.data.name, kind: kind(c), stencil: info[c.id]?.stencilName ?? "", notes: visible(c) })),
    flows: diagram.cells.filter((c) => c.data?.type === "tm.Flow").map((c) => ({
      from: c.source?.cell, to: c.target?.cell, name: c.data.name, stencil: info[c.id]?.stencilName ?? "", notes: visible(c),
    })),
    boundaries: diagram.cells.filter((c) => c.data?.type === "tm.BoundaryBox").map((b) => ({
      name: b.data.name, members: nodes.filter((c) => info[c.id]?.zone === b.id).map((c) => c.id),
    })),
  });
}

const TAG_LINES = /^\s*@tmt:.*$/gim;
const RANK: Record<NodeKind, number> = { actor: 0, process: 1, store: 2 };
const CELL_W = 220, CELL_H = 170, PAD = 40, GAP = 100;

/** Notes, then the stencil as a tag. Only the stencil: an `@tmt:` line can also set properties that
 * switch threats off, and an attached document could talk Claude into writing one. */
function description(notes: string, stencil: string) {
  const name = stencil.split(/[;\r\n]/)[0].trim();
  return [notes.replace(TAG_LINES, "").trim(), name && !name.includes("=") && `@tmt: ${name}`].filter(Boolean).join("\n");
}

/**
 * Claude's sketch as Threat Dragon cells. Each boundary is a column block of its members, with
 * outside actors to the left and other outside elements to the right, so boxes never overlap and
 * hold exactly their members.
 */
// ponytail: grid layout, no crossing minimisation; a layered layout (dagre/elk) if big diagrams tangle
export function toCells(s: Sketch): Cell[] {
  const ids = new Map(s.elements.map((e) => [e.id, crypto.randomUUID()]));
  const placed = new Set<string>();
  const blocks: { boundary?: string; members: Sketch["elements"] }[] = [];
  const take = (pred: (e: Sketch["elements"][number]) => boolean) => {
    const out = s.elements.filter((e) => !placed.has(e.id) && pred(e));
    out.forEach((e) => placed.add(e.id));
    return out.sort((a, b) => RANK[a.kind] - RANK[b.kind]);
  };
  const inside = new Set(s.boundaries.flatMap((b) => b.members));
  blocks.push({ members: take((e) => e.kind === "actor" && !inside.has(e.id)) });
  for (const b of s.boundaries) blocks.push({ boundary: b.name, members: take((e) => b.members.includes(e.id)) });
  blocks.push({ members: take(() => true) });

  const cells: Cell[] = [];
  let x = 40;
  for (const b of blocks.filter((b) => b.members.length)) {
    const cols = Math.ceil(b.members.length / 4);
    const rows = Math.ceil(b.members.length / cols);
    const top = 60, left = x + (b.boundary ? PAD : 0);
    b.members.forEach((e, i) => {
      const c = newCell(e.kind as Kind, e.name, 0, 0) as Cell;
      c.id = ids.get(e.id)!;
      c.position = {
        x: left + Math.floor(i / rows) * CELL_W + (CELL_W - 40 - c.size.width) / 2,
        y: top + PAD + (i % rows) * CELL_H + (CELL_H - 50 - c.size.height) / 2,
      };
      c.data.description = description(e.notes, e.stencil);
      cells.push(c);
    });
    const width = cols * CELL_W - 40 + (b.boundary ? 2 * PAD : 0);
    if (b.boundary) {
      const box = newCell("boundary_box", b.boundary, x, top) as Cell;
      box.id = crypto.randomUUID();
      box.size = { width, height: rows * CELL_H + PAD };
      cells.unshift(box); // drawn first, under its members
    }
    x += width + GAP;
  }
  for (const f of s.flows) {
    const from = ids.get(f.from), to = ids.get(f.to);
    if (!from || !to || from === to) continue; // Claude named an element it did not draw
    const c = newCell("flow", f.name, 0, 0) as Cell;
    c.id = crypto.randomUUID();
    c.source = { cell: from };
    c.target = { cell: to };
    c.data.description = description(f.notes, f.stencil);
    cells.push(c);
  }
  return cells;
}

// --- analysis --------------------------------------------------------------------------------

export type Finding = {
  title: string; stride: string[]; severity: string; affected: string; evidence: string;
  recommendation: string; nist: string[]; iso: string[];
};
export type Analysis = {
  summary: string;
  clues: { clue: string; why: string }[];
  findings: Finding[];
  questions: string[];
};

const STRIDE = ["Spoofing", "Tampering", "Repudiation", "Information Disclosure", "Denial of Service", "Elevation of Privilege"];
const ANALYSIS_SCHEMA = {
  type: "object", additionalProperties: false, required: ["summary", "clues", "findings", "questions"],
  properties: {
    summary: str,
    clues: { type: "array", items: { type: "object", additionalProperties: false, required: ["clue", "why"], properties: { clue: str, why: str } } },
    findings: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["title", "stride", "severity", "affected", "evidence", "recommendation", "nist", "iso"],
      properties: {
        title: str, stride: { type: "array", items: { enum: STRIDE } },
        severity: { enum: ["Critical", "High", "Medium", "Low"] },
        affected: str, evidence: str, recommendation: str,
        nist: { type: "array", items: str }, iso: { type: "array", items: str },
      } } },
    questions: { type: "array", items: str },
  },
};

const ANALYSIS_SYSTEM = `You are a senior security architect doing a threat-modelling review inside ThreatSketch.

Read the scenario (problem statement, case study, exam question, architecture description, pictures, or the open diagram) closely, as an investigator would:
- clues: quote or paraphrase each detail that has security weight (a technology, a data type, a user group, an incident, a constraint, something conspicuously missing) and say why it matters.
- findings: the issues those clues point to. For each: a short title; its STRIDE categories; severity; the element, flow or process affected; the evidence from the scenario; a concrete recommendation; the NIST controls that address it (SP 800-53 Rev. 5 control ids with their names, e.g. "AC-2 Account Management"; CSF 2.0 subcategories such as "PR.AA-01" where useful); and the ISO/IEC 27001:2022 Annex A controls (e.g. "A.8.5 Secure authentication"). Cite only controls that exist; never invent ids.
- questions: what you would ask the owner because the scenario does not say.
- summary: two or three sentences on the overall risk.

Be specific to this scenario, not generic. Order findings by severity.`;

/** Analyse a scenario (text, attachments and/or the open diagram) for clues, issues and controls. */
export function analyse(statement: string, attachments: Attachment[], current: string | null, history: Turn[] = []) {
  const prompt = [
    statement && (history.length ? statement : `Scenario:\n${statement}`),
    current && `The current data-flow diagram (JSON):\n${current}`,
    history.length && "If the conversation already has an analysis, return the complete analysis again with this request applied (added findings, more detail, corrections), keeping what still holds.",
  ].filter(Boolean).join("\n\n") || "Analyse the attached scenario.";
  return ask<Analysis>(prompt, ANALYSIS_SYSTEM, ANALYSIS_SCHEMA, attachments, history);
}

// --- conversation ----------------------------------------------------------------------------

const CHAT_SCHEMA = { type: "object", additionalProperties: false, required: ["answer"], properties: { answer: str } };
const CHAT_SYSTEM = `You are a senior security architect and threat-modelling assistant inside ThreatSketch, a tool in the style of Microsoft's Threat Modeling Tool. Answer the user's question or request, building on the conversation so far, the open diagram if given, and any attachments. Explain threats with STRIDE, and cite real NIST (SP 800-53 Rev. 5, CSF 2.0, SP 800-63 and others) and ISO/IEC 27001:2022 / 27002 controls where they help; never invent control ids. Be specific and concise. Write plain text: short paragraphs and "-" lists, no markdown headings, bold or tables.`;

/** A free-form question or follow-up. */
export async function chat(message: string, attachments: Attachment[], current: string | null, history: Turn[]) {
  const prompt = [message, current && `The current data-flow diagram (JSON):\n${current}`].filter(Boolean).join("\n\n");
  return (await ask<{ answer: string }>(prompt, CHAT_SYSTEM, CHAT_SCHEMA, attachments, history)).answer;
}

/** The analysis as plain text, for a TMT note. */
export function asText(a: Analysis): string {
  const list = (xs: string[]) => (xs.length ? xs.join(", ") : "none given");
  return [
    `Analysis\n\n${a.summary}`,
    a.clues.length && `Clues\n${a.clues.map((c) => `- ${c.clue}: ${c.why}`).join("\n")}`,
    ...a.findings.map((f, i) =>
      `${i + 1}. ${f.title} [${f.severity}; ${f.stride.join(", ")}]\nAffects: ${f.affected}\nEvidence: ${f.evidence}\nRecommendation: ${f.recommendation}\nNIST: ${list(f.nist)}\nISO 27001: ${list(f.iso)}`),
    a.questions.length && `Open questions\n${a.questions.map((q) => `- ${q}`).join("\n")}`,
  ].filter(Boolean).join("\n\n");
}
