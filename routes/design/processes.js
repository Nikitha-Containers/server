// Coating, Printing and Varnish work chosen by the Printing Manager.
const read = {
  coating: (c) => [c?.coating?.insideColor, c?.coating?.outsideColor],
  printingteam: (c) => [
    c?.printingColor?.normalColor,
    c?.printingColor?.splColor,
  ],
  varnish: (c) => [c?.varnish?.varnish],
};
const plans = {
  coating: "coating_machine_plan",
  printingteam: "printing_machine_plan",
  varnish: "varnish_machine_plan",
};
const order = ["planning", ...Object.keys(read)];
export const hasWork = (component, stage) =>
  read[stage](component).some((group) =>
    Object.values(group || {}).some((v) =>
      v && typeof v === "object" ? Boolean(v.name) : Number(v) >= 1,
    ),
  );

// The departments right after this one that have nothing to do on this order.
// Work that Planning booked on a machine is never skipped.
export function skippedAfter(key, design) {
  const at = order.indexOf(key);
  const components = Object.values(design.components || {}).filter(
    (c) => c && c.selected !== false,
  );
  const skipped = [];
  if (at < 0 || !components.length) return skipped;
  for (const next of order.slice(at + 1)) {
    if (
      components.some((c) => hasWork(c, next)) ||
      design.planning_work_details?.[plans[next]]?.bookings?.length
    )
      break;
    skipped.push(next);
  }
  return skipped;
}

const kinds = [
  ["coating", "coating", ["insideColor", "outsideColor"]],
  ["printingColor", "print colour", ["normalColor", "splColor"]],
  ["varnish", "varnish", ["varnish"]],
];
const count = (v) => Number.isInteger(v) && v >= 1 && v <= 20;
// Check the Printing Manager form. A pending order may be incomplete.
export function printError(patch) {
  const final = Number(patch.printingmanager_status) === 2;
  for (const [name, c] of Object.entries(patch.components || {})) {
    if (c.selected === false) continue;
    for (const field of ["length", "breadth", "thickness", "ups", "sheets"]) {
      const v = String(c[field] ?? "").trim();
      const whole = field === "ups" || field === "sheets";
      if (
        !v
          ? final
          : !(whole ? /^\d{1,9}$/ : /^\d*\.?\d+$/).test(v) || !(Number(v) > 0)
      )
        return `${name}: enter a ${whole ? "whole " : ""}number above 0 for ${field}.`;
    }
    for (const [key, label, groups] of kinds) {
      const spec = c[key] || {};
      const chosen = groups.flatMap((g) => Object.entries(spec[g] || {}));
      for (const [option, v] of chosen)
        if (
          option === "Other" ? !v?.name?.trim?.() || !count(v.count) : !count(v)
        )
          return `${name}: check the ${label} "${option}".`;
      if (final && !chosen.length && spec.none !== true)
        return `${name}: choose ${label}, or mark it as not needed.`;
    }
  }
  return null;
}
