import { stages } from "../../middlewares/access.js";
import { review } from "../salesOrder/sapReview.js";
import { canRevise, versionOf } from "./workflow.js";

const steps = Array.from(stages, ([name, key]) => ({
  key,
  name: name === "Flim Plate" ? "Film Plate" : name,
}));
const reason = (row, key) =>
  row?.[
    key === "flim_plate" ? "flimplate_pending_reason" : key + "_pending_details"
  ]?.pending_reason || "";
export function activity(user, current, patch, order) {
  const key = stages.get(user.department);
  const status = Number(patch[key + "_status"]);
  return {
    key,
    status,
    version: current ? versionOf(current) + 1 : 1,
    at: new Date(),
    employee: user.empID,
    name: user.empName,
    reason: status === 1 ? reason(patch, key) : "",
    revision: key === "design" && canRevise(order, current),
  };
}
function day(date) {
  return date && Number.isFinite(+new Date(date))
    ? new Date(+new Date(date) + 19800000).toISOString().slice(0, 10)
    : null;
}
export function timeline(order, design, now = new Date()) {
  const history = design?.workflowEvents || [];
  const redo = canRevise(order, design);
  const closed = !order || order.status !== 1 || order.sap_cancelled;
  const hold = !closed && review(order, design).pending;
  const latest = new Map();
  for (const event of history) {
    if (event.revision) {
      latest.delete("printingmanager");
      latest.delete("flim_plate");
    }
    latest.set(event.key, event);
  }
  let active = null;
  let ready = design && history[0]?.version !== 1 ? null : order?.createdAt;
  const revision = history.findLast((e) => e.revision);
  const rows = steps.map(({ key, name }, index) => {
    const status = Number(design?.[key + "_status"] || 0);
    const event = latest.get(key);
    const saved = event?.status === status ? event : null;
    const current = !active && (status !== 2 || (redo && index === 0));
    if (current) active = name;
    const start = index === 0 && revision ? revision.at : ready;
    const finish =
      status === 2 ? saved?.at : current && !closed && !redo ? now : null;
    const ms = start && finish ? new Date(finish) - new Date(start) : null;
    ready = status === 2 ? saved?.at : null;
    return {
      name,
      current,
      status,
      at: saved?.at,
      skipped: Boolean(saved?.skipped),
      employee: saved?.employee,
      reason: status === 1 ? reason(design, key) : "",
      elapsed:
        !(index === 0 && redo) && !saved?.revision && ms != null && ms >= 0
          ? ms
          : null,
    };
  });
  const due = day(order?.due_date ?? design?.due_date);
  const done = !active;
  const measured = day(done ? rows.at(-1).at : now);
  const lateDays =
    !closed && due && measured
      ? Math.max(0, (Date.parse(measured) - Date.parse(due)) / 86400000)
      : null;
  const events = history.map((e) => ({
    ...e,
    stage: steps.find((s) => s.key === e.key)?.name,
  }));
  for (const e of order?.sap_events || []) {
    if (e.at)
      events.push({
        at: e.at,
        stage: e.type === "LOCAL" ? "Sales order" : "SAP",
        action:
          e.type === "LOCAL"
            ? e.action === "RESTORE"
              ? "Restored"
              : "Cancelled"
            : e.type === "DECISION"
              ? "Decision recorded"
              : "Order updated",
      });
  }
  for (const e of design?.artworkEvents || [])
    events.push({
      at: e.at,
      stage: "Planning",
      action: "Artwork changed",
      name: e.name,
      employee: e.employee,
    });
  if (order?.createdAt)
    events.unshift({
      at: order.createdAt,
      stage: "Sales order",
      action: "Created",
    });
  events.sort(
    (a, b) =>
      new Date(b.at) - new Date(a.at) || (b.version || 0) - (a.version || 0),
  );
  const state = !order
    ? "Order missing"
    : closed
      ? "Cancelled or inactive"
      : hold
        ? "SAP review required"
        : redo
          ? "Redesign required"
          : done
            ? "Dispatched"
            : rows.find((r) => r.current).status === 1
              ? "Pending"
              : "Awaiting action";
  return {
    state,
    active,
    due,
    lateDays,
    rows,
    events,
    legacy: !!design && history[0]?.version !== 1,
  };
}
