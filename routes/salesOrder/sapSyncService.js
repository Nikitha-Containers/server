import { auditUpdate, cancellation } from "./sapReview.js";
import { setTimeout as wait } from "node:timers/promises";

export class SyncError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

export function canSync(user) {
  return (
    user?.status === 1 &&
    ["Planning", "Designing"].includes(user.department) &&
    (user.sidemenus || "")
      .split(",")
      .some((key) => key.trim() === "Sync With SO")
  );
}

export function indiaDay(now) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(now)
    .replaceAll("-", "");
}

function normalizeSapDateTime(value) {
  if (!value || value === "NULL") return null;
  const day = String(value).split(/[ T]/)[0];
  const date = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(+date) || indiaDay(date) !== day.replaceAll("-", "")) {
    throw new SyncError("Invalid SAP order date");
  }
  return date;
}

const clean = (value) => (value === "NULL" ? null : value);

export function parseOrders(data) {
  if (
    String(data?.status).toLowerCase() !== "true" ||
    !Array.isArray(data.Data)
  ) {
    throw new SyncError("SAP did not return a confirmed result");
  }
  const seen = new Set();
  // A successful response with no orders is a normal quiet day, not a failure.
  const rows = data.Data.flatMap((part) => {
    if (part && (part.JSONRESULT === null || part.JSONRESULT === "")) return [];
    let items;
    try {
      items = JSON.parse(part?.JSONRESULT);
    } catch {
      throw new SyncError("Malformed SAP response");
    }
    if (!Array.isArray(items)) throw new SyncError("Invalid SAP order list");
    return items;
  });
  return rows.map((rec, index) => {
    const numeric = (v) =>
      (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) &&
      Number.isFinite(Number(v));
    const validId = (v) =>
      numeric(v) && Number.isSafeInteger(Number(v)) && Number(v) >= 0;
    if (
      !validId(rec?.DocNum) ||
      !validId(rec.LineNum) ||
      !validId(rec.DocEntry) ||
      !rec.DocDate ||
      rec.DocDate === "NULL" ||
      !String(rec.ItemCode ?? "").trim() ||
      rec.ItemCode === "NULL" ||
      ![rec.Quantity, rec.Price, rec.LineTotal].every(numeric)
    ) {
      throw new SyncError(
        "Invalid SAP order at row " +
          (index + 1) +
          " (SO " +
          (rec?.DocNum ?? "?") +
          ", line " +
          (rec?.LineNum ?? "?") +
          ")",
      );
    }
    const saleorder_no = Number(rec.DocNum);
    const item_line_no = Number(rec.LineNum);
    const key = saleorder_no + "_" + item_line_no;
    if (seen.has(key)) throw new SyncError("Duplicate SAP line " + key);
    seen.add(key);
    let sap_cancelled;
    try {
      sap_cancelled = cancellation(rec);
    } catch {
      throw new SyncError("Invalid SAP cancellation flag for " + key);
    }
    return {
      sap_cancelled,
      unique_id: `SO_${saleorder_no}_${item_line_no}`,
      account_code: rec?.AcctCode,
      carton_printing: rec?.["CARTON PRINTING"],
      card_code: rec.CardCode,
      customer_name: rec?.CardName,
      delivery: rec?.DELIVERY,
      doc_currency: rec?.DocCur,
      posting_date: normalizeSapDateTime(rec?.DocDate),
      due_date: normalizeSapDateTime(rec?.DocDueDate),
      saleorder_no: saleorder_no,
      doc_entry: rec?.DocEntry,
      doc_rate: rec?.DocRate,
      file_ext: clean(rec?.FileExt),
      file_name: clean(rec?.FileName),
      film_develop_cost: rec?.["Film Develop Cost"],
      freight_charges_pm: rec?.["Freight CHARGES PM"],
      freight_charges_rm: rec?.["Freight CHARGES RM"],
      hsn_entry: rec?.HsnEntry,
      inside_coat: rec?.["INSIDE COAT/LAQUER"],
      insurance: rec?.Insurance,
      interest: rec?.Interest,
      item_code: rec?.ItemCode,
      item_description: rec?.ItemDescription,
      item_line_no: item_line_no,
      item_line_total: rec?.LineTotal,
      thickness: rec?.["MATERIAL THICKNESS"]
        ? String(rec["MATERIAL THICKNESS"]).replace(/mm/i, "").trim()
        : null,
      customer_ref_no: rec?.NumAtCard,
      outside_lid_or_bottom: rec?.["OUTSIDE LID/BOTTOM"],
      other_freight: rec?.["Other Freight"],
      packing_mode: rec?.["PACKING MODE"],
      plain_or_printed: rec?.["PLAIN/PRINTED"],
      packing_and_forward: rec?.["Packing & Forwarding"],
      bill_code: rec?.PayToCode,
      item_price: rec?.Price,
      quantity_validity: rec?.["QUOTATION VALIDITY"],
      item_quantity: rec?.Quantity,
      shape_of_tin: rec?.["SHAPE OF TIN"],
      spl_instruction: rec?.["SPL INSTRUCTION"],
      sales_employee: rec?.SalesEmployee,
      series: rec?.Series,
      ship_to_code: rec?.ShipToCode,
      tolerance: rec?.TOLERANCE,
      typeof_material: rec?.["TYPE OF MATERIAL"],
      item_tax_code: rec?.TaxCode,
      tax_date: normalizeSapDateTime(rec?.TaxDate),
      telephone: rec?.TelePhone === "NULL" ? null : rec?.TelePhone,
      tool_and_diecost: rec?.["Tool And Die Cost"],
      total_expense: rec?.["Total Expense"],
      window: rec?.WINDOW,
      item_warehouse_code: rec?.WarehouseCode,
      source_path: clean(rec?.srcPath),
    };
  });
}

// The SAP API returns orders only when FromDate and ToDate are the same day.
async function fetchOrders(http, url, day, sleep) {
  if (!/^https?:\/\//i.test(url || ""))
    throw new SyncError("Configure SAP_SO_URL on the server", 503);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await http.get(url, {
        params: { FromDate: day, ToDate: day },
        timeout: 30000,
      });
      return response.data;
    } catch (error) {
      const status = error.response?.status;
      const transient =
        [408, 429, 500, 502, 503, 504].includes(status) ||
        [
          "ECONNABORTED",
          "ETIMEDOUT",
          "ECONNRESET",
          "ECONNREFUSED",
          "EAI_AGAIN",
        ].includes(error.code);
      if (!transient || attempt >= 2)
        throw Object.assign(
          new SyncError("SAP request failed. Please retry later."),
          { unreachable: true },
        );
      await sleep(1000 * 2 ** attempt);
    }
  }
}

export function createSync({ http, model, notify, sleep = wait }) {
  let running = false;
  return async function run(
    url,
    now = new Date(),
    day = indiaDay(now),
    guard = async () => {},
    timings = {},
  ) {
    if (running) throw new SyncError("SAP sync is already running", 409);
    running = true;
    try {
      const started = performance.now();
      let payload;
      try {
        payload = await fetchOrders(http, url, day, sleep);
      } finally {
        timings.sapMs = Math.round(performance.now() - started);
      }
      const parsedAt = performance.now();
      const rows = parseOrders(payload);
      timings.parseMs = Math.round(performance.now() - parsedAt);
      timings.readMs = 0;
      timings.writeMs = 0;
      const result = {
        received: rows.length,
        inserted: 0,
        updated: 0,
        unchanged: 0,
      };
      const writes = [];
      const batchSize = 500;
      // Validate all rows and detect document conflicts before starting any writes.
      for (let offset = 0; offset < rows.length; offset += batchSize) {
        const batch = rows.slice(offset, offset + batchSize);
        const readAt = performance.now();
        const existing = await model
          .find({ unique_id: { $in: batch.map((r) => r.unique_id) } })
          .lean();
        timings.readMs += Math.round(performance.now() - readAt);
        const byId = new Map(existing.map((row) => [row.unique_id, row]));
        for (const row of batch) {
          const old = byId.get(row.unique_id);
          // Cast only SAP-owned fields. Never reset local status or timestamps from defaults.
          const fields = Object.fromEntries(
            Object.entries(row).filter(([, v]) => v !== undefined),
          );
          const doc = { ...fields, ...model.castObject(fields) };
          if (old?.doc_entry != null && old.doc_entry !== doc.doc_entry) {
            throw new SyncError(
              "Conflicting SAP document for " + row.unique_id,
            );
          }
          if (
            old &&
            Object.entries(doc).every(([key, value]) =>
              value instanceof Date
                ? old[key]?.valueOf() === +value
                : old[key] === value,
            )
          ) {
            result.unchanged++;
            continue;
          }
          const update = {
            $set: { ...doc, sap_sync_time: new Date() },
            $setOnInsert: { status: 1 },
          };
          if (old) update.$set.sap_changed_at = update.$set.sap_sync_time;
          auditUpdate(old, doc, update);
          writes.push({
            updateOne: {
              filter: { unique_id: row.unique_id },
              update,
              upsert: true,
            },
          });
        }
      }
      if (writes.length) {
        const ids =
          writes.length <= 200
            ? writes.map((w) => w.updateOne.filter.unique_id)
            : null;
        try {
          for (let offset = 0; offset < writes.length; offset += batchSize) {
            await guard();
            const writeAt = performance.now();
            const batch = writes.slice(offset, offset + batchSize);
            const written = await model.bulkWrite(batch);
            timings.writeMs += Math.round(performance.now() - writeAt);
            result.inserted += written.upsertedCount;
            result.updated += written.matchedCount;
            if (written.matchedCount + written.upsertedCount !== batch.length)
              throw new Error("Incomplete SAP writes");
          }
        } finally {
          // A partially applied bulk write must invalidate cached data too.
          notify(ids);
        }
      }
      return result;
    } finally {
      running = false;
    }
  };
}
