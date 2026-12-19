import { randomUUID } from "node:crypto";
import { indiaDay, SyncError } from "./sapSyncService.js";

const key = "sales-orders";
const leaseMs = 180000;
const iso = (day) => day.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
const shift = (day, amount) =>
  new Date(Date.parse(day + "T00:00:00Z") + amount * 86400000)
    .toISOString()
    .slice(0, 10);
export const todayIST = (now) => iso(indiaDay(now));

export function manualDates(body, today) {
  if (
    body === undefined ||
    (body && body.constructor === Object && !Object.keys(body).length)
  )
    return { from: today, to: today };
  const { from, to } = body || {};
  const valid = (day) =>
    typeof day === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) &&
    shift(day, 0) === day;
  if (
    !valid(from) ||
    !valid(to) ||
    from > to ||
    to > today ||
    Date.parse(to) - Date.parse(from) >= 31 * 86400000
  )
    throw new SyncError(
      "Choose a valid date range of 1–31 days ending today or earlier",
      400,
    );
  return { from, to };
}

export function autoDates(nextDay, today) {
  const yesterday = shift(today, -1);
  const from = nextDay && nextDay < yesterday ? nextDay : yesterday;
  const limit = shift(from, 6);
  return { from, to: limit < today ? limit : today };
}

export function coordinator(db, run) {
  const state = db.collection("sap_sync_state");
  const logs = db.collection("sap_sync_logs");
  const busy = () => new SyncError("SAP sync is already running", 409);
  async function init() {
    await logs.createIndex({ startedAt: -1, _id: -1 });
    await logs.createIndex({ status: 1, finishedAt: -1 });
  }
  async function execute({
    automatic = false,
    body,
    actor = "SYSTEM",
    now = new Date(),
  } = {}) {
    const today = todayIST(now);
    const requested = automatic ? null : manualDates(body, today);
    const owner = randomUUID();
    const slot = Math.floor(+now / 900000);
    const startedAt = new Date();
    let lock;
    try {
      lock = await state.findOneAndUpdate(
        {
          _id: key,
          $or: [
            { expiresAt: { $lte: startedAt } },
            { expiresAt: { $exists: false } },
          ],
        },
        { $set: { owner, expiresAt: new Date(+startedAt + leaseMs) } },
        { upsert: true, returnDocument: "after", includeResultMetadata: false },
      );
    } catch (err) {
      if (err.code === 11000) throw busy();
      throw err;
    }
    const active = () => ({ _id: key, owner, expiresAt: { $gt: new Date() } });
    async function renew(changes = {}) {
      const res = await state.updateOne(active(), {
        $set: {
          ...changes,
          expiresAt: new Date(Date.now() + leaseMs),
        },
      });
      if (!res.matchedCount)
        throw new SyncError("SAP sync lock expired. Retry this range.", 409);
    }
    const timings = {};
    const timer = setInterval(
      () => renew().catch((e) => console.warn("SAP lease renewal", e.name)),
      30000,
    );
    timer.unref();
    try {
      await logs.updateMany(
        { status: "RUNNING", _id: { $ne: owner } },
        {
          $set: {
            status: "FAILED",
            finishedAt: new Date(),
            message: "Interrupted. Verify this date range.",
          },
        },
      );
      if (automatic && lock.lastSlot === slot) return { skipped: true };
      const range = requested || autoDates(lock.nextDay, today);
      // Keep the earliest outstanding date even if the first request fails for several days.
      if (automatic) await renew({ nextDay: range.from });
      await logs.insertOne({
        _id: owner,
        trigger: automatic ? "AUTO" : "MANUAL",
        actor,
        startedAt,
        ...range,
        status: "RUNNING",
      });
      const result = await run(
        process.env.SAP_SO_URL,
        now,
        {
          from: range.from.replaceAll("-", ""),
          to: range.to.replaceAll("-", ""),
        },
        renew,
        timings,
      );
      await renew();
      const finishedAt = new Date();
      const saved = await logs.updateOne(
        { _id: owner, status: "RUNNING" },
        {
          $set: { ...result, timings, status: "SUCCESS", finishedAt },
        },
      );
      if (!saved.matchedCount) throw busy();
      if (automatic) {
        await renew({
          nextDay: range.to === today ? today : shift(range.to, 1),
          lastSlot: slot,
        });
      }
      return { ...range, ...result };
    } catch (err) {
      await logs.updateOne(
        { _id: owner, status: "RUNNING" },
        {
          $set: {
            status: "FAILED",
            timings,
            finishedAt: new Date(),
            message:
              err instanceof SyncError
                ? err.message
                : "Processing failed. Verify and retry this range.",
          },
        },
      );
      throw err;
    } finally {
      clearInterval(timer);
      await state.updateOne(
        { _id: key, owner },
        { $unset: { owner: "", expiresAt: "" } },
      );
    }
  }

  async function history(page, summary = false) {
    const [items, last, latest, lock] = await Promise.all([
      summary
        ? []
        : logs
            .find({})
            .sort({ startedAt: -1, _id: -1 })
            .skip((page - 1) * 20)
            .limit(21)
            .toArray(),
      logs.findOne({ status: "SUCCESS" }, { sort: { finishedAt: -1 } }),
      logs.findOne({}, { sort: { startedAt: -1 } }),
      state.findOne({ _id: key }),
    ]);
    const running = Boolean(lock?.expiresAt > new Date());
    const show = (r) =>
      r?.status === "RUNNING" && (!running || lock.owner !== r._id)
        ? {
            ...r,
            status: "FAILED",
            message: "Interrupted. Verify this date range.",
          }
        : r;
    return {
      page,
      items: items.slice(0, 20).map(show),
      more: items.length > 20,
      lastSuccess: last?.finishedAt ?? null,
      running,
      latestStatus: show(latest)?.status,
      catchingUp: Boolean(
        lock?.nextDay && lock.nextDay < shift(todayIST(new Date()), -1),
      ),
    };
  }
  return { init, execute, history };
}
