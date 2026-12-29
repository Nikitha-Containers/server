import { artworkView } from "../design/artworkView.js";
import Order from "../../models/salesOrder/SO_Schema.js";
import Design from "../../models/design/designSchema.js";
import Employee from "../../models/employee/employeeSchema.js";
import { stages, rules } from "../../middlewares/access.js";
import { timeline } from "../design/tracking.js";
import { snapshot, parameters } from "./orderPages.js";
import { designProjection, review, reviewGeneration } from "./sapReview.js";

const day = 86400000,
  offset = 19800000;
const names = [...stages.keys()]
  .map((x) => (x === "Flim Plate" ? "Film Plate" : x))
  .concat("Dispatched");
const keys = [...stages.values()];
const views = [
  "customers",
  "active",
  "today",
  "changes",
  "review",
  "overdue",
  "cancel",
  "week",
];
const millis = (x) => (x ? new Date(x).getTime() : NaN);
// Cache only the list projection. Never use this cache to authorize a decision or update.
const load = snapshot(async () => {
  const [orders, designs] = await Promise.all([
    Order.find()
      .select(
        "-_id unique_id card_code customer_name saleorder_no item_line_no posting_date due_date item_code item_description item_quantity createdAt sap_sync_time sap_changed_at status sap_cancelled sap_revision +sap_decision",
      )
      .lean(),
    Design.aggregate([
      {
        $project: {
          ...designProjection,
          ...Object.fromEntries(keys.map((k) => [k + "_status", 1])),
        },
      },
    ]),
  ]);
  const byId = new Map(designs.map((d) => [d.unique_id, d]));
  const rows = orders.map((o) => summarize(o, byId.get(o.unique_id)));
  const groups = new Map();
  for (const r of rows) {
    const id = r.card_code ? "C:" + r.card_code : "L:" + r.unique_id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(r);
  }
  return { rows, groups };
});
let generation = 0;
export function summarize(o, d) {
  const { pending, decision, mismatch, phase } = review(o, d);
  const redo =
    decision === "REVISE" &&
    mismatch &&
    phase === "Design" &&
    o.status === 1 &&
    !o.sap_cancelled;
  const i = redo ? 0 : keys.findIndex((k) => Number(d?.[k + "_status"]) !== 2);
  const closed = o.status === 0 || !!o.sap_cancelled;
  const {
    sap_revision,
    sap_decision,
    source_path,
    sap_events,
    _id,
    __v,
    ...row
  } = o;
  // Older imports used a write timestamp immediately before the insert timestamp.
  const changed =
    o.sap_changed_at ??
    (o.createdAt && millis(o.sap_sync_time) > millis(o.createdAt)
      ? o.sap_sync_time
      : null);
  return {
    ...row,
    sap_changed_at: changed,
    pending,
    closed,
    done: i === -1,
    stage: closed ? "Cancelled" : names[i === -1 ? keys.length : i],
    state: closed
      ? "Cancelled"
      : pending
        ? "Review required"
        : redo
          ? "Redesign"
          : i === -1
            ? "Dispatched"
            : Number(d?.[keys[i] + "_status"]) === 1
              ? "Pending"
              : i === 0
                ? "Not started"
                : "In progress",
  };
}
export function board(rows, query, now = Date.now()) {
  const {
    view = "customers",
    stage = "",
    key,
    flat = "0",
    status = "all",
  } = query;
  const args = parameters({
    ...query,
    status: status === "review" ? "all" : status,
  });
  if (
    !args ||
    !views.includes(view) ||
    !["0", "1"].includes(flat) ||
    !["", ...names, "Cancelled"].includes(stage) ||
    (key !== undefined && (typeof key !== "string" || !key))
  )
    return null;
  const { q, size } = args,
    term = q.toLowerCase(),
    start = Math.floor((now + offset) / day) * day - offset;
  const today = (t) => millis(t) >= start && millis(t) < start + day;
  const counts = Object.fromEntries(views.map((v) => [v, 0]));
  const groups = new Map(),
    selected = [],
    orders = new Set();
  let totalQty = 0,
    lastSync = null;
  for (const row of rows) {
    const due = millis(row.due_date),
      open = !row.closed && !row.done;
    const flags = {
      customers: true,
      active: !row.closed,
      today: today(row.createdAt),
      changes: today(row.sap_changed_at),
      review: row.pending,
      overdue: open && due < start,
      week: open && due >= start && due < start + 7 * day,
      cancel: row.closed,
    };
    for (const k of views) if (flags[k]) counts[k]++;
    if (row.sap_sync_time > lastSync) lastSync = row.sap_sync_time;
    if (
      !flags[view] ||
      (status !== "all" && !flags[status]) ||
      (stage && row.stage !== stage)
    )
      continue;
    const id = row.card_code ? "C:" + row.card_code : "L:" + row.unique_id;
    if (key && id !== key) continue;
    if (
      term &&
      ![
        row.saleorder_no,
        row.unique_id,
        row.customer_name,
        row.card_code,
        row.item_description,
        row.item_code,
      ].some((x) =>
        String(x ?? "")
          .toLowerCase()
          .includes(term),
      )
    )
      continue;
    const g = groups.get(id) || {
      key: id,
      name: row.customer_name || "Unnamed customer",
      code: row.card_code,
      qty: 0,
      lines: 0,
      cancelled: 0,
      pending: 0,
      completed: 0,
      late: 0,
      orders: new Set(),
    };
    g.lines++;
    g.qty += Number(row.item_quantity || 0);
    g.cancelled += Number(row.closed);
    g.completed += Number(row.done && !row.closed);
    g.late += Number(flags.overdue);
    if (row.pending) {
      g.pending++;
      g.firstPending ??= row.unique_id;
    }
    g.orders.add(row.saleorder_no);
    groups.set(id, g);
    orders.add(row.saleorder_no);
    totalQty += Number(row.item_quantity || 0);
    selected.push({ ...row, late: flags.overdue });
  }
  const sort = (a, b) =>
    (view === "today"
      ? millis(b.createdAt) - millis(a.createdAt)
      : view === "changes"
        ? millis(b.sap_changed_at) - millis(a.sap_changed_at)
        : ["week", "overdue"].includes(view)
          ? millis(a.due_date) - millis(b.due_date)
          : 0) ||
    b.saleorder_no - a.saleorder_no ||
    a.item_line_no - b.item_line_no;
  const list =
    key || flat === "1"
      ? selected.sort(sort)
      : Array.from(groups.values(), (g) => ({
          ...g,
          orders: g.orders.size,
        })).sort(
          (a, b) =>
            b.lines - a.lines ||
            String(a.name).localeCompare(b.name) ||
            a.key.localeCompare(b.key),
        );
  const count = list.length,
    page = Math.min(args.page, Math.max(1, Math.ceil(count / size)));
  return {
    page,
    count,
    data: list.slice((page - 1) * size, page * size),
    stats: { ...counts, lines: selected.length, totalQty, orders: orders.size },
    lastSync,
    filters: { view, stage, q, status },
    stages: names,
  };
}

export function detail(o, d, user) {
  const t = timeline(o, d);
  const full = rules.design(user, "GET");
  const { sap_decision, sap_revision, source_path, _id, __v, ...line } = o;
  const { pending, closed, done, stage, state } = summarize(o, d);
  const data = {
    ...line,
    artwork: artworkView(o, d, user),
    summary: { pending, closed, done, stage, state },
    timeline: full
      ? t
      : {
          ...t,
          events: [],
          rows: t.rows.map(({ name, status, current }) => ({
            name,
            status,
            current,
          })),
        },
  };
  if (!full || !d) return data;
  const work = Object.fromEntries(
    keys.slice(3).map((k) => [k, d[k + "_work_details"] || {}]),
  );
  return {
    ...data,
    design: {
      machine: d.machine,
      quantity: d.item_quantity,
      components: d.components,
      work,
      updatedAt: d.updatedAt,
      file_name: d.file_name,
      file_ext: d.file_ext,
      art_work: d.art_work,
    },
  };
}
export function installBoard(router, protect, authorize) {
  router.get("/board", protect, authorize, async (req, res) => {
    if (generation !== reviewGeneration) {
      generation = reviewGeneration;
      load.reset();
    }
    const { rows, groups } = await load();
    const result = board(
      req.query.key ? groups.get(req.query.key) || [] : rows,
      req.query,
    );
    if (!result)
      return res.status(400).json({ message: "Invalid order filters" });
    res.set("Cache-Control", "no-store").json(result);
  });
  router.get("/order/:number", protect, authorize, async (req, res) => {
    const number = Number(req.params.number);
    if (!/^\d+$/.test(req.params.number) || !Number.isSafeInteger(number))
      return res.status(400).json({ message: "Invalid SO number" });
    const lines = await Order.find({ saleorder_no: number })
      .select("+sap_events +sap_decision")
      .sort({ item_line_no: 1 })
      .lean();
    if (!lines.length)
      return res.status(404).json({ message: "Sales order not found" });
    const designs = await Design.find({
      unique_id: { $in: lines.map((o) => o.unique_id) },
    })
      .select("+workflowEvents +artworkEvents")
      .lean();
    const map = new Map(designs.map((d) => [d.unique_id, d]));
    const canReadWork = rules.design(req.user, "GET");
    // Work details store employee IDs. Send their names with the order.
    const ids = new Set();
    if (canReadWork)
      for (const d of designs)
        for (const k of ["coating", "printingteam", "varnish"]) {
          const work = d[k + "_work_details"] || {};
          for (const id of [
            work.instructor_name,
            ...Object.values(work.operator_map || {}),
          ])
            if (typeof id === "string" && id) ids.add(id);
        }
    const people = ids.size
      ? await Employee.find({ emp_id: { $in: [...ids] } })
          .select("emp_id name")
          .lean()
      : [];
    res
      .set("Cache-Control", "no-store")
      .json({
        canReadWork,
        people: Object.fromEntries(people.map((p) => [p.emp_id, p.name])),
        canReadFiles: rules.files(req.user),
        lines: lines.map((o) => detail(o, map.get(o.unique_id), req.user)),
      });
  });
}
