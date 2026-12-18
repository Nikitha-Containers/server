import { randomUUID } from "node:crypto";
import Order from "../../models/salesOrder/SO_Schema.js";
import Design from "../../models/design/designSchema.js";

export function mayApprove(
  empID,
  list = process.env.SAP_APPROVER_EMP_IDS ?? "NCP-101",
) {
  return (
    typeof empID === "string" &&
    Boolean(empID.trim()) &&
    list
      .split(",")
      .map((id) => id.trim())
      .includes(empID)
  );
}

export function cancellation(row) {
  const flags = [
    "CANCELED",
    "CANCELLED",
    "Canceled",
    "Cancelled",
    "canceled",
    "cancelled",
  ]
    .map((k) => row[k])
    .filter((v) => v != null && String(v).trim() !== "" && v !== "NULL");
  if (!flags.length) return undefined;
  const values = flags.map((v) => {
    const value = String(v).trim().toUpperCase();
    if (["Y", "TRUE", "1", "YES"].includes(value)) return true;
    if (["N", "FALSE", "0", "NO"].includes(value)) return false;
    return null;
  });
  if (values.includes(null) || new Set(values).size !== 1)
    throw new Error("Invalid SAP cancellation flag");
  return values[0];
}

// Append the event in the very same document update as the imported values.
export function auditUpdate(old, doc, update) {
  const changes = [];
  for (const field of [
    "item_quantity",
    "item_price",
    "item_line_total",
    "due_date",
    "item_code",
    "sap_cancelled",
  ]) {
    if (doc[field] === undefined) continue;
    const before = old?.[field] ?? (field === "sap_cancelled" ? false : null);
    if (!old && field !== "sap_cancelled") continue;
    if (before?.valueOf() !== doc[field]?.valueOf()) {
      changes.push({ field, before, after: doc[field] });
    }
  }
  if (!changes.length) return;
  const at = new Date();
  const event = { type: "SAP", at, changes };
  if (
    changes.some((c) =>
      ["item_quantity", "sap_cancelled", "item_code"].includes(c.field),
    )
  ) {
    update.$set.sap_revision = randomUUID();
    update.$unset = { sap_decision: "" };
  }
  update.$set.sap_last_event = at;
  update.$push = { sap_events: event };
}

const stages = [
  "coating",
  "printingteam",
  "varnish",
  "fabrication",
  "dispatch",
];
const started = (d, k) =>
  Number(d[k + "_status"]) > 0 ||
  Object.keys(d[k + "_work_details"] || {}).length > 0;
export function stage(d) {
  if (!d) return "No design";
  if (d.dispatch_status === 2) return "Dispatched";
  if (stages.some((k) => started(d, k))) return "Production";
  if (started(d, "planning")) return "Planned";
  return "Design";
}

export function review(o, d) {
  const phase = stage(d);
  const designQty = d?.item_quantity ?? null;
  const mismatch = Boolean(
    d &&
    (!String(designQty ?? "").trim() || Number(designQty) !== o.item_quantity),
  );
  const cancelled = o.sap_cancelled === true;
  const revision = JSON.stringify([
    o.sap_revision || "",
    o.item_quantity,
    designQty,
    phase,
    cancelled,
    o.status,
  ]);
  const scope = JSON.stringify([
    o.sap_revision || "",
    o.item_quantity,
    designQty,
    cancelled,
    o.status,
  ]);
  const kept =
    o.sap_decision?.action === "KEEP" && o.sap_decision.scope === scope;
  const decision =
    kept || o.sap_decision?.revision === revision
      ? o.sap_decision.action
      : null;
  const pending = (mismatch || cancelled) && !decision;
  const actions = !pending
    ? []
    : cancelled
      ? ["ACKNOWLEDGE"]
      : phase === "Design" && o.status !== 0
        ? ["REVISE", "KEEP"]
        : ["KEEP"];
  return {
    id: o.unique_id,
    order: o.saleorder_no,
    line: o.item_line_no,
    customer: o.customer_name,
    sapQty: o.item_quantity,
    designQty,
    phase,
    mismatch,
    cancelled,
    revision,
    scope,
    decision,
    pending,
    actions,
    lastEvent: o.sap_last_event,
  };
}

export function guardSave(o, d, payload) {
  if (!o) return;
  if (o.sap_cancelled) return "SAP cancelled this order. Work is blocked.";
  const r = review(o, d);
  const supplied = payload.item_quantity !== undefined;
  if (r.pending)
    return "SAP quantity differs. Review it in Sync With SO before saving.";
  if (r.decision === "REVISE") {
    if (
      !supplied ||
      Number(payload.item_quantity) !== o.item_quantity ||
      payload.design_status == null ||
      ["planning", ...stages].some((k) => started(payload, k))
    )
      return "Reopen Design and save the approved SAP quantity before continuing.";
  } else if (
    supplied &&
    (String(payload.item_quantity ?? "").trim() === "" ||
      Number(payload.item_quantity) !==
        Number(d ? d.item_quantity : o.item_quantity))
  ) {
    return "Quantity is protected. Reload the order and check SAP changes.";
  }
}

const fields =
  "unique_id saleorder_no item_line_no customer_name item_quantity status sap_cancelled sap_revision sap_decision sap_last_event";
const designFields =
  "unique_id item_quantity " +
  ["planning", ...stages]
    .map((k) => k + "_status " + k + "_work_details")
    .join(" ");

export function installReviews(router, protect, authorize, notify) {
  router.get("/reviews", protect, authorize, async (req, res) => {
    const orders = await Order.find({}).select(fields).lean();
    const designs = new Map(
      (await Design.find({}).select(designFields).lean()).map((d) => [
        d.unique_id,
        d,
      ]),
    );
    const items = orders
      .map((o) => review(o, designs.get(o.unique_id)))
      .filter((r) => r.lastEvent || r.mismatch || r.cancelled)
      .sort(
        (a, b) =>
          Number(b.pending) - Number(a.pending) ||
          (b.lastEvent || 0) - (a.lastEvent || 0),
      );
    res.json({ items, canApprove: mayApprove(req.user.empID) });
  });
  router.get("/reviews/:id", protect, authorize, async (req, res) => {
    const o = await Order.findOne({ unique_id: req.params.id })
      .select(fields + " +sap_events")
      .lean();
    if (!o) return res.status(404).json({ message: "Sales order not found" });
    const d = await Design.findOne({ unique_id: o.unique_id })
      .select(designFields)
      .lean();
    res.json({ ...review(o, d), events: (o.sap_events || []).reverse() });
  });
  router.post("/reviews/:id", protect, authorize, async (req, res) => {
    if (!mayApprove(req.user.empID))
      return res
        .status(403)
        .json({ message: "Employee ID is not authorized to approve" });
    const { action, reason, revision } = req.body || {};
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500)
      return res
        .status(400)
        .json({ message: "Enter a review note of 1–500 characters" });
    const o = await Order.findOne({ unique_id: req.params.id })
      .select(fields)
      .lean();
    if (!o) return res.status(404).json({ message: "Sales order not found" });
    const d = await Design.findOne({ unique_id: o.unique_id })
      .select(designFields)
      .lean();
    const r = review(o, d);
    const conflict = () =>
      res.status(409).json({
        message: "Review changed. Refresh and check the latest values.",
      });
    if (revision !== r.revision || !r.actions.includes(action))
      return conflict();
    const at = new Date();
    const event = {
      type: "DECISION",
      at,
      actor: req.user.empID,
      reason: reason.trim(),
      action,
      phase: r.phase,
      designQty: r.designQty,
      sapQty: r.sapQty,
    };
    const result = await Order.updateOne(
      {
        _id: o._id,
        sap_revision: o.sap_revision ?? null,
        status: o.status,
        item_quantity: o.item_quantity,
        "sap_decision.revision": { $ne: revision },
      },
      {
        $set: {
          sap_decision: { action, revision, scope: r.scope },
          sap_last_event: at,
        },
        $push: { sap_events: event },
      },
    );
    if (!result.matchedCount) return conflict();
    notify();
    res.json({ success: true });
  });
}
