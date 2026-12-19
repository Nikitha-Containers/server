import Order from "../../models/salesOrder/SO_Schema.js";
import { reviewList } from "./sapReview.js";
import { filter, parameters } from "./orderPages.js";

const hasCode = { $ne: [{ $ifNull: ["$card_code", ""] }, ""] };
const groupKey = {
  $cond: [
    hasCode,
    { $concat: ["C:", "$card_code"] },
    { $concat: ["L:", "$unique_id"] },
  ],
};
const cancel = {
  $or: [{ $eq: ["$status", 0] }, { $eq: ["$sap_cancelled", true] }],
};
const keyOf = (row) =>
  row.card_code ? "C:" + row.card_code : "L:" + row.unique_id;

export async function customers(query, lines = false) {
  const reviewOnly = query.status === "review";
  const params = parameters({
    ...query,
    status: reviewOnly ? "all" : query.status,
  });
  const key = query.key;
  if (!params || (lines && (typeof key !== "string" || !/^[CL]:.+$/.test(key))))
    return null;
  const { q, page, size } = params;
  const { items } = await reviewList();
  const pending = new Set(items.filter((r) => r.pending).map((r) => r.id));
  const conditions =
    filter(params, ["card_code", "item_code", "item_description"]).$and || [];
  if (reviewOnly) conditions.push({ unique_id: { $in: [...pending] } });
  if (lines) {
    conditions.push(
      key.startsWith("C:")
        ? { card_code: key.slice(2) }
        : { unique_id: key.slice(2), card_code: { $in: [null, ""] } },
    );
    const rows = await Order.find({ $and: conditions })
      .sort({ saleorder_no: -1, item_line_no: -1 })
      .skip((page - 1) * 25)
      .limit(25)
      .select(
        "-_id unique_id saleorder_no item_line_no item_code item_description item_quantity posting_date due_date status sap_cancelled",
      )
      .lean();
    return {
      items: rows.map((r) => ({ ...r, pending: pending.has(r.unique_id) })),
    };
  }
  const where = conditions.length ? { $and: conditions } : {};
  // Resolve review flags only for matching lines. Large work and history fields stay in MongoDB.
  const byCustomer = new Map();
  let totalPending = 0;
  if (pending.size) {
    const cursor = Order.find({
      $and: [where, { unique_id: { $in: [...pending] } }],
    })
      .select("card_code unique_id")
      .lean()
      .cursor();
    for await (const row of cursor) {
      const code = keyOf(row);
      const flags = byCustomer.get(code) || {
        pending: 0,
        firstPending: row.unique_id,
      };
      flags.pending++;
      totalPending++;
      byCustomer.set(code, flags);
    }
  }
  const [result] = await Order.aggregate([
    { $match: where },
    {
      $group: {
        _id: groupKey,
        code: { $first: "$card_code" },
        name: { $max: "$customer_name" },
        lines: { $sum: 1 },
        qty: { $sum: "$item_quantity" },
        cancelled: { $sum: { $cond: [cancel, 1, 0] } },
      },
    },
    { $sort: { lines: -1, name: 1, _id: 1 } },
    {
      $facet: {
        data: [{ $skip: (page - 1) * size }, { $limit: size }],
        totals: [
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              lines: { $sum: "$lines" },
              totalQty: { $sum: "$qty" },
            },
          },
        ],
      },
    },
  ]).allowDiskUse(true);
  const {
    count = 0,
    lines: lineCount = 0,
    totalQty = 0,
  } = result.totals[0] || {};
  const latest = await Order.findOne()
    .sort({ sap_sync_time: -1 })
    .select("sap_sync_time")
    .lean();
  return {
    data: result.data.map(({ _id, name, ...rest }) => ({
      key: _id,
      name: name || "Unnamed customer",
      ...rest,
      pending: 0,
      ...byCustomer.get(_id),
    })),
    stats: { lines: lineCount, totalQty, pending: totalPending },
    count,
    page: Math.min(page, Math.max(1, Math.ceil(count / size))),
    filters: { q, status: query.status || "all" },
    lastSync: latest?.sap_sync_time || null,
  };
}
