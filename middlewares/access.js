import { canSync } from "../routes/salesOrder/sapSyncService.js";
export const stages = new Map([
  ["Designing", "design"],
  ["Printing Manager", "printingmanager"],
  ["Flim Plate", "flim_plate"],
  ["Planning", "planning"],
  ["Coating", "coating"],
  ["Printing", "printingteam"],
  ["Varnish", "varnish"],
  ["Fabrication", "fabrication"],
  ["Dispatch", "dispatch"],
]);
export const has = (u, key) =>
  String(u.sidemenus || "")
    .split(",")
    .some((x) => x.trim() === key);
const stageUser = (u) => stages.has(u.department) && has(u, "Dashboard");
const calendar = (u) =>
  u.department === "Planning" && has(u, "Machine Calendar");
export const admin = (u) =>
  u.role === "Admin" && u.department === "Admin" && has(u, "All");
export const mayUploadArtwork = (u) =>
  u.department === "Planning" && has(u, "Artwork");
const read = (m) => m === "GET" || m === "HEAD";
export const rules = {
  design: (u, m) => stageUser(u) || (read(m) && calendar(u)),
  files: (u) => stageUser(u) || admin(u) || mayUploadArtwork(u),
  machine: (u, m) =>
    admin(u) ||
    (read(m) && u.department === "Planning" && (stageUser(u) || calendar(u))),
  employee: (u, m) =>
    admin(u) ||
    (read(m) &&
      stageUser(u) &&
      ["Coating", "Printing", "Varnish"].includes(u.department)),
  store: (u) =>
    has(u, "Sheet Taken") &&
    (stages.has(u.department) || u.department === "Stores"),
  salesorder: (u, m) =>
    m === "PUT"
      ? canSync(u)
      : canSync(u) || (stageUser(u) && u.department === "Designing"),
};
export const allow = (rule) => (req, res, next) =>
  rule(req.user, req.method)
    ? next()
    : res
        .status(403)
        .json({ message: "You do not have permission for this action." });

// Only the owning department can update its fields. Older forms also repeat
// order metadata, which must never overwrite the source on downstream saves.
export function ownedUpdate(user, data, body, existing) {
  const stage = stages.get(user.department);
  if (!stage || !stageUser(user)) return null;
  const keys = [
    stage + "_status",
    stage === "flim_plate"
      ? "flimplate_pending_reason"
      : stage + "_pending_details",
  ];
  if (!["design", "printingmanager", "flim_plate"].includes(stage))
    keys.push(stage + "_work_details");
  if (
    ![1, 2, "1", "2"].includes(body[keys[0]]) ||
    Object.keys(body).some(
      (k) =>
        /(_status|_work_details|_pending_details|_pending_reason)$/.test(k) &&
        !keys.includes(k),
    )
  )
    return null;
  const patch = Object.fromEntries(
    keys.filter((k) => Object.hasOwn(body, k)).map((k) => [k, data[k]]),
  );
  const isDesign = stage === "design";
  if (isDesign)
    for (const key of [
      "unique_id",
      "saleorder_no",
      "item_line_no",
      "posting_date",
      "item_quantity",
      "machine",
      "art_work",
      "item_description",
      "customer_name",
      "sales_employee",
      "telephone",
      "due_date",
      "file_name",
      "file_ext",
      "thickness",
    ]) {
      if (Object.hasOwn(body, key)) patch[key] = data[key];
    }
  if (!isDesign && !existing) return null;
  if (Object.hasOwn(body, "components")) {
    const sizes = [
      "selected",
      "length",
      "breadth",
      "thickness",
      "ups",
      "sheets",
    ];
    const fields = isDesign
      ? [...sizes, "file"]
      : stage === "printingmanager"
        ? [...sizes, "coating", "printingColor", "varnish"]
        : stage === "flim_plate"
          ? ["filmAvailable", "filmPlateNo"]
          : null;
    if (!fields) return null;
    const originals = existing?.components || {};
    patch.components = isDesign ? {} : { ...originals };
    for (const [name, value] of Object.entries(data.components)) {
      if (
        !safeName(name) ||
        !value ||
        typeof value !== "object" ||
        (!isDesign && !Object.hasOwn(originals, name))
      )
        return null;
      const entry = { ...originals[name] };
      for (const k of fields) if (Object.hasOwn(value, k)) entry[k] = value[k];
      patch.components[name] = entry;
    }
  }
  return patch;
}
export const safeName = (name) =>
  typeof name === "string" &&
  name.length > 0 &&
  !Object.hasOwn(Object.prototype, name) &&
  !/[.$/\\\x00-\x1f]/.test(name);

export function validGrant(department, pages) {
  if (!stages.has(department) && department !== "Stores") return false;
  const allowed = ["Dashboard", "Sheet Taken"];
  if (["Planning", "Designing"].includes(department))
    allowed.push("Sync With SO");
  if (department === "Planning") allowed.push("Machine Calendar", "Artwork");
  return (
    Array.isArray(pages) &&
    pages.length > 0 &&
    pages.every((k) => allowed.includes(k))
  );
}
