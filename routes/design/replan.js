// Change a plan after Planning completed it, and keep the times when machines
// do not run. These changes do not touch the workflow version: a team that has
// the order open must still be able to save its work.
import Design from "../../models/design/designSchema.js";
import MachineInfo from "../../models/machine/machineSchema.js";
import Stop from "../../models/machine/stopSchema.js";
import { has } from "../../middlewares/access.js";
import { io } from "../../application.js";
import {
  closedOrders,
  exactTime,
  factoryNow,
  invalidatePlans,
  machineLoad,
  minutes,
  planEvent,
  stamp,
  stopsAfter,
  taken,
  teams,
  validBooking,
} from "./planning.js";
import { invalidateDashboard } from "./dashboard.js";

const kinds = Object.entries(teams);
const field = (kind) => `planning_work_details.${kind}_machine_plan.bookings`;
const planner = (req, res, next) =>
  req.user.department === "Planning" && has(req.user, "Dashboard")
    ? next()
    : res.sendStatus(403);
const viewer = (req, res, next) =>
  req.user.department === "Planning" &&
  (has(req.user, "Dashboard") || has(req.user, "Machine Calendar"))
    ? next()
    : res.sendStatus(403);
const text = (v, max) =>
  typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null;

// The planned orders that still have work on a machine from yesterday on.
async function openOrders() {
  const now = factoryNow();
  const from = stamp(now - 1440);
  const rows = await Design.find({
    planning_status: 2,
    $or: kinds.map(([kind, team]) => ({
      [team + "_status"]: { $ne: 2 },
      [field(kind)]: { $elemMatch: { shift_to_dt: { $gt: from } } },
    })),
  })
    .select(
      "unique_id saleorder_no item_line_no customer_name due_date components planning_work_details planVersion " +
        kinds
          .map(([, t]) => `${t}_status ${t}_started_at ${t}_log ${t}_order`)
          .join(" "),
    )
    .lean();
  const closed = await closedOrders(rows.map((r) => r.unique_id));
  return {
    now: stamp(now),
    stops: await stopsAfter(from),
    orders: rows
      .filter((r) => !closed.has(r.unique_id))
      .map((r) => ({
        id: r.unique_id,
        so: r.saleorder_no,
        line: r.item_line_no,
        customer: r.customer_name,
        due: r.due_date,
        planVersion: r.planVersion ?? 0,
        schedule: r.planning_work_details?.schedule || {},
        components: Object.fromEntries(
          Object.entries(r.components || {})
            .filter(([, c]) => c && c.selected !== false)
            .map(([n, c]) => [
              n,
              {
                sheets: c.sheets,
                coating: c.coating,
                printingColor: c.printingColor,
                varnish: c.varnish,
              },
            ]),
        ),
        stages: Object.fromEntries(
          kinds.map(([kind, team]) => [
            kind,
            {
              done: r[team + "_status"] === 2,
              started: Boolean(r[team + "_started_at"]),
              log: r[team + "_log"] || [],
              order: r[team + "_order"],
              bookings:
                r.planning_work_details?.[kind + "_machine_plan"]?.bookings ||
                [],
            },
          ]),
        ),
      })),
  };
}

// Check the new bookings of one or more orders together. They can use each
// other's old places, but not each other's new ones.
async function check(changes, stop) {
  if (
    !Array.isArray(changes) ||
    changes.length > 300 ||
    new Set(changes.map((c) => c?.unique_id)).size !== changes.length
  )
    return { error: "Check the orders." };
  const ids = changes.map((c) => c?.unique_id);
  if (!ids.every((id) => text(id, 160))) return { error: "Check the orders." };
  const designs = new Map(
    (await Design.find({ unique_id: { $in: ids } }).lean()).map((d) => [
      d.unique_id,
      d,
    ]),
  );
  const closed = await closedOrders(ids);
  const load = await machineLoad(ids);
  if (stop) load.stops.push(stop);
  const ready = [];
  const kept = [];
  for (const change of changes) {
    const d = designs.get(change.unique_id);
    const so = "SO " + (d?.saleorder_no ?? "");
    if (
      !d ||
      closed.has(d.unique_id) ||
      d.planning_status !== 2 ||
      (d.planVersion ?? 0) !== change.planVersion
    )
      return {
        status: 409,
        error: `${so} was changed by someone else. Open it again.`,
      };
    const plans = Object.entries(change.plans || {});
    if (!plans.length) return { error: "Nothing has changed." };
    for (const [kind, list] of plans) {
      const team = Object.hasOwn(teams, kind) && teams[kind];
      const old =
        d.planning_work_details?.[kind + "_machine_plan"]?.bookings || [];
      if (
        !team ||
        !Array.isArray(list) ||
        !list.length ||
        list.length > 500 ||
        !list.every((b) => validBooking(b, d.components))
      )
        return { error: `${so}: check the ${kind} plan.` };
      if (d[team + "_status"] === 2)
        return { status: 409, error: `${so}: ${kind} is already finished.` };
      // Running work can wait for its machine, but it cannot change machine.
      if (
        d[team + "_started_at"] &&
        list.some((b) => b.machine !== old[0]?.machine)
      )
        return { status: 409, error: `${so}: ${kind} has already started.` };
    }
    for (const [kind, team] of kinds)
      if (!change.plans[kind] && d[team + "_status"] !== 2)
        for (const b of d.planning_work_details?.[kind + "_machine_plan"]
          ?.bookings || [])
          if (b.exact)
            kept.push({
              id: d.unique_id,
              so: d.saleorder_no,
              machine: b.machine,
              from: b.shift_from_dt,
              to: b.shift_to_dt,
            });
    ready.push({ change, design: d });
  }
  load.blocks.push(...kept);
  for (const { change, design } of ready) {
    const list = Object.values(change.plans).flat();
    const error = taken(list, load);
    if (error) return { status: 409, error };
    load.blocks.push(
      ...list.map((b) => ({
        id: design.unique_id,
        so: design.saleorder_no,
        machine: b.machine,
        from: b.shift_from_dt,
        to: b.shift_to_dt,
      })),
    );
  }
  return { ready };
}

async function store(user, ready, reason) {
  const failed = [];
  for (const { change, design } of ready) {
    const work = { ...design.planning_work_details };
    const set = {};
    const guard = {};
    for (const [kind, bookings] of Object.entries(change.plans)) {
      work[kind + "_machine_plan"] = { bookings };
      set[`planning_work_details.${kind}_machine_plan`] = { bookings };
      guard[teams[kind] + "_status"] = { $ne: 2 };
      if (!design[teams[kind] + "_started_at"])
        guard[teams[kind] + "_started_at"] = null;
    }
    const event = planEvent(user, work, reason);
    const result = await Design.updateOne(
      {
        _id: design._id,
        planning_status: 2,
        planVersion: change.planVersion || { $in: [null, 0] },
        ...guard,
      },
      {
        $set: set,
        $inc: { planVersion: 1 },
        $push: { planEvents: { $each: [event], $slice: -50 } },
      },
      // The last change of the workflow stays as it is. See the top.
      { timestamps: false },
    );
    if (!result.modifiedCount) failed.push(design.saleorder_no);
  }
  return failed;
}
function changed() {
  invalidatePlans();
  invalidateDashboard();
  io.emit("design:updated");
}

export function installReplan(router) {
  router.get("/machine-stops", viewer, async (req, res) =>
    res.json(await openOrders()),
  );
  // Save a stop together with the new times of the orders in its way.
  router.post("/machine-stops", planner, async (req, res) => {
    const { stop, changes = [] } = req.body || {};
    const bad = (message, status = 400) => res.status(status).json({ message });
    if (!stop && !changes.length) return bad("Nothing has changed.");
    let entry = null;
    if (stop) {
      const machine = text(stop.machine, 200);
      if (
        !machine ||
        !["Breakdown", "Service", "Holiday"].includes(stop.reason) ||
        !exactTime.test(stop.from) ||
        !exactTime.test(stop.to) ||
        !(minutes(stop.from) < minutes(stop.to))
      )
        return bad("Check the machine and the times.");
      if (minutes(stop.to) <= factoryNow())
        return bad("This time has already passed.");
      if (minutes(stop.to) - minutes(stop.from) > 370 * 1440)
        return bad("A stop can be one year at most.");
      if (
        machine !== "*" &&
        !(await MachineInfo.exists({ machine_name: machine }))
      )
        return bad("This machine is no longer in Machine config.");
      entry = {
        machine,
        from: stop.from,
        to: stop.to,
        reason: stop.reason,
        employee: req.user.empID,
        name: req.user.empName,
      };
    }
    const { ready, error, status } = await check(changes, entry);
    if (error) return bad(error, status);
    if (entry) await Stop.create(entry);
    const failed = await store(
      req.user,
      ready,
      entry?.reason || "Machine stop",
    );
    changed();
    res.status(201).json({ moved: ready.length - failed.length, failed });
  });
  router.delete("/machine-stops/:id", planner, async (req, res) => {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.sendStatus(400);
    await Stop.deleteOne({ _id: req.params.id });
    io.emit("design:updated");
    res.json({ success: true });
  });
  router.post("/replan", planner, async (req, res) => {
    const reason = text(req.body?.reason, 300);
    if (!reason)
      return res.status(400).json({ message: "Choose why the plan changes." });
    const { ready, error, status } = await check([req.body]);
    if (error) return res.status(status || 400).json({ message: error });
    const failed = await store(req.user, ready, reason);
    if (failed.length)
      return res.status(409).json({
        message: "This order was changed by someone else. Open it again.",
      });
    changed();
    res.json({ success: true });
  });
}
