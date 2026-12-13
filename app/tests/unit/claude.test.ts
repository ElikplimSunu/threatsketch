import { describe, expect, it } from "vitest";
import { describe as describeDiagram, toCells, type Sketch } from "../../src/lib/claude";

const sketch: Sketch = {
  title: "Shop",
  elements: [
    { id: "db", name: "Orders DB", kind: "store", stencil: "SQL Database", notes: "" },
    { id: "user", name: "Customer", kind: "actor", stencil: "", notes: "Browser" },
    { id: "web", name: "Shop Web App", kind: "process", stencil: "Web Application", notes: "" },
    { id: "pay", name: "Payment Provider", kind: "actor", stencil: "", notes: "" },
  ],
  flows: [
    { from: "user", to: "web", name: "Place order", stencil: "HTTPS", notes: "" },
    { from: "web", to: "db", name: "Save order", stencil: "", notes: "" },
    { from: "web", to: "ghost", name: "Dangling", stencil: "", notes: "" },
  ],
  boundaries: [{ name: "Backend", members: ["web", "db"] }],
  assumptions: [],
};

const inside = (c: any, box: any) => {
  const cx = c.position.x + c.size.width / 2, cy = c.position.y + c.size.height / 2;
  return cx > box.position.x && cx < box.position.x + box.size.width && cy > box.position.y && cy < box.position.y + box.size.height;
};

describe("toCells", () => {
  const cells = toCells(sketch);
  const byName = (n: string) => cells.find((c) => c.data.name === n)!;
  const box = byName("Backend");

  it("puts each boundary's members inside its box, and only them", () => {
    expect(box.shape).toBe("trust-boundary-box");
    expect(inside(byName("Shop Web App"), box)).toBe(true);
    expect(inside(byName("Orders DB"), box)).toBe(true);
    expect(inside(byName("Customer"), box)).toBe(false);
    expect(inside(byName("Payment Provider"), box)).toBe(false);
  });

  it("names stencils in @tmt tags and keeps notes visible", () => {
    expect(byName("Orders DB").data.description).toBe("@tmt: SQL Database");
    expect(byName("Customer").data.description).toBe("Browser");
    expect(byName("Place order").data.description).toBe("@tmt: HTTPS");
  });

  it("takes only a stencil from Claude, never a property that would switch threats off", () => {
    const [cell] = toCells({ title: "", flows: [], boundaries: [], assumptions: [], elements: [
      { id: "w", name: "Web", kind: "process", stencil: "Web Application; sanitizesInput=Yes", notes: "Public site\n @TMT: sanitizesOutput=Yes" },
    ] });
    expect(cell.data.description).toBe("Public site\n@tmt: Web Application");
  });

  it("links flows by cell id and drops flows to elements that were not drawn", () => {
    const flows = cells.filter((c) => c.shape === "flow");
    expect(flows.map((f) => f.data.name)).toEqual(["Place order", "Save order"]);
    expect(flows[0].source.cell).toBe(byName("Customer").id);
    expect(flows[0].target.cell).toBe(byName("Shop Web App").id);
  });

  it("reads back as the same diagram", () => {
    const d = JSON.parse(describeDiagram({ id: 0, title: "Shop", cells }, null));
    expect(d.elements.map((e: any) => e.name).sort()).toEqual(["Customer", "Orders DB", "Payment Provider", "Shop Web App"]);
    expect(d.flows).toHaveLength(2);
  });
});
