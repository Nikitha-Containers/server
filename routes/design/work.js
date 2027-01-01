// What the teams at the machines do: every click is saved with the time of the
// server, so that a closed browser or a new shift loses nothing.
import Design from "../../models/design/designSchema.js";
import Order from "../../models/salesOrder/SO_Schema.js";
import MachineInfo from "../../models/machine/machineSchema.js";
import { has, stages } from "../../middlewares/access.js";
import { io } from "../../application.js";
import { guardSave } from "../salesOrder/sapReview.js";
import {
  closedOrders,
  factoryNow,
  stamp,
  stopsAfter,
  teams,
} from "./planning.js";
import { hasWork } from "./processes.js";
import { busy, clickError, passes, replay, stepKey } from "./workLog.js";

const DAY = 1440;
const order = ["planning", ...Object.values(teams)];
const kindOf = Object.fromEntries(
  Object.entries(teams).map(([k, t]) => [t, k]),
);
const reasons = [
  "Plate damage",
  "Breakdown",
  "No sheets",
  "Colour change",
  "Break",
  "Shift over",
  "Other",
];
const text = (v, max) =>
  typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null;
const whole = (v) => Number.isSafeInteger(v) && v >= 0 && v < 1e9;
// Two colours in one run are one step: "Lid/Cyan - 1 + Magenta - 1".
function processesOf(step, known) {
  if (typeof step !== "string") return null;
  if (known.has(step)) return [step];
  const at = step.indexOf("/");
  const keys = step
    .slice(at + 1)
    .split(" + ")
    .map((p) => stepKey(step.slice(0, at), p));
  return keys.every((k) => known.has(k)) ? keys : null;
}
const knownOf = (design, team) =>
  new Set(
    Object.entries(design.components || {})
      .filter(([, c]) => c?.selected !== false)
      .flatMap(([name, c]) => passes[team](c).map((p) => stepKey(name, p))),
  );
const bookings = (team) =>
  `planning_work_details.${kindOf[team]}_machine_plan.bookings`;

function member(req, res, next) {
  const team = stages.get(req.user.department);
  if (!Object.hasOwn(kindOf, team) || !has(req.user, "Dashboard"))
    return res.sendStatus(403);
  req.team = team;
  next();
}
const shared =
  "unique_id saleorder_no item_line_no customer_name item_description item_quantity due_date components planning_work_details workflowVersion";
// The sheets that a team gets come from the teams before it.
const fields = (team) =>
  `${order
    .slice(1, order.indexOf(team))
    .map((t) => t + "_work_details")
    .join(
      " ",
    )} ${shared} ${team}_status ${team}_log ${team}_order ${team}_moves ${team}_work_details ${team}_pending_details`;
const context = async () => ({
  at: Date.now(),
  stops: await stopsAfter(stamp(factoryNow() - DAY)),
});

export function installWork(router) {
  // The orders of the machines: a week back, a week ahead, and what is running.
  router.get("/work", member, async (req, res) => {
    const { team } = req;
    const now = factoryNow();
    const today = now - (now % DAY);
    const log = team + "_log";
    const [rows, machines, rest] = await Promise.all([
      Design.find({
        [order[order.indexOf(team) - 1] + "_status"]: 2,
        [bookings(team) + ".0"]: { $exists: true },
        $or: [
          {
            [team + "_status"]: { $ne: 2 },
            $or: [
              { [log + ".0"]: { $exists: true } },
              {
                [bookings(team)]: {
                  $elemMatch: {
                    shift_from_dt: {
                      $gte: stamp(today - 7 * DAY),
                      $lt: stamp(today + 8 * DAY),
                    },
                  },
                },
              },
            ],
          },
          {
            [team + "_status"]: 2,
            updatedAt: { $gte: new Date((today - 330) * 60000) },
            [log + ".0"]: { $exists: true },
          },
        ],
      })
        .select(fields(team))
        .limit(300)
        .lean(),
      MachineInfo.find({ machine_type: kindOf[team] })
        .sort({ machine_name: 1 })
        .select("machine_name")
        .lean(),
      context(),
    ]);
    const closed = await closedOrders(rows.map((r) => r.unique_id));
    res.json({
      ...rest,
      machines: machines.map((m) => m.machine_name),
      orders: rows.filter((r) => !closed.has(r.unique_id)),
    });
  });
  router.get("/work/order/:id", member, async (req, res) => {
    if (req.params.id.length > 160) return res.sendStatus(400);
    const row = await Design.findOne({ unique_id: req.params.id })
      .select(fields(req.team))
      .lean();
    if (!row) return res.sendStatus(404);
    res.json({ ...(await context()), order: row });
  });
  // Orders that a team before is working on now and that come here next.
  router.get("/work/coming", async (req, res) => {
    const team = stages.get(req.user.department);
    const at = [...order, "fabrication"].indexOf(team);
    if (at < 1 || !has(req.user, "Dashboard")) return res.sendStatus(403);
    const works = (r, t) =>
      Object.values(r.components || {}).some(
        (c) => c?.selected !== false && hasWork(c, t),
      );
    const before = order.slice(1, at);
    const found = await Promise.all(
      before.map(async (from, i) => {
        const rows = await Design.find({
          planning_status: 2,
          [from + "_status"]: { $ne: 2 },
          [from + "_log.0"]: { $exists: true },
        })
          .select(fields(from))
          .limit(100)
          .lean();
        // Departments between without work are skipped.
        return rows
          .filter(
            (r) =>
              !before.slice(i + 1).some((t) => works(r, t)) &&
              (team === "fabrication" || works(r, team)),
          )
          .map((r) => ({ ...r, from }));
      }),
    );
    const rows = found.flat();
    const closed = await closedOrders(rows.map((r) => r.unique_id));
    res.json({
      ...(await context()),
      orders: rows.filter((r) => !closed.has(r.unique_id)),
    });
  });

  // The team drags the steps that wait into another order.
  router.post("/work/order", member, async (req, res) => {
    const { team } = req;
    const log = team + "_log";
    const bad = (message, status = 409) => res.status(status).json({ message });
    const { order: wanted, count } = req.body || {};
    const id = text(req.body?.unique_id, 160);
    if (!id || !whole(count) || !Array.isArray(wanted) || wanted.length > 500)
      return bad("Reload the page.", 400);
    const design = await Design.findOne({ unique_id: id }).lean();
    if (!design || design[team + "_status"] === 2)
      return bad("This order is already finished.");
    const events = design[log] || [];
    if (events.length !== count)
      return bad("Someone else already changed this. Look at the steps again.");
    const known = knownOf(design, team);
    const all = wanted.flatMap((k) => processesOf(k, known) || [null]);
    if (
      all.includes(null) ||
      new Set(all).size !== all.length ||
      all.length !== known.size
    )
      return bad("Reload the page. The steps have changed.");
    const result = await Design.updateOne(
      {
        _id: design._id,
        [team + "_status"]: { $ne: 2 },
        [`${log}.${count}`]: { $exists: false },
      },
      {
        $set: { [team + "_order"]: wanted },
        $push: {
          [team + "_moves"]: {
            $each: [
              {
                at: new Date(),
                step: wanted.includes(req.body.step) ? req.body.step : "",
                operator: text(req.body.operator, 60) || "",
                user: req.user.empID,
                name: req.user.empName,
              },
            ],
            $slice: -50,
          },
        },
      },
      { timestamps: false },
    );
    if (!result.matchedCount)
      return bad("Someone else already changed this. Look at the steps again.");
    io.emit("design:updated");
    res.json({ success: true });
  });

  router.post("/work", member, async (req, res) => {
    const { team } = req;
    const log = team + "_log";
    const bad = (message, status = 409) => res.status(status).json({ message });
    const { unique_id, action, step, count } = req.body || {};
    const id = text(unique_id, 160);
    if (!id || !whole(count) || count > 2000)
      return bad("Reload the page.", 400);
    const design = await Design.findOne({ unique_id: id }).lean();
    if (!design || design[order[order.indexOf(team) - 1] + "_status"] !== 2)
      return bad("This order is not in your department any more.");
    if (design[team + "_status"] === 2)
      return bad("This order is already finished.");
    const events = design[log] || [];
    if (events.length !== count)
      return bad("Someone else already changed this. Look at the steps again.");
    // Nobody else may have clicked in between.
    const filter = {
      _id: design._id,
      [team + "_status"]: { $ne: 2 },
      [`${log}.${count}`]: { $exists: false },
      ...(count && { [`${log}.${count - 1}`]: { $exists: true } }),
    };
    let update;
    if (action === "undo") {
      const last = events.at(-1);
      if (!last) return bad("There is nothing to undo.");
      if (Date.now() - new Date(last.at) > 15 * 60000)
        return bad("A click can be undone for 15 minutes only.");
      update = {
        $pop: { [log]: 1 },
        ...(count === 1 && { $unset: { [team + "_started_at"]: 1 } }),
      };
    } else {
      const parts = processesOf(step, knownOf(design, team));
      if (!parts) return bad("This step is not part of the order.", 400);
      const wrong = clickError(events, action, step);
      if (wrong) return bad(wrong);
      const { reason, good, rejected } = req.body;
      if (action === "stop" && !reasons.includes(reason))
        return bad("Choose why it stops.", 400);
      if (action === "count" && !(whole(good) && whole(rejected)))
        return bad("Enter the good and rejected sheets.", 400);
      const operator = text(req.body.operator, 60);
      const instructor = text(req.body.instructor, 60);
      if (!operator || !instructor)
        return bad("Choose the operator and the instructor.", 400);
      const machine =
        design.planning_work_details?.[
          kindOf[team] + "_machine_plan"
        ]?.bookings?.find((b) => stepKey(b.component, b.process) === parts[0])
          ?.machine ?? "";
      if (["wash", "run", "go"].includes(action)) {
        const sale = await Order.findOne({ unique_id: id })
          .select("+sap_decision")
          .lean();
        if (!sale || sale.status !== 1)
          return bad("This sales order is cancelled. Do not start it.");
        const hold = guardSave(sale, design, {});
        if (hold) return bad(hold);
        if (machine) {
          const others = await Design.find({
            _id: { $ne: design._id },
            [team + "_status"]: { $ne: 2 },
            [log + ".machine"]: machine,
          })
            .select(`saleorder_no unique_id ${log}`)
            .lean();
          const other = others.find((o) =>
            Object.values(replay(o[log])).some(
              (s) => s.machine === machine && busy(s) && s.status !== "count",
            ),
          );
          if (other)
            return bad(
              `SO ${other.saleorder_no} is still running on ${machine}. Finish or stop it first.`,
            );
        }
      }
      const event = {
        at: new Date(),
        action,
        step,
        machine,
        operator,
        instructor,
        user: req.user.empID,
        ...(action === "stop" && { reason }),
        ...(action === "count" && { good, rejected }),
      };
      update = {
        $push: { [log]: event },
        ...(!design[team + "_started_at"] && {
          $set: { [team + "_started_at"]: event.at },
        }),
      };
    }
    // The workflow version stays: this is not a new stage of the order.
    const result = await Design.updateOne(filter, update, {
      timestamps: false,
    });
    if (!result.modifiedCount)
      return bad("Someone else already changed this. Look at the steps again.");
    io.emit("design:updated");
    res.json({ success: true });
  });
}
