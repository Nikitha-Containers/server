import Design from "../../models/design/designSchema.js";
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
export async function capacity(exclude) {
  const grouped = await run([
    { $match: { planning_status: 2, unique_id: { $ne: exclude } } },
    { $project: { _id: 0, b: bookings } },
    { $unwind: "$b" },
    {
      $match: {
        "b.shift_from_dt": { $type: "string" },
        "b.machine": { $type: "string" },
        "b.shift": { $type: "string" },
      },
    },
    {
      $group: {
        _id: {
          machine: "$b.machine",
          date: { $substrBytes: ["$b.shift_from_dt", 0, 10] },
          shift: "$b.shift",
        },
        usedHours: {
          $sum: {
            $convert: {
              input: "$b.allocated_hours",
              to: "double",
              onNull: { $cond: [{ $eq: ["$b.shift", "General"] }, 9, 8] },
              onError: 9,
            },
          },
        },
      },
    },
  ]);
  return Object.fromEntries(
    grouped.map(({ _id: b, usedHours }) => [
      b.machine + "_" + b.date + "_" + b.shift,
      { usedHours },
    ]),
  );
}
export function installPlanning(router) {
  router.get("/capacity", async (req, res) => {
    if (req.user.department !== "Planning" || !has(req.user, "Dashboard"))
      return res.sendStatus(403);
    const { exclude } = req.query;
    if (typeof exclude !== "string" || !exclude.trim() || exclude.length > 160)
      return res.sendStatus(400);
    res.json({ shifts: await capacity(exclude) });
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
