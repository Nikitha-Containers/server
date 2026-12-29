import Design from "../../models/design/designSchema.js";
import Order from "../../models/salesOrder/SO_Schema.js";
import { stages, has } from "../../middlewares/access.js";
import { artworkInUse } from "./artworkFile.js";
import { artworkState, sapFolder } from "./artworkFolder.js";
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
  ["new", -1],
  ["late", -2],
]);
// New is no status, or 0. Late is anything not completed that is past its date.
const wanted = (status) =>
  status === -1 ? { $nin: [1, 2] } : status === -2 ? { $ne: 2 } : status;
const DAY = 86400000,
  INDIA = 19800000;
const today = () =>
  new Date(Math.floor((Date.now() + INDIA) / DAY) * DAY - INDIA);
const overdue = () => ({ due_date: { $lt: today(), $type: "date" } });
// More filters, on top of the status.
const unnamed = (field) => ({
  $or: [{ [field]: { $in: [null, "NULL"] } }, { [field]: /^\s*$/ }],
});
const extras = {
  late: overdue,
  week: () => ({
    due_date: { $gte: today(), $lt: new Date(+today() + 7 * DAY) },
  }),
  noart: () => ({
    $and: [
      { "artwork_upload.file": { $in: [null, ""] } },
      { plain_or_printed: { $not: /^\s*plain\s*$/i } },
      { $or: [unnamed("file_name"), unnamed("file_ext")] },
    ],
  }),
};
// After Designing the artwork is on the design. Whether the tin is plain is
// only on the sales order.
const noartLater = () => ({
  $and: [
    { "artworkUpload.file": { $in: [null, ""] } },
    { $or: [unnamed("file_name"), unnamed("file_ext")] },
  ],
});
const notPlain = [
  {
    $lookup: {
      from: Order.collection.name,
      localField: "unique_id",
      foreignField: "unique_id",
      pipeline: [{ $project: { _id: 0, plain_or_printed: 1 } }],
      as: "order",
    },
  },
  { $match: { "order.plain_or_printed": { $not: /^\s*plain\s*$/i } } },
  { $unset: "order" },
];
// Completed work is never late, so the date filters leave it out.
const joined = (p) =>
  p.status === 0 && ["late", "week"].includes(p.extra) ? -2 : p.status;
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
    extra = "",
  } = query;
  if (
    !integer(page) ||
    !integer(size) ||
    ![10, 25, 50, 100].includes(+size) ||
    !tabs.has(status) ||
    (extra !== "" && !Object.hasOwn(extras, extra)) ||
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
    extra,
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
    parts.push({ [key + "_status"]: wanted(p.status) });
  if (p.status === -2) parts.push(overdue());
  if (p.extra)
    parts.push(
      p.extra === "noart" && key !== designing
        ? noartLater()
        : extras[p.extra](),
    );
  if (key !== designing && !p.status && joined(p))
    parts.push({ [key + "_status"]: wanted(joined(p)) });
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
// What follows the match when the filter needs the other collection too.
const joins = (key, p, withRows) =>
  key !== designing
    ? p.extra === "noart"
      ? notPlain
      : []
    : joined(p) !== 0
      ? combineOrders(joined(p), withRows)
      : [];
// Stream both sides once instead of issuing one lookup per order for counts and status tabs.
function combineOrders(status, withRows = false) {
  const projected = withRows ? fields : { unique_id: 1, due_date: 1 };
  return [
    { $project: { _id: 0, ...projected, active: { $literal: true } } },
    {
      $unionWith: {
        coll: Design.collection.name,
        pipeline: [
          { $match: { design_status: status > 0 ? status : { $in: [1, 2] } } },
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
        ...(status ? { "row.design_status": wanted(status) } : {}),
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
        late: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: [{ $type: "$due_date" }, "date"] },
                  { $lt: ["$due_date", today()] },
                  { $ne: [status, 2] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ]);
  return {
    all: row?.all ?? 0,
    pending: row?.pending ?? 0,
    completed: row?.completed ?? 0,
    late: row?.late ?? 0,
    new: (row?.all ?? 0) - (row?.pending ?? 0) - (row?.completed ?? 0),
  };
}
// Cache only nine sets of three totals. Never cache user queries or work details.
const totals = new Map(
  sequence.map((key) => [key, snapshot(() => summary(key), 10000)]),
);
export function invalidateDashboard(key) {
  if (key) totals.get(key)?.reset();
  else for (const cached of totals.values()) cached.reset();
  for (const [name, views] of moreTotals)
    if (!key || key === name)
      for (const cached of views.values()) cached.reset();
}
// How many orders each extra filter would show in the open views.
const countMore = async (key, status) => {
  const found = await Promise.all(
    Object.keys(extras).map(async (extra) => {
      const p = { status, extra, q: "", filters: [] };
      const [row] = await run(key, [
        { $match: conditions(key, p) },
        ...joins(key, p),
        { $count: "n" },
      ]);
      return [extra, row?.n ?? 0];
    }),
  );
  return Object.fromEntries(found);
};
const moreTotals = new Map(
  sequence.map((key) => [
    key,
    new Map(
      [0, 1, -1].map((status) => [
        status,
        snapshot(() => countMore(key, status), 10000),
      ]),
    ),
  ]),
);
// Every list shows which orders of this page still wait for artwork.
async function addArtwork(rows) {
  const unique_id = { $in: rows.map((r) => r.unique_id) };
  const [orders, designs, names] = await Promise.all([
    Order.find({ unique_id })
      .select(
        "-_id unique_id file_name file_ext artwork_upload plain_or_printed shape_of_tin",
      )
      .lean(),
    Design.find({ unique_id, design_status: 2 })
      .select("-_id unique_id design_status file_name file_ext artworkUpload")
      .lean(),
    sapFolder(),
  ]);
  const order = new Map(orders.map((o) => [o.unique_id, o]));
  const design = new Map(designs.map((d) => [d.unique_id, d]));
  for (const r of rows) {
    const o = order.get(r.unique_id);
    r.shape = o?.shape_of_tin || "";
    const art = artworkInUse(o, design.get(r.unique_id));
    r.artwork = artworkState(art, o, names);
    if (r.artwork === "ready")
      r.art = { key: art.key, name: art.name, src: art.src };
  }
}
export async function dashboardPage(key, p) {
  const started = performance.now();
  const query = conditions(key, p);
  const filtered = Boolean(p.q || p.filters.length || p.extra);
  const joinBefore = key === designing && joined(p) !== 0;
  const match = [{ $match: query }];
  const join = joins(key, p, true);
  const [counts, more, matched] = await Promise.all([
    totals.get(key)(),
    moreTotals.get(key).get(p.status)?.(),
    filtered
      ? run(key, [...match, ...join, { $count: "total" }]).then(
          (rows) => rows[0]?.total ?? 0,
        )
      : null,
  ]);
  const total =
    matched ??
    (p.status < 0
      ? counts[p.status === -2 ? "late" : "new"]
      : [counts.all, counts.pending, counts.completed][p.status]);
  const page = Math.max(1, Math.min(p.page, Math.ceil(total / p.size)));
  const sort =
    p.sort === "saleorder_no"
      ? {
          saleorder_no: p.direction,
          item_line_no: p.direction,
          ...(key === designing ? {} : { unique_id: -p.direction }),
        }
      : {
          // Orders without a due date come after the dated ones.
          ...(p.sort === "due_date" && { undated: 1 }),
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
    ...(p.sort === "due_date"
      ? [
          {
            $set: {
              undated: { $cond: [{ $ifNull: ["$due_date", false] }, 0, 1] },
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
  await addArtwork(rows);
  return {
    rows,
    counts,
    ...(more && { more }),
    total,
    page,
    size: p.size,
    queryMs: Math.round(performance.now() - started),
  };
}

// The New order that follows this one by due date, or the first one.
export async function nextOrder(key, unique_id) {
  const [current, rows] = await Promise.all([
    model(key).findOne({ unique_id }).select("due_date").lean(),
    run(key, [
      { $match: conditions(key, { status: -1, filters: [] }) },
      ...(key === designing ? combineOrders(-1) : []),
      { $match: { unique_id: { $ne: unique_id } } },
      { $project: { _id: 0, unique_id: 1, due_date: 1 } },
    ]),
  ]);
  const order = (a, b) =>
    (a.due_date ? +a.due_date : Infinity) -
      (b.due_date ? +b.due_date : Infinity) ||
    (a.unique_id < b.unique_id ? -1 : 1);
  // Infinity - Infinity is NaN, so two undated orders compare by their ID.
  rows.sort(order);
  const here = { unique_id, due_date: current?.due_date };
  const next = rows.find((r) => order(r, here) > 0) || rows[0];
  return next ? next.unique_id : null;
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
