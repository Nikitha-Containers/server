import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import multer from "multer";
import Order from "../../models/salesOrder/SO_Schema.js";
import Design from "../../models/design/designSchema.js";
import { allow, mayUploadArtwork, stages } from "../../middlewares/access.js";
import { ordersChanged } from "../salesOrder/orderEvents.js";
import { loadArtwork } from "./artwork.js";
import {
  artworkChanged,
  artworkInUse,
  artworkName,
  artworkOpen,
  sapReplaced,
  snapshotArtwork,
  uploadedArtwork,
} from "./artworkFile.js";
import { artworkView, stageOf } from "./artworkView.js";

const LIMIT = 20 * 1024 * 1024;
const types = /^\.(png|jpe?g|webp|pdf)$/;
const fail = (status, message) =>
  Object.assign(new Error(message), { status, known: true });
const receive = multer({
  storage: multer.diskStorage({
    destination: "uploads",
    filename: (_req, file, cb) =>
      cb(null, randomUUID() + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: LIMIT, files: 1, fields: 5, fieldSize: 4096 },
  fileFilter: (_req, file, cb) =>
    types.test(path.extname(file.originalname).toLowerCase())
      ? cb(null, true)
      : cb(fail(400, "Select a JPG, PNG, WEBP or PDF file.")),
}).single("file");

// A renamed file would upload but never open. Check its first bytes.
async function matches(file) {
  const handle = await fs.open(file.path);
  const bytes = Buffer.alloc(12);
  try {
    await handle.read(bytes, 0, 12, 0);
  } finally {
    await handle.close();
  }
  const ext = path.extname(file.filename);
  const at = (text, i = 0) =>
    bytes.subarray(i, i + text.length).equals(Buffer.from(text, "latin1"));
  if (ext === ".png") return at("\x89PNG\r\n\x1a\n");
  if (ext === ".pdf") return at("%PDF-");
  if (ext === ".webp") return at("RIFF") && at("WEBP", 8);
  return at("\xff\xd8\xff");
}
// Browsers send names as UTF-8, but multer reads them as Latin-1.
const originalName = (file) =>
  path
    .basename(Buffer.from(file.originalname, "latin1").toString("utf8"))
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .slice(-160);

// Names in a folder, kept for a short time because it can be large.
function folder(directory) {
  let kept;
  return async () => {
    if (kept && Date.now() - kept.at < 20000) return kept.names;
    let names = null;
    try {
      names = new Set(
        (await fs.readdir(path.resolve(directory))).map((n) =>
          process.platform === "win32" ? n.toLowerCase() : n,
        ),
      );
    } catch {
      /* Reported to the page as an unreadable folder. */
    }
    kept = { at: Date.now(), names };
    return names;
  };
}
const sapFolder = folder(process.env.ARTWORK_PATH || "uploads");
const viewable = /\.(png|jpe?g|gif|webp|bmp|tiff?|pdf)$/i;

const views = ["none", "ready", "missing", "sap", "uploaded", "plain", "all"];
async function artworkRows(q = "") {
  const [orders, designs, names] = await Promise.all([
    Order.find({ status: 1, sap_cancelled: { $ne: true } })
      .select(
        "-_id unique_id status saleorder_no item_line_no customer_name item_description item_code due_date plain_or_printed file_name file_ext artwork_upload artwork_kept",
      )
      .lean(),
    Design.find()
      .select(
        "-_id unique_id file_name file_ext artworkUpload " +
          [...stages.values()].map((k) => k + "_status").join(" "),
      )
      .lean(),
    sapFolder(),
  ]);
  const byId = new Map(designs.map((d) => [d.unique_id, d]));
  const text = q.trim().toLowerCase();
  const counts = Object.fromEntries(views.map((v) => [v, 0]));
  const rows = [];
  for (const o of orders) {
    const d = byId.get(o.unique_id);
    if (!artworkOpen(o, d)) continue;
    if (
      text &&
      ![
        o.saleorder_no + " / " + o.item_line_no,
        o.customer_name,
        o.item_description,
        o.item_code,
      ].some((v) =>
        String(v || "")
          .toLowerCase()
          .includes(text),
      )
    )
      continue;
    const art = artworkInUse(o, d);
    const name =
      process.platform === "win32" ? art?.name.toLowerCase() : art?.name;
    const plain = /^\s*plain\s*$/i.test(o.plain_or_printed || "");
    const row = {
      id: o.unique_id,
      so: o.saleorder_no,
      line: o.item_line_no,
      customer: o.customer_name,
      item: o.item_description,
      item_code: o.item_code,
      due: o.due_date,
      stage: stageOf(d),
      artwork: art,
      // Plain tins have no print, so missing artwork is normal for them.
      none: !art && !plain,
      plain: !art && plain,
      missing:
        art?.source === "SAP" &&
        (!viewable.test(art.name) || Boolean(names && !names.has(name))),
      unsupported: art?.source === "SAP" && !viewable.test(art.name),
      uploaded: art?.source === "UPLOAD",
      sap: sapReplaced(o) || artworkChanged(o, d),
      all: true,
    };
    // The image can be opened: an upload, or a SAP file found in the folder.
    row.ready = Boolean(art) && !row.missing;
    for (const v of views) if (row[v]) counts[v]++;
    rows.push(row);
  }
  // The nearest due date needs its artwork first.
  rows.sort(
    (a, b) =>
      (a.due ? +a.due : Infinity) - (b.due ? +b.due : Infinity) ||
      b.so - a.so ||
      a.line - b.line,
  );
  return { rows, counts, folderError: !names };
}
export async function artworkList({ view = "none", q, page = 1, size = 25 }) {
  const { rows: found, counts, folderError } = await artworkRows(q);
  const rows = found.filter((r) => r[view]);
  const last = Math.max(1, Math.ceil(rows.length / size));
  const at = Math.min(page, last);
  return {
    data: rows.slice((at - 1) * size, at * size),
    page: at,
    size,
    count: rows.length,
    stats: counts,
    folderError,
  };
}

export default function artworkRoutes(io) {
  const router = express.Router();
  router.use(allow(mayUploadArtwork));
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.get("/list", async (req, res) => {
    const { view = "none", q = "" } = req.query;
    const page = Number(req.query.page ?? 1),
      size = Number(req.query.size ?? 25);
    if (
      !views.includes(view) ||
      typeof q !== "string" ||
      q.length > 120 ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      ![10, 25, 50, 100].includes(size)
    )
      return res.status(400).json({ message: "Invalid artwork filters" });
    res.json(await artworkList({ view, q, page, size }));
  });

  // The next order that needs a file, after this one in due date order.
  router.get("/next/:id", async (req, res) => {
    const { rows } = await artworkRows();
    const at = rows.findIndex((r) => r.id === req.params.id);
    const next = [
      ...rows.slice(at + 1),
      ...rows.slice(0, Math.max(0, at)),
    ].find((r) => r.none || r.missing);
    res.json({ id: next?.id || null });
  });

  const reply = async (id, user) => {
    const [order, design] = await loadArtwork(id, "+artwork_log");
    if (!order) return null;
    const { saleorder_no, item_line_no, customer_name, item_description } =
      order;
    return {
      ...artworkView(order, design, user),
      order: {
        id,
        saleorder_no,
        item_line_no,
        customer_name,
        item_description,
      },
      log: (order.artwork_log || [])
        .slice()
        .reverse()
        .map((e) => ({
          at: e.at,
          by: e.by,
          action: e.action,
          reason: e.reason,
          before: e.before,
          name: e.name,
          file: e.file && uploadedArtwork(e),
        })),
    };
  };
  router.get("/order/:id", async (req, res) => {
    const data = await reply(req.params.id, req.user);
    if (!data)
      return res.status(404).json({ message: "Sales order not found" });
    res.json(data);
  });

  const reasonOf = (body) =>
    typeof body?.reason === "string" ? body.reason.trim().slice(0, 300) : "";
  // Change the order's artwork only if it is still the one the user saw.
  async function change(req, order, design, upload, entry, extra = {}) {
    const now = {
      at: new Date(),
      employee: req.user.empID,
      by: req.user.empName,
    };
    const settled = design?.design_status === 2;
    const before = artworkInUse(order, design)?.name || "";
    const log = { ...now, ...entry, before };
    const after = {
      ...order,
      artwork_upload: upload && { ...now, ...upload, sap: artworkName(order) },
    };
    // Keeping the file in use changes nothing for the departments.
    const info = entry.action !== "KEEP" && {
      at: now.at,
      by: now.by,
      name: entry.name,
      before,
      reason: entry.reason,
      settled,
    };
    const saved = await Order.updateOne(
      {
        _id: order._id,
        status: 1,
        sap_cancelled: { $ne: true },
        "artwork_upload.file": order.artwork_upload?.file ?? null,
        file_name: order.file_name ?? null,
        file_ext: order.file_ext ?? null,
      },
      {
        $set: {
          ...(upload && { artwork_upload: after.artwork_upload }),
          ...(info && { artwork_info: info }),
          ...extra,
        },
        $unset: {
          ...(!upload && { artwork_upload: "" }),
          ...(extra.artwork_kept == null && { artwork_kept: "" }),
        },
        $push: { artwork_log: log },
      },
      { timestamps: false },
    );
    if (saved.modifiedCount !== 1)
      throw fail(409, "The artwork changed. Check the files again.");
    // Every department uses the new file at once, also after Designing.
    if (settled && extra.artwork_kept == null) {
      const written = await Design.updateOne(
        {
          _id: design._id,
          file_name: design.file_name ?? null,
          file_ext: design.file_ext ?? null,
          "artworkUpload.file": design.artworkUpload?.file ?? null,
          dispatch_status: { $ne: 2 },
        },
        {
          $set: snapshotArtwork(after),
          ...(info && {
            $push: {
              artworkEvents: {
                at: now.at,
                employee: now.employee,
                name: now.by,
                before,
                after: entry.name,
              },
            },
          }),
        },
        { timestamps: false },
      );
      if (written.matchedCount !== 1) {
        ordersChanged(io, [order.unique_id]);
        throw fail(
          409,
          "The order moved while saving. Check the artwork again.",
        );
      }
    }
    ordersChanged(io, [order.unique_id]);
    io.emit("design:updated");
  }
  async function open(id, from, extra) {
    const [order, design] = await loadArtwork(id, extra);
    if (!order) throw fail(404, "Sales order not found");
    if (!artworkOpen(order, design))
      throw fail(
        409,
        "This order is dispatched or cancelled. Its artwork is locked.",
      );
    if ((artworkInUse(order, design)?.key || "") !== from)
      throw fail(409, "The artwork changed. Check the files again.");
    return { order, design };
  }

  router.post("/order/:id", receive, async (req, res) => {
    const { file } = req;
    if (!file) throw fail(400, "Select a JPG, PNG, WEBP or PDF file.");
    try {
      if (!(await matches(file)))
        throw fail(
          400,
          "This file is damaged or is not the type its name says.",
        );
      const { order, design } = await open(req.params.id, req.body?.from);
      const reason = reasonOf(req.body);
      if (artworkInUse(order, design) && !reason)
        throw fail(400, "Enter a reason for replacing the artwork.");
      const entry = { file: file.filename, name: originalName(file), reason };
      await change(req, order, design, entry, { ...entry, action: "UPLOAD" });
    } catch (error) {
      await fs.unlink(file.path).catch(() => {});
      throw error;
    }
    res.status(201).json(await reply(req.params.id, req.user));
  });

  // Use the SAP file or an earlier upload, or keep the file in use.
  router.post("/order/:id/use", async (req, res) => {
    const { from, to } = req.body || {};
    const { order, design } = await open(req.params.id, from, "+artwork_log");
    const reason = reasonOf(req.body);
    const current = artworkInUse(order, design);
    const sap = artworkName(order);
    if (to === "KEEP") {
      if (current?.source === "UPLOAD")
        await change(
          req,
          order,
          design,
          {
            ...(design?.design_status === 2
              ? design.artworkUpload
              : order.artwork_upload),
          },
          {
            action: "KEEP",
            name: current.name,
            reason,
          },
        );
      else if (artworkChanged(order, design))
        await change(
          req,
          order,
          design,
          null,
          { action: "KEEP", name: current?.name || "", reason },
          { artwork_kept: sap },
        );
    } else {
      if (current && !reason)
        throw fail(400, "Enter a reason for replacing the artwork.");
      if (to === "SAP") {
        if (!sap && !current)
          throw fail(409, "SAP has no artwork for this order.");
        await change(req, order, design, null, {
          action: "SAP",
          name: sap,
          reason,
        });
      } else {
        const old = order.artwork_log?.findLast(
          (e) => e.file && uploadedArtwork(e).key === to,
        );
        if (!old) throw fail(404, "That upload was not found.");
        await change(
          req,
          order,
          design,
          { file: old.file, name: old.name, reason },
          { action: "RESTORE", name: old.name, reason },
        );
      }
    }
    res.json(await reply(req.params.id, req.user));
  });
  // Show the exact problem for files and conflicts. Others stay generic.
  router.use((err, _req, res, next) => {
    if (err.code === "LIMIT_FILE_SIZE")
      return res
        .status(413)
        .json({ message: "The file is larger than 20 MB." });
    if (!err.known) return next(err);
    res.status(err.status).json({ message: err.message });
  });
  return router;
}
