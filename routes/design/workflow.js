import { stages } from "../../middlewares/access.js";
import { guardSave, review } from "../salesOrder/sapReview.js";

const sequence = [...stages.entries()];
const label = (name) => (name === "Flim Plate" ? "Film Plate" : name);
const conflict = (code, message, status = 409) => ({ code, message, status });
export const stale = () =>
  conflict(
    "STALE_VERSION",
    "This order was already saved or changed. Reopen it from the dashboard before saving again.",
  );
export const versionOf = (row) => (row ? (row.workflowVersion ?? 0) : -1);
export function canRevise(order, design) {
  if (!order || !design || order.status !== 1 || order.sap_cancelled)
    return false;
  const result = review(order, design);
  return (
    result.mismatch && result.decision === "REVISE" && result.phase === "Design"
  );
}

export function validateTransition(department, order, current, body, patch) {
  const key = stages.get(department);
  const index = sequence.findIndex(([, field]) => field === key);
  if (index < 0)
    return conflict("DEPARTMENT", "Invalid production department.", 403);
  if (!Number.isSafeInteger(body.expectedVersion))
    return conflict(
      "VERSION_REQUIRED",
      "Reload the dashboard to get the current order version.",
      428,
    );
  if (body.expectedVersion !== versionOf(current)) return stale();
  if (!order)
    return conflict(
      "ORDER_MISSING",
      "Sales order not found. Check Sync With SO.",
    );
  if (order.status !== 1 || order.sap_cancelled)
    return conflict(
      "ORDER_CLOSED",
      "This sales order is cancelled or inactive. Work is blocked.",
    );
  if (
    index === 0 &&
    (Number(patch.saleorder_no) !== order.saleorder_no ||
      Number(patch.item_line_no) !== order.item_line_no)
  )
    return conflict(
      "ORDER_MISMATCH",
      "Sales order number or line changed. Reopen Design.",
    );
  const hold = guardSave(order, current, body);
  if (hold) return conflict("SAP_HOLD", hold);
  const revision = index === 0 && canRevise(order, current);
  if (!revision && current?.[key + "_status"] === 2)
    return conflict(
      "COMPLETED",
      "This stage is complete. Its saved details are locked.",
    );
  const missing = sequence
    .slice(0, index)
    .find(([, k]) => current?.[k + "_status"] !== 2);
  if (missing)
    return conflict(
      "PREVIOUS_STAGE",
      "Complete " + label(missing[0]) + " first.",
    );
  const later = sequence
    .slice(index + 1)
    .find(([, k]) => Number(current?.[k + "_status"]) > 0);
  if (later && !revision)
    return conflict(
      "LATER_STAGE",
      label(later[0]) + " has already started. Review the order sequence.",
    );
  const status = Number(patch[key + "_status"]);
  if (status !== 1 && status !== 2)
    return conflict("INVALID_STATUS", "Select Pending or Submit.", 422);
  const details =
    key === "flim_plate"
      ? "flimplate_pending_reason"
      : key + "_pending_details";
  const reason = patch[details]?.pending_reason;
  if (status === 1 && (typeof reason !== "string" || !reason.trim()))
    return conflict(
      "REASON_REQUIRED",
      "Enter a reason for keeping the order pending.",
      422,
    );
  if (status === 1)
    patch[details] = { ...patch[details], pending_reason: reason.trim() };
  if (revision) {
    // A changed design needs fresh confirmation before planning, even when the
    // previous plate was complete. Keep component specifications for review.
    for (const k of ["printingmanager", "flim_plate"])
      if (current[k + "_status"]) patch[k + "_status"] = 0;
  }
  return null;
}

// The unique_id index selects a single winner for concurrent first submissions.
// A legacy row with no counter participates in the first guarded update as v0.
export async function persist(Model, current, patch, events = []) {
  if (!current)
    return Model.create({
      ...patch,
      workflowVersion: 1,
      ...(events.length ? { workflowEvents: events } : {}),
    });
  const version = versionOf(current);
  const filter = {
    _id: current._id,
    unique_id: current.unique_id,
    workflowVersion: version === 0 ? { $in: [null, 0] } : version,
    updatedAt: current.updatedAt ?? null,
  };
  return Model.findOneAndUpdate(
    filter,
    {
      $set: patch,
      $inc: { workflowVersion: 1 },
      ...(events.length
        ? { $push: { workflowEvents: { $each: events } } }
        : {}),
    },
    { new: true, runValidators: true },
  );
}
