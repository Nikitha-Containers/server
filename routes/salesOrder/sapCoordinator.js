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

export function eachDay({ from, to }) {
  const days = [];
  for (let day = from; day <= to; day = shift(day, 1)) days.push(day);
  return days;
}

// Today and yesterday always come first. Then up to seven dates missed while the
// server was off, then dates whose last attempt failed.
export function autoDays(nextDay, today, failed = []) {
  const yesterday = shift(today, -1),
    last = shift(today, -2);
  const limit = nextDay ? shift(nextDay, 6) : "";
  const missed =
    nextDay && nextDay <= last
      ? eachDay({ from: nextDay, to: limit < last ? limit : last })
      : [];
  const days = [today, yesterday, ...missed];
  return { days, missed, retried: failed.filter((day) => !days.includes(day)) };
}

// Older orders can change in SAP after the daily window has passed them.
// Cover the days before yesterday in short ranges. Yesterday and today stay with auto sync.
export function recheckRanges(days, today) {
  const ranges = [];
  const last = shift(today, -2);
  for (let from = shift(today, -days); from <= last; from = shift(from, 7)) {
    const to = shift(from, 6);
    ranges.push({ from, to: to < last ? to : last });
  }
  return ranges;
}

export function coordinator(db, run) {
  const state = db.collection("sap_sync_state");
  const logs = db.collection("sap_sync_logs");
  const dates = db.collection("sap_sync_days"); // Latest result for each SAP date
  const busy = () => new SyncError("SAP sync is already running", 409);
  async function init() {
    await logs.createIndex({ startedAt: -1, _id: -1 });
    await logs.createIndex({ status: 1, finishedAt: -1 });
    await dates.createIndex({ status: 1, at: 1 });
  }
  async function execute({
    automatic = false,
    trigger,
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
    const result = { received: 0, inserted: 0, updated: 0, unchanged: 0 };
    const add = (total, part) => {
      for (const [k, n] of Object.entries(part)) total[k] = (total[k] ?? 0) + n;
    };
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
      const yesterday = shift(today, -1);
      const failedBefore = automatic
        ? await dates
            .find({
              status: "FAILED",
              _id: { $gte: shift(today, -60), $lt: yesterday },
            })
            .sort({ at: 1 })
            .limit(3)
            .toArray()
        : [];
      const plan = automatic
        ? autoDays(
            lock.nextDay,
            today,
            failedBefore.map((d) => d._id),
          )
        : { days: eachDay(requested), missed: [], retried: [] };
      const sorted = [...plan.days].sort();
      const range = { from: sorted[0], to: sorted.at(-1) };
      if (automatic && !lock.nextDay) await renew({ nextDay: yesterday });
      await logs.insertOne({
        _id: owner,
        trigger: trigger || (automatic ? "AUTO" : "MANUAL"),
        actor,
        startedAt,
        ...range,
        ...(plan.retried.length ? { retried: plan.retried } : {}),
        status: "RUNNING",
      });
      // SAP answers one date per request. Save each date before asking for the next one.
      const queue = [...plan.days, ...plan.retried];
      const failures = [];
      let down = 0;
      for (const [i, day] of queue.entries()) {
        await renew({ progress: { day, done: i, total: queue.length } });
        const spent = {};
        try {
          const part = await run(
            process.env.SAP_SO_URL,
            now,
            day.replaceAll("-", ""),
            renew,
            spent,
          );
          add(result, part);
          await dates.updateOne(
            { _id: day },
            {
              $set: {
                status: "SUCCESS",
                lines: part.received,
                inserted: part.inserted,
                updated: part.updated,
                message: "",
                at: new Date(),
              },
            },
            { upsert: true },
          );
          down = 0;
        } catch (err) {
          const known = err instanceof SyncError;
          // A lost lock or missing setup is not a problem with this date.
          if (known && [409, 503].includes(err.status)) throw err;
          const message = known
            ? err.message.replace(/\.?$/, ".")
            : "Processing failed. Check the server log.";
          await dates.updateOne(
            { _id: day },
            { $set: { status: "FAILED", message, at: new Date() } },
            { upsert: true },
          );
          if (!known) {
            console.error("SAP sync stopped at", day);
            throw err;
          }
          failures.push({ day, message });
          down = err.unreachable ? down + 1 : 0;
        } finally {
          add(timings, spent);
        }
        if (automatic && plan.missed.includes(day))
          await renew({ nextDay: shift(day, 1) });
        if (down === 2) break; // SAP is not reachable. Do not wait for every date.
      }
      if (automatic)
        await renew({
          lastSlot: slot,
          ...(down < 2 &&
          (plan.missed.at(-1) ?? shift(today, -2)) === shift(today, -2)
            ? { nextDay: today }
            : {}),
        });
      if (failures.length)
        throw new SyncError(
          failures.map((f) => f.day).join(", ") +
            ": " +
            failures[0].message +
            (down === 2 && failures.at(-1).day !== queue.at(-1)
              ? " Stopped before the remaining dates."
              : "") +
            (result.received ? " Other dates were saved." : ""),
        );
      const finishedAt = new Date();
      const saved = await logs.updateOne(
        { _id: owner, status: "RUNNING" },
        {
          $set: { ...result, timings, status: "SUCCESS", finishedAt },
        },
      );
      if (!saved.matchedCount) throw busy();
      return { ...range, ...result };
    } catch (err) {
      await logs.updateOne(
        { _id: owner, status: "RUNNING" },
        {
          $set: {
            ...result,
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
        { $unset: { owner: "", expiresAt: "", progress: "" } },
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
      progress: running ? (lock.progress ?? null) : null,
      latestStatus: show(latest)?.status,
      catchingUp: Boolean(
        lock?.nextDay && lock.nextDay < shift(todayIST(new Date()), -1),
      ),
    };
  }
  async function recent(count, now = new Date()) {
    const today = todayIST(now);
    const all = eachDay({ from: shift(today, 1 - count), to: today });
    const byDay = new Map(
      (await dates.find({ _id: { $gte: all[0] } }).toArray()).map((d) => [
        d._id,
        d,
      ]),
    );
    return all.map((day) => {
      const { _id, ...saved } = byDay.get(day) || {};
      return { day, status: "NONE", ...saved };
    });
  }
  return { init, execute, history, recent };
}
