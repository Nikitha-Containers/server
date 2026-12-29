// The parts Designing can choose, and the single parts each one covers.
export const parts = {
  Lid: ["Lid"],
  "Lid Inner": ["Lid Inner"],
  Body: ["Body"],
  Bottom: ["Bottom"],
  "Lid & Body": ["Lid", "Body"],
  "Lid & Bottom": ["Lid", "Bottom"],
  "Body & Bottom": ["Body", "Bottom"],
  "Lid & Body & Bottom": ["Lid", "Body", "Bottom"],
};
// Lid Inner is the other side of the sheet the lid is on. Its size, ups and
// sheets are those of the lid. Only its source file and colours are its own.
const shared = ["length", "breadth", "thickness", "ups", "sheets"];
export const sheetHost = (name, components) =>
  name === "Lid Inner" && components[name]
    ? Object.keys(parts).find(
        (n) => components[n] && parts[n].includes("Lid"),
      ) || null
    : null;
export function sameSheet(components) {
  const host = sheetHost("Lid Inner", components);
  if (!host) return components;
  return {
    ...components,
    "Lid Inner": {
      ...components["Lid Inner"],
      ...Object.fromEntries(shared.map((f) => [f, components[host][f]])),
    },
  };
}
const measures = [
  ["length", "length"],
  ["breadth", "breadth"],
  ["thickness", "thickness"],
];
const counts = [
  ["ups", "ups"],
  ["sheets", "sheets"],
];
const positive = (v) => /^\d*\.?\d+$/.test(v) && Number(v) > 0;
const whole = (v) => /^\d+$/.test(v) && Number(v) > 0 && Number(v) < 1e9;

// Check the design form. A pending order may be incomplete, but every value
// that is filled in must be usable. Fewer sheets than needed is allowed: the
// person confirms that on the page.
export function designError(patch) {
  const components = patch.components || {};
  const chosen = Object.entries(components);
  const final = Number(patch.design_status) === 2;
  if (final && !chosen.length) return "Select at least one component.";
  const covered = new Map();
  for (const [name, c] of chosen) {
    if (!Object.hasOwn(parts, name)) return "Unknown component: " + name + ".";
    if (!c || typeof c !== "object") return "Check the details of " + name + ".";
    for (const part of parts[name]) {
      if (covered.has(part))
        return `${part} is in both ${covered.get(part)} and ${name}. Keep one.`;
      covered.set(part, name);
    }
    for (const [list, valid, hint] of [
      [measures, positive, "a number above 0"],
      [counts, whole, "a whole number above 0"],
    ])
      for (const [field, label] of list) {
        const value = String(c[field] ?? "").trim();
        if (value ? !valid(value) : final)
          return `${name}: enter ${hint} for ${label}.`;
      }
    if (final && !c.file) return `${name}: upload the source file.`;
  }
  return null;
}
