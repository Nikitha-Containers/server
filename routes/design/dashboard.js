import Design from "../../models/design/designSchema.js";
import Order from "../../models/salesOrder/SO_Schema.js";
import { stages, has } from "../../middlewares/access.js";
import { snapshot } from "../salesOrder/orderPages.js";

const sequence = [...stages.values()];
const columns = new Map(
  [
    "saleorder_no",
    "customer_name",
    "item_description",
    "item_quantity",
    "posting_date",
    "due_date",
  ].map((k) => [k, k]),
);
columns.set("start", "posting_date");
const fields = Object.fromEntries(
  ["unique_id", "item_line_no", ...columns.values()].map((k) => [k, 1]),
);
const active = { status: 1, sap_cancelled: { $ne: true } };
const designing = "design";
const tabs = new Map([
  ["all", 0],
  ["pending", 1],
  ["completed", 2],
]);
const integer = (v) => typeof v === "string" && /^[1-9]\d{0,6}$/.test(v);
export function parsePage(query) {
  const {
    page = "1",
    size = "25",
    status = "all",
    q = "",
    sort = "saleorder_no",
    direction = "desc",
    filters = "[]",
  } = query;
  if (
    !integer(page) ||
    !integer(size) ||
    ![10, 25, 50, 100].includes(+size) ||
    !tabs.has(status) ||
    typeof q !== "string" ||
    q.length > 120 ||
    !columns.has(sort) ||
    !["asc", "desc"].includes(direction) ||
    typeof filters !== "string" ||
    filters.length > 2000
  )
    return null;
  let list;
  try {
    list = JSON.parse(filters);
  } catch {
    return null;
  }
  if (
    !Array.isArray(list) ||
    list.length > columns.size ||
    list.some(
      (f) =>
        !f ||
        !columns.has(f.id) ||
        typeof f.value !== "string" ||
        f.value.length > 120,
    )
  )
    return null;
  return {
    page: +page,
    size: +size,
    status: tabs.get(status),
    q: q.trim(),
    sort: columns.get(sort),
    direction: direction === "asc" ? 1 : -1,
    filters: list
      .map((f) => ({ field: columns.get(f.id), value: f.value.trim() }))
      .filter((f) => f.value),
  };
}

const literal = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function contains(field, value) {
  const regex = literal(value);
  if (field === "customer_name" || field === "item_description")
    return { [field]: { $regex: regex, $options: "i" } };
  const input = {
    $convert: { input: "$" + field, to: "string", onError: "", onNull: "" },
  };
  const match = (expr) => ({
    $expr: { $regexMatch: { input: expr, regex, options: "i" } },
  });
  if (field.endsWith("_date"))
    return {
      $or: [
        match(input),
        match({
          $dateToString: { date: "$" + field, format: "%d-%m-%Y", onNull: "" },
        }),
      ],
    };
  return match(input);
}
function eligibility(key) {
  return key === designing
    ? active
    : { [sequence[sequence.indexOf(key) - 1] + "_status"]: 2 };
}
function conditions(key, p) {
  const parts = [eligibility(key)];
  if (key !== designing && p.status)
    parts.push({ [key + "_status"]: p.status });
  if (p.q) {
    const choices = ["customer_name", "item_description"];
    if (/[0-9]/.test(p.q))
      choices.push("saleorder_no", "item_quantity", "posting_date", "due_date");
    parts.push({ $or: choices.map((f) => contains(f, p.q)) });
  }
  for (const f of p.filters) parts.push(contains(f.field, f.value));
  return parts.length === 1 ? parts[0] : { $and: parts };
}
const model = (key) => (key === designing ? Order : Design);
const reason = (key) =>
  key === "flim_plate" ? "flimplate_pending_reason" : key + "_pending_details";
const joinDesign = [
  {
    $lookup: {
      from: Design.collection.name,
      localField: "unique_id",
      foreignField: "unique_id",
      as: "design",
    },
  },
  {
    $set: {
      design_status: { $arrayElemAt: ["$design.design_status", 0] },
      design_pending_details: {
        $arrayElemAt: ["$design.design_pending_details", 0],
      },
    },
  },
  { $unset: "design" },
];
const run = (key, pipeline) =>
  model(key)
    .aggregate(pipeline)
    .allowDiskUse(true)
    .option({ maxTimeMS: 30000 });
// Stream both sides once instead of issuing one lookup per order for counts and status tabs.
function combineOrders(status, withRows = false) {
  const projected = withRows ? fields : { unique_id: 1 };
  return [
    { $project: { _id: 0, ...projected, active: { $literal: true } } },
    {
      $unionWith: {
        coll: Design.collection.name,
        pipeline: [
          { $match: { design_status: status || { $in: [1, 2] } } },
          {
            $project: {
              _id: 0,
              unique_id: 1,
              design_status: 1,
              ...(withRows ? { design_pending_details: 1 } : {}),
            },
          },
        ],
      },
    },
    { $group: { _id: "$unique_id", row: { $mergeObjects: "$$ROOT" } } },
    {
      $match: {
        "row.active": true,
        ...(status ? { "row.design_status": status } : {}),
      },
    },
    { $replaceWith: "$row" },
  ];
}
async function summary(key) {
  const status = "$" + key + "_status";
  const count = (n) => ({ $sum: { $cond: [{ $eq: [status, n] }, 1, 0] } });
  const [row] = await run(key, [
    { $match: eligibility(key) },
    ...(key === designing ? combineOrders(0) : []),
    {
      $group: {
        _id: null,
        all: { $sum: 1 },
        pending: count(1),
        completed: count(2),
      },
    },
  ]);
  return {
    all: row?.all ?? 0,
    pending: row?.pending ?? 0,
    completed: row?.completed ?? 0,
  };
}
// Cache only nine sets of three totals. Never cache user queries or work details.
const totals = new Map(
  sequence.map((key) => [key, snapshot(() => summary(key), 10000)]),
);
export function invalidateDashboard(key) {
  if (key) totals.get(key)?.reset();
  else for (const cached of totals.values()) cached.reset();
}
export async function dashboardPage(key, p) {
  const started = performance.now();
  const query = conditions(key, p);
  const filtered = Boolean(p.q || p.filters.length);
  const joinBefore = key === designing && p.status !== 0;
  const match = [{ $match: query }];
  const join = joinBefore ? combineOrders(p.status, true) : [];
  const [counts, matched] = await Promise.all([
    totals.get(key)(),
    filtered
      ? run(key, [...match, ...join, { $count: "total" }]).then(
          (rows) => rows[0]?.total ?? 0,
        )
      : null,
  ]);
  const total =
    matched ?? [counts.all, counts.pending, counts.completed][p.status];
  const page = Math.max(1, Math.min(p.page, Math.ceil(total / p.size)));
  const sort =
    p.sort === "saleorder_no"
      ? {
          saleorder_no: p.direction,
          item_line_no: p.direction,
          ...(key === designing ? {} : { unique_id: -p.direction }),
        }
      : {
          [p.sort === "item_quantity" ? "numericQty" : p.sort]: p.direction,
          unique_id: 1,
        };
  const rows = await run(key, [
    ...match,
    ...join,
    ...(p.sort === "item_quantity"
      ? [
          {
            $set: {
              numericQty: {
                $convert: {
                  input: "$item_quantity",
                  to: "double",
                  onError: 0,
                  onNull: 0,
                },
              },
            },
          },
        ]
      : []),
    { $sort: sort },
    { $skip: (page - 1) * p.size },
    { $limit: p.size },
    ...(key === designing && !joinBefore ? joinDesign : []),
    {
      $project: {
        _id: 0,
        ...fields,
        stageStatus: { $ifNull: ["$" + key + "_status", 0] },
        pendingReason: { $ifNull: ["$" + reason(key) + ".pending_reason", ""] },
      },
    },
  ]);
  return {
    rows,
    counts,
    total,
    page,
    size: p.size,
    queryMs: Math.round(performance.now() - started),
  };
}

export async function detail(key, unique_id) {
  if (key === designing) {
    const [salesOrder, design] = await Promise.all([
      Order.findOne({ ...active, unique_id }).lean(),
      Design.findOne({ unique_id }).lean(),
    ]);
    return salesOrder ? { salesOrder, design } : null;
  }
  const design = await Design.findOne({
    ...eligibility(key),
    unique_id,
  }).lean();
  return design ? { design } : null;
}
import { timeline } from "./tracking.js";
export function installDashboard(router) {
  const gate = (req, res, next) => {
    const key = stages.get(req.user.department);
    if (!key || !has(req.user, "Dashboard")) return res.sendStatus(403);
    req.stageKey = key;
    next();
  };
  router.get("/dashboard", gate, async (req, res) => {
    const params = parsePage(req.query);
    if (!params)
      return res.status(400).json({ message: "Invalid dashboard filters." });
    if (req.query.refresh === "1") invalidateDashboard(req.stageKey);
    const result = await dashboardPage(req.stageKey, params);
    res.set("Server-Timing", "orders;dur=" + result.queryMs).json(result);
  });
  router.get("/tracking/:id", gate, async (req, res) => {
    const unique_id = req.params.id;
    if (unique_id.length > 160) return res.sendStatus(400);
    const key = req.stageKey;
    const [order, design] = await Promise.all([
      Order.findOne({ unique_id, ...(key === designing ? active : {}) })
        .select(
          "createdAt status sap_cancelled sap_revision item_quantity due_date +sap_decision +sap_events",
        )
        .lean(),
      Design.findOne({
        unique_id,
        ...(key === designing ? {} : eligibility(key)),
      })
        .select("+workflowEvents +artworkEvents")
        .lean(),
    ]);
    if (key === designing ? !order : !design) return res.sendStatus(404);
    res.set("Cache-Control", "no-store").json(timeline(order, design));
  });
  router.get("/detail/:id", gate, async (req, res) => {
    if (req.params.id.length > 160) return res.sendStatus(400);
    const item = await detail(req.stageKey, req.params.id);
    if (!item)
      return res.status(404).json({
        message: "Order is no longer in this department. Refresh the list.",
      });
    res.json(item);
  });
}
