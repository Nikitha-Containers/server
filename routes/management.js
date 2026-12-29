import Order from "../models/salesOrder/SO_Schema.js";
import Design from "../models/design/designSchema.js";
import Machine from "../models/machine/machineSchema.js";
import { stages } from "../middlewares/access.js";
import { review } from "./salesOrder/sapReview.js";

const DAY = 86400000,
  offset = 19800000;
const date = (n) => new Date(n).toISOString().slice(0, 10);
const today = () => date(Date.now() + offset);
export function period(mode = "week", anchor = today()) {
  if (
    !["day", "week", "month"].includes(mode) ||
    typeof anchor !== "string" ||
    !/^20\d\d-\d\d-\d\d$/.test(anchor)
  )
    return null;
  const d = Date.parse(anchor);
  if (!Number.isFinite(d) || date(d) !== anchor) return null;
  const dt = new Date(d);
  const start =
    mode === "day"
      ? d
      : mode === "week"
        ? d - ((dt.getUTCDay() + 6) % 7) * DAY
        : Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), 1);
  const end =
    mode === "month"
      ? Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 1)
      : start + (mode === "week" ? 7 : 1) * DAY;
  return {
    from: date(start),
    through: date(end - DAY),
    start: new Date(start - offset),
    end: new Date(end - offset),
    days: (end - start) / DAY,
  };
}
const processes = ["coating", "printing", "varnish"];
const keys = [...stages.values()];
const project = Object.fromEntries(keys.map((k) => [k + "_status", 1]));
// Project the reporting fields before grouping. Each side has a unique index on unique_id.
function records(range) {
  const bookings = processes.map((type) => {
    const path = "$planning_work_details." + type + "_machine_plan.bookings";
    return {
      $filter: {
        input: { $cond: [{ $isArray: path }, path, []] },
        as: "b",
        cond: {
          $and: [
            { $gte: ["$$b.shift_from_dt", range.from] },
            { $lt: ["$$b.shift_from_dt", date(+range.end + offset)] },
          ],
        },
      },
    };
  });
  return Order.aggregate([
    { $match: { status: 1, sap_cancelled: { $ne: true } } },
    {
      $project: {
        _id: 0,
        unique_id: 1,
        order: {
          saleorder_no: "$saleorder_no",
          item_line_no: "$item_line_no",
          customer_name: "$customer_name",
          due_date: "$due_date",
          item_quantity: "$item_quantity",
          status: "$status",
          sap_revision: "$sap_revision",
          sap_decision: "$sap_decision",
        },
      },
    },
    {
      $unionWith: {
        coll: Design.collection.name,
        pipeline: [
          {
            $project: {
              _id: 0,
              unique_id: 1,
              ...project,
              item_quantity: 1,
              ...Object.fromEntries(
                [
                  "planning",
                  "coating",
                  "printingteam",
                  "varnish",
                  "fabrication",
                  "dispatch",
                ].map((k) => {
                  const field = k + "_work_details";
                  return [
                    field,
                    {
                      $cond: [
                        {
                          $gt: [
                            {
                              $size: {
                                $objectToArray: {
                                  $cond: [
                                    { $eq: [{ $type: "$" + field }, "object"] },
                                    "$" + field,
                                    {},
                                  ],
                                },
                              },
                            },
                            0,
                          ],
                        },
                        { present: true },
                        {},
                      ],
                    },
                  ];
                }),
              ),
              events: {
                $filter: {
                  input: { $ifNull: ["$workflowEvents", []] },
                  as: "e",
                  cond: {
                    $and: [
                      { $gte: ["$$e.at", range.start] },
                      { $lt: ["$$e.at", range.end] },
                    ],
                  },
                },
              },
              bookings: {
                $cond: [
                  { $eq: ["$planning_status", 2] },
                  { $concatArrays: bookings },
                  [],
                ],
              },
              hasDesign: { $literal: true },
            },
          },
        ],
      },
    },
    { $group: { _id: "$unique_id", line: { $mergeObjects: "$$ROOT" } } },
    { $match: { "line.order": { $exists: true } } },
    { $replaceWith: "$line" },
  ])
    .allowDiskUse(true)
    .option({ maxTimeMS: 60000 })
    .cursor({ batchSize: 1000 });
}
export async function summarize(lines, configured, range, asOf = today()) {
  const departments = Array.from(stages, ([name, key]) => ({
    name: name === "Flim Plate" ? "Film Plate" : name,
    key,
    open: 0,
    pending: 0,
    late: 0,
    completed: 0,
  }));
  const employees = new Map(),
    machines = new Map(),
    delays = [];
  const machine = (name) => {
    if (!machines.has(name))
      machines.set(name, { name, hours: 0, slots: new Set() });
    return machines.get(name);
  };
  for (const m of configured) machine(m.machine_name);
  const totals = {
    lines: 0,
    open: 0,
    dispatched: 0,
    pending: 0,
    late: 0,
    holds: 0,
    completed: 0,
    dispatches: 0,
  };
  for await (const d of lines) {
    const o = d.order;
    totals.lines++;
    const decision = d.hasDesign ? review(o, d) : null;
    const redo =
      decision?.decision === "REVISE" &&
      decision.mismatch &&
      decision.phase === "Design";
    const stage = redo
      ? departments[0]
      : departments.find((s) => d[s.key + "_status"] !== 2);
    if (stage) {
      totals.open++;
      stage.open++;
      const pending = d[stage.key + "_status"] === 1;
      if (pending) {
        totals.pending++;
        stage.pending++;
      }
      if (decision?.pending) totals.holds++;
      const due = o.due_date && date(+new Date(o.due_date) + offset);
      if (due && due < asOf) {
        stage.late++;
        totals.late++;
        delays.push({
          so: o.saleorder_no,
          line: o.item_line_no,
          customer: o.customer_name,
          stage: stage.name,
          due,
          days: (Date.parse(asOf) - Date.parse(due)) / DAY,
          state: decision?.pending
            ? "SAP review"
            : redo
              ? "Redesign"
              : pending
                ? "Pending"
                : "Waiting",
        });
      }
    } else totals.dispatched++;
    for (const e of d.events || []) {
      const dep = departments.find((s) => s.key === e.key);
      // Nobody worked on a department that was not needed.
      if (!dep || e.skipped || ![1, 2].includes(e.status)) continue;
      if (e.status === 2) {
        dep.completed++;
        totals.completed++;
        if (e.key === "dispatch") totals.dispatches++;
      }
      const id = e.employee || "Unrecorded";
      if (!employees.has(id))
        employees.set(id, {
          id,
          name: e.name,
          lines: new Set(),
          completed: 0,
          pending: 0,
        });
      const person = employees.get(id);
      person.lines.add(d.unique_id);
      person[e.status === 2 ? "completed" : "pending"]++;
    }
    for (const b of d.bookings || []) {
      if (!b.machine || !b.shift || !b.shift_from_dt) continue;
      const hours = Number(
        b.allocated_hours ?? (b.shift === "General" ? 9 : 8),
      );
      if (!(hours > 0 && Number.isFinite(hours))) continue;
      const m = machine(b.machine);
      m.hours += hours;
      m.slots.add(b.shift_from_dt.slice(0, 10) + "/" + b.shift);
    }
  }
  delays.sort((a, b) => b.days - a.days || a.so - b.so || a.line - b.line);
  return {
    asOf,
    generated: new Date(),
    from: range.from,
    through: range.through,
    totals,
    departments,
    delays,
    employees: Array.from(employees.values(), (v) => ({
      ...v,
      lines: v.lines.size,
    })).sort((a, b) => b.completed - a.completed || a.id.localeCompare(b.id)),
    capacity: 24 * range.days,
    machines: Array.from(machines.values(), (m) => ({
      name: m.name,
      hours: +m.hours.toFixed(2),
      shifts: m.slots.size,
      percent: +((100 * m.hours) / (24 * range.days)).toFixed(1),
    })).sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name)),
  };
}
let cache;
export async function management(req, res) {
  const { mode, anchor, page = "1", fresh } = req.query;
  const range = period(mode, anchor);
  if (
    !range ||
    typeof page !== "string" ||
    !/^\d{1,7}$/.test(page) ||
    +page < 1
  )
    return res.status(400).json({ message: "Invalid report dates or page." });
  const asOf = today(),
    key = asOf + "/" + range.from + "/" + range.through;
  if (cache?.key !== key || Date.now() > cache.until || fresh === "1") {
    const promise = Machine.find()
      .select("machine_name")
      .lean()
      .then((ms) => summarize(records(range), ms, range, asOf));
    cache = { key, promise, until: Date.now() + 30000 };
    promise.catch(() => {
      if (cache?.promise === promise) cache = null;
    });
  }
  const { delays, ...summary } = await cache.promise;
  const current = Math.min(+page, Math.max(1, Math.ceil(delays.length / 20)));
  res
    .set("Cache-Control", "no-store")
    .json({
      ...summary,
      page: current,
      delays: delays.slice((current - 1) * 20, current * 20),
    });
}
