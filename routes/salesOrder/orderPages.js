import Order from "../../models/salesOrder/SO_Schema.js";

// Share simultaneous loads, expire quickly for changes written by other workers.
export function snapshot(load, ttl = 15000) {
  let current;
  function get() {
    if (!current || current.until <= Date.now()) {
      const entry = { until: Infinity };
      current = entry;
      entry.value = Promise.resolve()
        .then(load)
        .then((value) => {
          entry.until = Date.now() + ttl;
          return value;
        })
        .catch((error) => {
          if (current === entry) current = null;
          throw error;
        });
    }
    return current.value;
  }
  get.reset = () => {
    current = null;
  };
  return get;
}

const cancelled = { $or: [{ status: 0 }, { sap_cancelled: true }] };
const counts = snapshot(async () => {
  const [stats] = await Order.aggregate([
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        totalQty: { $sum: "$item_quantity" },
        cancelled: {
          $sum: {
            $cond: [
              {
                $or: [
                  { $eq: ["$status", 0] },
                  { $eq: ["$sap_cancelled", true] },
                ],
              },
              1,
              0,
            ],
          },
        },
        lastSync: { $max: "$sap_sync_time" },
      },
    },
  ]);
  const {
    total = 0,
    totalQty = 0,
    cancelled = 0,
    lastSync = null,
  } = stats || {};
  return {
    stats: { total, totalQty, cancelled, active: total - cancelled },
    lastSync,
  };
});
export const invalidateOrders = counts.reset;

export function parameters(input) {
  const { q = "", status = "all" } = input;
  const page = Number(input.page ?? 1),
    size = Number(input.size ?? 25);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000 ||
    ![10, 25, 50, 100].includes(size) ||
    !["all", "active", "cancel"].includes(status) ||
    typeof q !== "string" ||
    q.length > 120
  )
    return null;
  return { page, size, status, q: q.trim() };
}

export function filter({ status, q }, extra = []) {
  const terms = [];
  if (status === "active") terms.push({ $nor: cancelled.$or });
  if (status === "cancel") terms.push(cancelled);
  if (q) {
    const literal = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const choices = ["customer_name", ...extra].map((field) => ({
      [field]: { $regex: literal, $options: "i" },
    }));
    if (/^\d+$/.test(q))
      choices.push({
        $expr: {
          $regexMatch: {
            input: { $toString: { $ifNull: ["$saleorder_no", ""] } },
            regex: literal,
          },
        },
      });
    terms.push({ $or: choices });
  }
  return terms.length ? { $and: terms } : {};
}

export async function orderPage(params) {
  const started = performance.now();
  const { q, status, size } = params;
  const where = filter(params);
  const [summary, matched] = await Promise.all([
    counts(),
    q ? Order.countDocuments(where) : null,
  ]);
  const count =
    matched ??
    summary.stats[
      status === "all" ? "total" : status === "cancel" ? "cancelled" : "active"
    ];
  const page = Math.min(params.page, Math.max(1, Math.ceil(count / size)));
  const data = await Order.find(where)
    .sort({ saleorder_no: -1, item_line_no: -1 })
    .skip((page - 1) * size)
    .limit(size)
    .select(
      "-_id unique_id saleorder_no item_line_no posting_date customer_name item_description item_quantity due_date status sap_cancelled",
    )
    .lean();
  return {
    ...summary,
    count,
    page,
    size,
    data,
    queryMs: Math.round(performance.now() - started),
  };
}
