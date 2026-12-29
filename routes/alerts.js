import mongoose from "mongoose";
import express from "express";
import Order from "../models/salesOrder/SO_Schema.js";
import Design from "../models/design/designSchema.js";
import { admin, has, mayUploadArtwork, stages } from "../middlewares/access.js";
import { canSync } from "./salesOrder/sapSyncService.js";
import {
  mayApprove,
  review,
  designProjection,
} from "./salesOrder/sapReview.js";

import {
  artworkChanged,
  artworkInUse,
  artworkName,
  sapReplaced,
} from "./design/artworkFile.js";

const schema = new mongoose.Schema(
  {
    _id: String,
    lineId: String,
    so: Number,
    line: Number,
    customer: String,
    kind: String,
    stage: String,
    audiences: [String],
    at: Date,
    display: String,
    readBy: [String],
    inserted: Date,
  },
  { versionKey: false },
);
schema.index({ audiences: 1, at: -1, _id: -1 });
schema.index({ lineId: 1 });
export const Alert = mongoose.model("WorkflowAlert", schema);
const steps = [...stages.entries()];
const DAY = 86400000;
const ist = (d) => new Date(+d + 19800000).toISOString().slice(0, 10);
export function audiences(u) {
  const list = [];
  if (admin(u)) list.push("management");
  if (has(u, "Dashboard") && stages.has(u.department))
    list.push(stages.get(u.department));
  if (mayUploadArtwork(u)) list.push("artwork");
  if (canSync(u) && mayApprove(u.empID)) list.push("review");
  return list;
}
export function derive(o, d, now = new Date()) {
  if (o.status !== 1 || o.sap_cancelled) return [];
  const today = ist(now),
    midnight = new Date(today + "T00:00:00+05:30");
  const result = [];
  const r = review(o, d);
  const redo = r.mismatch && r.decision === "REVISE" && r.phase === "Design";
  const index = redo
    ? 0
    : steps.findIndex(([, key]) => d?.[key + "_status"] !== 2);
  const key = steps[index]?.[1],
    stage = steps[index]?.[0]?.replace("Flim", "Film") || "Dispatch";
  const last = d?.last;
  function add(kind, token, at, display, to = [key], scope = key) {
    const id = JSON.stringify([o.unique_id, scope, kind, token]);
    result.push({
      _id: id,
      lineId: o.unique_id,
      so: o.saleorder_no,
      line: o.item_line_no,
      customer: o.customer_name,
      kind,
      stage,
      audiences: to,
      at: at || midnight,
      display,
    });
  }
  if (r.pending && r.mismatch)
    add(
      "sap",
      [o.sap_revision, o.item_quantity, r.designQty],
      o.sap_last_event || o.updatedAt,
      "Quantity review · " + r.designQty + " → " + o.item_quantity,
      ["review"],
    );
  if (index < 0) return result;
  const version = d?.workflowVersion || 0;
  const pending = d?.[key + "_status"] === 1;
  const recent = (at) => at && now - new Date(at) < 7 * DAY;
  if (redo)
    add(
      "handover",
      [version, o.sap_revision],
      o.sap_last_event,
      "SAP redesign approved",
    );
  else if (pending) {
    const saved = last?.at || d.updatedAt;
    add(
      "pending",
      [today, version],
      saved > midnight ? saved : midnight,
      "Pending in " + stage,
    );
  } else if (!r.pending) {
    if (!d && recent(o.createdAt))
      add("new", o.createdAt, o.createdAt, "New sales order");
    else if (
      index > 0 &&
      last?.key === steps[index - 1][1] &&
      last.status === 2 &&
      recent(last.at)
    )
      add("handover", version, last.at, "Ready for " + stage);
  }
  // Planning decides about a new SAP file. The current department is warned.
  const replaced = artworkChanged(o, d);
  if (replaced || sapReplaced(o))
    add(
      "artwork_sap",
      [artworkInUse(o, d)?.key, artworkName(o)],
      o.sap_last_event || o.updatedAt,
      "SAP has another artwork. Choose the file to use",
      ["artwork"],
      "",
    );
  if (replaced)
    add(
      "artwork",
      ["sap", artworkName(o)],
      o.sap_last_event || o.updatedAt,
      "Artwork changed in SAP. Check with Planning",
    );
  // Tell every department that has seen this order about a Planning change.
  const info = o.artwork_info;
  if (info && recent(info.at))
    add(
      "artwork",
      ["planning", info.at],
      info.at,
      info.before
        ? "Artwork changed by Planning"
        : "Artwork uploaded by Planning",
      steps.slice(0, index + 1).map(([, k]) => k),
      "",
    );
  if (o.due_date && Number.isFinite(+new Date(o.due_date))) {
    const due = ist(new Date(o.due_date));
    if (due < today) {
      const days = (Date.parse(today) - Date.parse(due)) / DAY;
      add(
        "late",
        [today, due],
        midnight,
        days + " day" + (days === 1 ? "" : "s") + " overdue · " + stage,
        [key, "management"],
      );
    }
  }
  return result;
}
const projection = {
  ...designProjection,
  ...Object.fromEntries(steps.map(([, k]) => [k + "_status", 1])),
  workflowVersion: 1,
  updatedAt: 1,
  file_name: 1,
  file_ext: 1,
  artworkUpload: 1,
  last: { $arrayElemAt: ["$workflowEvents", -1] },
};
const fields =
  "unique_id status sap_cancelled saleorder_no item_line_no customer_name createdAt updatedAt due_date item_quantity file_name file_ext artwork_upload artwork_kept artwork_info sap_revision sap_last_event +sap_decision";
async function reconcile(orders, ids, now) {
  const [designs, existing] = await Promise.all([
    Design.aggregate([
      { $match: { unique_id: { $in: ids } } },
      { $project: projection },
    ]),
    Alert.find({ lineId: { $in: ids } })
      .select("-readBy")
      .lean(),
  ]);
  const byId = new Map(designs.map((d) => [d.unique_id, d]));
  const old = new Map(existing.map((a) => [a._id, a]));
  const ops = [];
  for (const order of orders) {
    for (const a of derive(order, byId.get(order.unique_id), now)) {
      const prev = old.get(a._id);
      old.delete(a._id);
      if (
        prev &&
        prev.customer === a.customer &&
        prev.display === a.display &&
        prev.so === a.so &&
        prev.line === a.line
      )
        continue;
      ops.push({
        updateOne: {
          filter: { _id: a._id },
          update: {
            $set: a,
            $setOnInsert: { inserted: new Date(), readBy: [] },
          },
          upsert: true,
        },
      });
    }
  }
  if (old.size)
    ops.push({ deleteMany: { filter: { _id: { $in: [...old.keys()] } } } });
  if (ops.length) await Alert.bulkWrite(ops);
  return ops.length;
}
export async function rebuild(ids = null, now = new Date()) {
  let changes = 0;
  if (ids) {
    for (let i = 0; i < ids.length; i += 500) {
      const slice = ids.slice(i, i + 500);
      const orders = await Order.find({ unique_id: { $in: slice } })
        .select(fields)
        .lean();
      changes += await reconcile(orders, slice, now);
    }
  } else {
    const cursor = Order.find({ unique_id: { $type: "string" } })
      .select(fields)
      .lean()
      .cursor();
    await cursor.eachAsync(
      async (rows) => {
        changes += await reconcile(
          rows,
          rows.map((r) => r.unique_id),
          now,
        );
      },
      { batchSize: 500 },
    );
    // Remove orphaned alerts after an external order deletion.
    const orphans = Alert.aggregate([
      { $group: { _id: "$lineId" } },
      {
        $lookup: {
          from: Order.collection.name,
          localField: "_id",
          foreignField: "unique_id",
          as: "found",
        },
      },
      { $match: { "found.0": { $exists: false } } },
      { $project: { _id: 1 } },
    ])
      .allowDiskUse(true)
      .cursor();
    await orphans.eachAsync(
      async (rows) => {
        changes += (
          await Alert.deleteMany({ lineId: { $in: rows.map((r) => r._id) } })
        ).deletedCount;
      },
      { batchSize: 500 },
    );
  }
  return changes;
}
function signal(io, only) {
  for (const socket of io.of("/").sockets.values()) {
    const user = socket.data.user;
    if (user && (!only || String(user._id) === only) && audiences(user).length)
      socket.emit("alerts:changed");
  }
}
let enqueue;
export function queueAlerts(ids) {
  enqueue?.(ids);
}
export function startAlerts(io) {
  let all = false,
    busy = false,
    timer,
    stopped = false;
  const ids = new Set();
  async function run() {
    timer = null;
    if (busy || stopped) return;
    busy = true;
    const batch = all ? null : [...ids];
    ids.clear();
    all = false;
    try {
      if (await rebuild(batch)) signal(io);
    } catch (error) {
      console.error("Alert refresh failed", error.name);
      all = true;
    } finally {
      busy = false;
      if (!stopped && (all || ids.size))
        timer = setTimeout(run, all ? 30000 : 150);
    }
  }
  enqueue = (list) => {
    if (!list) all = true;
    else for (const id of list) ids.add(id);
    if (!busy && !timer) timer = setTimeout(run, 150);
  };
  enqueue();
  const tick = setInterval(() => enqueue(), 30 * 60000);
  return () => {
    stopped = true;
    clearInterval(tick);
    clearTimeout(timer);
    enqueue = null;
  };
}
const router = express.Router();
router.use((req, res, next) => {
  const scopes = audiences(req.user);
  if (!scopes.length) return res.sendStatus(403);
  req.alertScope = { audiences: { $in: scopes } };
  req.reader = String(req.user._id);
  res.set("Cache-Control", "no-store");
  next();
});
router.get("/", async (req, res) => {
  const { page = "1", mode = "all" } = req.query;
  if (
    typeof page !== "string" ||
    !/^\d{1,7}$/.test(page) ||
    +page < 1 ||
    !["all", "unread", "count"].includes(mode)
  )
    return res.sendStatus(400);
  const asOf = new Date();
  const scope = { ...req.alertScope, inserted: { $lte: asOf } };
  const unreadFilter = { ...scope, readBy: { $ne: req.reader } };
  const unread = await Alert.countDocuments(unreadFilter);
  if (mode === "count") return res.json({ unread });
  const filter = mode === "all" ? scope : unreadFilter;
  const total = mode === "all" ? await Alert.countDocuments(scope) : unread;
  const current = Math.min(+page, Math.max(1, Math.ceil(total / 20)));
  const items = await Alert.aggregate([
    { $match: filter },
    { $sort: { at: -1, _id: -1 } },
    { $skip: (current - 1) * 20 },
    { $limit: 20 },
    {
      $project: {
        kind: 1,
        lineId: 1,
        so: 1,
        line: 1,
        customer: 1,
        at: 1,
        display: 1,
        read: { $in: [req.reader, "$readBy"] },
      },
    },
  ]);
  res.json({ items, unread, total, page: current, asOf });
});
router.post("/read", async (req, res) => {
  const { id, asOf } = req.body || {};
  const filter = { ...req.alertScope, readBy: { $ne: req.reader } };
  if (typeof id === "string" && id.length > 0 && id.length <= 1024)
    filter._id = id;
  else if (
    id === undefined &&
    typeof asOf === "string" &&
    Number.isFinite(Date.parse(asOf))
  )
    filter.inserted = {
      $lte: new Date(Math.min(Date.now(), Date.parse(asOf))),
    };
  else return res.sendStatus(400);
  const write = await Alert.updateMany(filter, {
    $addToSet: { readBy: req.reader },
  });
  if (write.modifiedCount) signal(req.app.locals.io, req.reader);
  res.json({ marked: write.modifiedCount });
});
export default router;
