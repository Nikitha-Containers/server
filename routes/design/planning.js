import Design from "../../models/design/designSchema.js";
import Order from "../../models/salesOrder/SO_Schema.js";
import Stop from "../../models/machine/stopSchema.js";
import { hasWork } from "./processes.js";
import { snapshot } from "../salesOrder/orderPages.js";
import { has } from "../../middlewares/access.js";

const sections = ["coating", "printing", "varnish"].map(
  (x) => "$planning_work_details." + x + "_machine_plan.bookings",
);
const bookings = {
  $concatArrays: sections.map((path) => ({
    $cond: [{ $isArray: path }, path, []],
  })),
};
const run = (pipeline) =>
  Design.aggregate(pipeline).allowDiskUse(true).option({ maxTimeMS: 30000 });
const summary = snapshot(async () => {
  const [counts] = await run([
    { $match: { planning_status: 2 } },
    { $project: { saleorder_no: 1, b: bookings } },
    { $unwind: "$b" },
    {
      $facet: {
        orders: [{ $group: { _id: "$saleorder_no" } }, { $count: "n" }],
        machines: [{ $group: { _id: "$b.machine" } }, { $count: "n" }],
        shifts: [{ $count: "n" }],
      },
    },
  ]);
  return Object.fromEntries(
    ["orders", "machines", "shifts"].map((k) => [k, counts?.[k]?.[0]?.n ?? 0]),
  );
}, 15000);
export const invalidatePlans = summary.reset;

export function validRange(from, to) {
  const valid = (v) =>
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString().slice(0, 10) === v;
  return (
    valid(from) &&
    valid(to) &&
    from < to &&
    Date.parse(to) - Date.parse(from) <= 370 * 86400000
  );
}
export async function calendar(from, to) {
  const start = from + "T00:00:00",
    end = to + "T00:00:00";
  const projection = {
    _id: 0,
    unique_id: 1,
    customer_name: 1,
    saleorder_no: 1,
    planning_status: 1,
  };
  for (const section of sections) {
    const field = section.slice(1);
    // Stored shift times are local ISO strings. Include shifts crossing midnight.
    projection[field] = {
      $filter: {
        input: { $cond: [{ $isArray: section }, section, []] },
        as: "b",
        cond: {
          $and: [
            { $lt: ["$$b.shift_from_dt", end] },
            {
              $or: [
                { $gt: ["$$b.shift_to_dt", start] },
                { $gte: ["$$b.shift_from_dt", start] },
              ],
            },
          ],
        },
      },
    };
  }
  const [stats, designs] = await Promise.all([
    summary(),
    run([
      { $match: { planning_status: 2 } },
      { $project: projection },
      {
        $match: {
          $or: sections.map((path) => ({
            [path.slice(1) + ".0"]: { $exists: true },
          })),
        },
      },
    ]),
  ]);
  return { stats, designs };
}

// Bookings are kept in factory time without a zone, "2026-12-31T09:00:00".
export const minutes = (v) => Date.parse(v + "Z") / 60000;
export const stamp = (m) => new Date(m * 60000).toISOString().slice(0, 19);
export const exactTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/;
export const teams = { coating: "coating", printing: "printingteam", varnish: "varnish" };

// When each machine is taken from yesterday on, by the other planned orders.
// Finished work and cancelled orders no longer hold a machine.
export const factoryNow = () => Math.floor(Date.now() / 60000 + 330); // India
export const stopsAfter = (time) =>
  Stop.find({ to: { $gt: time } })
    .sort({ from: 1 })
    .select("machine from to reason name")
    .lean();
// Cancelled orders do not hold a machine.
export async function closedOrders(ids) {
  return new Set(
    await Order.find({
      unique_id: { $in: ids },
      $or: [{ status: { $ne: 1 } }, { sap_cancelled: true }],
    }).distinct("unique_id"),
  );
}
export async function machineLoad(exclude) {
  const now = factoryNow();
  const from = stamp(now - 1440);
  const rows = await run([
    {
      $match: { planning_status: 2, unique_id: { $nin: [].concat(exclude) } },
    },
    {
      $project: {
        _id: 0,
        unique_id: 1,
        saleorder_no: 1,
        item_line_no: 1,
        customer_name: 1,
        b: {
          $concatArrays: Object.entries(teams).map(([kind, team]) => {
            const path = `$planning_work_details.${kind}_machine_plan.bookings`;
            return {
              $cond: [
                {
                  $and: [
                    { $isArray: path },
                    { $ne: ["$" + team + "_status", 2] },
                  ],
                },
                path,
                [],
              ],
            };
          }),
        },
      },
    },
    { $unwind: "$b" },
    {
      $match: {
        "b.machine": { $type: "string" },
        "b.shift_from_dt": { $type: "string" },
        "b.shift_to_dt": { $type: "string", $gt: from },
      },
    },
  ]);
  const [closed, stops] = await Promise.all([
    closedOrders([...new Set(rows.map((r) => r.unique_id))]),
    stopsAfter(from),
  ]);
  const blocks = [];
  const packed = new Map();
  rows.sort((a, b) => (a.b.shift_from_dt < b.b.shift_from_dt ? -1 : 1));
  for (const { unique_id, b, ...order } of rows) {
    if (closed.has(unique_id)) continue;
    let start = minutes(b.shift_from_dt);
    let end = minutes(b.shift_to_dt);
    if (!(start < end)) continue;
    // Older plans have a shift and hours but no clock time. Put them one after
    // the other from the start of the shift.
    if (!b.exact) {
      const key = b.machine + "/" + b.shift_from_dt;
      const at = packed.get(key) ?? start;
      const hours = Number(b.allocated_hours ?? 8);
      if (!(hours > 0)) continue;
      start = at;
      end = at + Math.ceil(hours * 60);
      packed.set(key, end);
    }
    const last = blocks.findLast((x) => x.machine === b.machine);
    if (last?.id === unique_id && start <= last.to)
      last.to = Math.max(last.to, end);
    else
      blocks.push({
        id: unique_id,
        so: order.saleorder_no,
        line: order.item_line_no,
        customer: order.customer_name,
        machine: b.machine,
        from: start,
        to: end,
        exact: Boolean(b.exact),
      });
  }
  return {
    now: stamp(now),
    stops,
    blocks: blocks.map((x) => ({ ...x, from: stamp(x.from), to: stamp(x.to) })),
  };
}

export const validBooking = (b, components) =>
  typeof b?.machine === "string" &&
  Boolean(b.machine) &&
  Object.hasOwn(components || {}, b.component) &&
  typeof b.process === "string" &&
  exactTime.test(b.shift_from_dt) &&
  exactTime.test(b.shift_to_dt) &&
  minutes(b.shift_from_dt) < minutes(b.shift_to_dt);
// Whether another order or a stop has the machine at one of these times.
export function taken(list, { blocks, stops }) {
  for (const b of list) {
    const during = (x) => x.from < b.shift_to_dt && x.to > b.shift_from_dt;
    const stop = stops.find(
      (x) => (x.machine === "*" || x.machine === b.machine) && during(x),
    );
    if (stop)
      return `${b.machine} is stopped at this time (${stop.reason}). Check the times again.`;
    const hit = blocks.find((x) => x.machine === b.machine && during(x));
    if (hit)
      return `${b.machine} was just booked for SO ${hit.so}. Check the times again.`;
  }
  return null;
}
// Check a completed plan again, because another order can take the machine
// while this one is open.
export async function planError(patch, existing) {
  if (Number(patch.planning_status) !== 2) return null;
  const work = patch.planning_work_details || {};
  const components = Object.values(existing?.components || {}).filter(
    (c) => c && c.selected !== false,
  );
  const all = [];
  for (const [kind, team] of Object.entries(teams)) {
    const list = work[kind + "_machine_plan"]?.bookings ?? [];
    if (
      !Array.isArray(list) ||
      !list.every((b) => validBooking(b, existing?.components))
    )
      return "Check the " + kind + " plan.";
    if (!list.length && components.some((c) => hasWork(c, team)))
      return "Plan a machine for " + kind + ".";
    all.push(...list);
  }
  return all.length ? taken(all, await machineLoad(existing.unique_id)) : null;
}
// One line of the plan history: who planned it, why, and when it finishes.
export const planEvent = (user, work, reason = "") => ({
  at: new Date(),
  employee: user.empID,
  name: user.empName,
  reason,
  finish:
    Object.keys(teams)
      .flatMap((kind) => work?.[kind + "_machine_plan"]?.bookings || [])
      .map((b) => b.shift_to_dt)
      .sort()
      .at(-1) || "",
});
export function installPlanning(router) {
  router.get("/machine-load", async (req, res) => {
    if (req.user.department !== "Planning" || !has(req.user, "Dashboard"))
      return res.sendStatus(403);
    const { exclude } = req.query;
    if (typeof exclude !== "string" || !exclude.trim() || exclude.length > 160)
      return res.sendStatus(400);
    res.json(await machineLoad(exclude));
  });
  router.get("/calendar", async (req, res) => {
    if (
      req.user.department !== "Planning" ||
      !has(req.user, "Machine Calendar")
    )
      return res.sendStatus(403);
    const { from, to } = req.query;
    if (!validRange(from, to)) return res.sendStatus(400);
    res.json(await calendar(from, to));
  });
}
