import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import Design from "../../models/design/designSchema.js";
import Order from "../../models/salesOrder/SO_Schema.js";
import { has, stages } from "../../middlewares/access.js";
import { loadArtwork } from "./artwork.js";
import { artworkInUse } from "./artworkFile.js";
import { detail, nextOrder } from "./dashboard.js";
import { parts } from "./designRules.js";

const uploads = path.resolve("uploads");
const artworks = path.resolve(process.env.ARTWORK_PATH || "uploads");
const cache = path.resolve(process.env.THUMB_PATH || "cache/thumbs");
const drawable = /\.(png|jpe?g|gif|webp|tiff?)$/i;

// The image package is optional at run time: without it the list shows the
// artwork status and no pictures.
let loading;
const images = () =>
  (loading ??= import("sharp").then(
    (m) => {
      m.default.concurrency(1);
      return m.default;
    },
    () => {
      console.warn("Preview pictures are off. Run npm install on the server.");
      return null;
    },
  ));

// Artwork files are large. Make two previews at a time and share equal ones.
const making = new Map();
let busy = 0;
const waiting = [];
async function turn(work) {
  if (busy >= 2) await new Promise((go) => waiting.push(go));
  busy++;
  try {
    return await work();
  } finally {
    busy--;
    waiting.shift()?.();
  }
}
function preview(sharp, source, target) {
  if (!making.has(target))
    making.set(
      target,
      turn(async () => {
        await fs.mkdir(cache, { recursive: true });
        const draft = target + "." + process.pid + ".tmp";
        await sharp(source, { limitInputPixels: 1e9, sequentialRead: true })
          .rotate()
          .resize(320, 160, { fit: "inside", withoutEnlargement: true })
          .flatten({ background: "#ffffff" })
          .toColourspace("srgb")
          .webp({ quality: 74 })
          .toFile(draft);
        await fs.rename(draft, target);
      }).finally(() => making.delete(target)),
    );
  return making.get(target);
}

const designer = (req, res, next) =>
  req.user.department === "Designing" && has(req.user, "Dashboard")
    ? next()
    : res.sendStatus(403);
const known = (req, res, next) =>
  req.params.id.length > 160 ? res.sendStatus(400) : next();

// Other orders of the same item for the same customer, newest first.
async function sameItem(unique_id) {
  const order = await Order.findOne({ unique_id })
    .select("card_code customer_name item_code item_description")
    .lean();
  if (!order) return null;
  const same = {
    ...(order.card_code
      ? { card_code: order.card_code }
      : { customer_name: order.customer_name }),
    ...(order.item_code
      ? { item_code: order.item_code }
      : { item_description: order.item_description }),
  };
  if (Object.values(same).some((v) => !v)) return [];
  return Order.find({ ...same, unique_id: { $ne: unique_id } })
    .select("unique_id saleorder_no item_line_no")
    .sort({ saleorder_no: -1, item_line_no: -1 })
    .limit(50)
    .lean();
}
// The print colours in a fixed order, to compare two orders.
const inks = (c) =>
  JSON.stringify(
    ["normalColor", "splColor", "names"].map((group) =>
      Object.entries(c?.printingColor?.[group] || {}).sort(([a], [b]) =>
        a < b ? -1 : 1,
      ),
    ),
  );

export function installDesigning(router) {
  // A small picture of the artwork in use, for lists.
  router.get("/thumb/:id", known, async (req, res) => {
    const [order, design] = await loadArtwork(req.params.id);
    const art = artworkInUse(order, design);
    if (!art) return res.sendStatus(404);
    const file =
      art.source === "SAP" ? art.name : path.basename(art.key.slice(7));
    if (path.basename(file) !== file || !drawable.test(file))
      return res.sendStatus(415);
    const sharp = await images();
    if (!sharp) return res.sendStatus(501);
    const source = path.join(art.source === "SAP" ? artworks : uploads, file);
    const stat = await fs.stat(source).catch(() => null);
    if (!stat?.isFile()) return res.sendStatus(404);
    const name = createHash("sha1")
      .update([source, stat.size, stat.mtimeMs].join("|"))
      .digest("hex");
    const target = path.join(cache, name + ".webp");
    try {
      await fs.access(target).catch(() => preview(sharp, source, target));
    } catch (error) {
      console.warn("No preview picture for", file + ":", error.message);
      return res.sendStatus(415); // Damaged, or a type it cannot read.
    }
    res.set("Cache-Control", "private, no-cache");
    res.sendFile(target, { cacheControl: false, dotfiles: "allow" });
  });

  // The latest completed design of the same item for the same customer.
  router.get("/last/:id", designer, known, async (req, res) => {
    const orders = await sameItem(req.params.id);
    if (!orders) return res.status(404).json({ message: "Sales order not found" });
    res.set("Cache-Control", "no-store");
    const designs = await Design.find({
      unique_id: { $in: orders.map((o) => o.unique_id) },
      design_status: 2,
    })
      .select("unique_id components +workflowEvents")
      .lean();
    const found = orders.find((o) =>
      designs.some((d) => d.unique_id === o.unique_id),
    );
    if (!found) return res.json(null);
    const design = designs.find((d) => d.unique_id === found.unique_id);
    const components = {};
    for (const [name, c] of Object.entries(design.components || {})) {
      if (!Object.hasOwn(parts, name) || !c || c.selected === false) continue;
      const { length, breadth, thickness, ups } = c;
      // A source file that was removed from the server cannot be used again.
      const file =
        typeof c.file === "string" &&
        path.basename(c.file) === c.file &&
        (await fs.access(path.join(uploads, c.file)).then(
          () => true,
          () => false,
        ))
          ? c.file
          : null;
      components[name] = { length, breadth, thickness, ups, file };
    }
    if (!Object.keys(components).length) return res.json(null);
    res.json({
      so: found.saleorder_no,
      line: found.item_line_no,
      at: design.workflowEvents?.findLast(
        (e) => e.key === "design" && e.status === 2,
      )?.at,
      components,
    });
  });

  // The plate each component had on the latest order of the same item.
  router.get("/plates/:id", known, async (req, res) => {
    if (req.user.department !== "Flim Plate" || !has(req.user, "Dashboard"))
      return res.sendStatus(403);
    const { id: unique_id } = req.params;
    const [orders, current] = await Promise.all([
      sameItem(unique_id),
      Design.findOne({ unique_id }).select("components").lean(),
    ]);
    if (!orders || !current)
      return res.status(404).json({ message: "Sales order not found" });
    const designs = await Design.find({
      unique_id: { $in: orders.map((o) => o.unique_id) },
      flim_plate_status: 2,
    })
      .select("unique_id components")
      .lean();
    const found = {};
    for (const o of orders) {
      const design = designs.find((d) => d.unique_id === o.unique_id);
      for (const name of Object.keys(current.components || {})) {
        const c = design?.components?.[name];
        const plate =
          typeof c?.filmPlateNo === "string" ? c.filmPlateNo.trim() : "";
        if (Object.hasOwn(found, name) || c?.filmAvailable !== "Yes" || !plate)
          continue;
        found[name] = {
          plate,
          so: o.saleorder_no,
          line: o.item_line_no,
          sameColours: inks(c) === inks(current.components[name]),
        };
      }
    }
    res.set("Cache-Control", "no-store").json(found);
  });

  // Submit and open the next new order of the same department.
  router.get("/next/:id", known, async (req, res) => {
    const key = stages.get(req.user.department);
    if (!key || !has(req.user, "Dashboard")) return res.sendStatus(403);
    const id = await nextOrder(key, req.params.id);
    const data = id && (await detail(key, id));
    res
      .set("Cache-Control", "no-store")
      .json(data ? { ...data, unique_id: id } : null);
  });
}
