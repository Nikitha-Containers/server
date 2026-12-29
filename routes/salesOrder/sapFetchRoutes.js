import { installBoard } from "./orderBoard.js";
import { queueAlerts } from "../alerts.js";
import { customers } from "./customerOrders.js";
import { ordersChanged } from "./orderEvents.js";
import { parameters, orderPage } from "./orderPages.js";
import { installReviews } from "./sapReview.js";
import mongoose from "mongoose";
import { coordinator, recheckRanges, todayIST } from "./sapCoordinator.js";
import { setTimeout as wait } from "node:timers/promises";
import express from "express";
import axios from "axios";
import cron from "node-cron";
import { io } from "../../application.js";
import salesOrder from "../../models/salesOrder/SO_Schema.js";
import User from "../../models/User/userSchema.js";
import protect from "../../middlewares/authMiddleware.js";
import { canSync, createSync, SyncError } from "./sapSyncService.js";

const router = express.Router();
const sync = createSync({
  http: axios,
  model: salesOrder,
  notify: (ids) => ordersChanged(io, ids),
});

let service;
function getService() {
  if (mongoose.connection.readyState !== 1)
    throw new SyncError("Database unavailable", 503);
  if (!service) {
    const base = coordinator(mongoose.connection.db, sync);
    service = {
      ...base,
      async execute(options) {
        try {
          return await base.execute(options);
        } finally {
          io.emit("sap:sync");
        }
      },
    };
  }
  return service;
}

function failure(res, error) {
  const known = error instanceof SyncError;
  console.error("SAP sync", known ? error.message : error.name, error.code);
  return res.status(known ? error.status : 500).json({
    success: false,
    message: known
      ? error.message
      : "SAP sync failed. Check server logs and retry.",
  });
}

async function authorize(req, res, next) {
  try {
    const user = await User.findOne({
      userID: req.user.userID,
      empID: req.user.empID,
    })
      .select("status department sidemenus")
      .lean();
    if (!canSync(user)) {
      return res
        .status(403)
        .json({ success: false, message: "Sync With SO access required" });
    }
    next();
  } catch (error) {
    failure(res, error);
  }
}

installBoard(router, protect, authorize);
installReviews(router, protect, authorize, (id) => {
  queueAlerts([id]);
  io.emit("sap:review");
});

for (const path of ["/customers", "/customer-lines"]) {
  router.get(path, protect, authorize, async (req, res) => {
    try {
      const data = await customers(req.query, path === "/customer-lines");
      if (!data)
        return res.status(400).json({ message: "Invalid customer query" });
      res.json(data);
    } catch (error) {
      failure(res, error);
    }
  });
}

router.get("/orders", protect, authorize, async (req, res) => {
  try {
    const params = parameters(req.query);
    if (!params)
      return res.status(400).json({ message: "Invalid order filters or page" });
    const result = await orderPage(params);
    res.set("Server-Timing", "orders;dur=" + result.queryMs).json(result);
  } catch (error) {
    failure(res, error);
  }
});

router.post("/sapSync", protect, authorize, async (req, res) => {
  try {
    const result = await getService().execute({
      body: req.body,
      actor: String(req.user.empID),
    });
    res.json({
      success: true,
      ...result,
      TotalRec: result.inserted + result.updated,
      message: "SAP Data Sync Completed",
    });
  } catch (error) {
    failure(res, error);
  }
});

router.get("/history", protect, authorize, async (req, res) => {
  try {
    const page = Number(req.query.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000)
      throw new SyncError("Invalid history page", 400);
    res.json({
      ...(await getService().history(page, req.query.summary === "1")),
      scheduleEnabled: process.env.SAP_SCHEDULE_ENABLED !== "false",
    });
  } catch (error) {
    failure(res, error);
  }
});

// Result of each of the last 14 SAP dates, for the strip on Sync With SO.
router.get("/days", protect, authorize, async (req, res) => {
  try {
    const days = await getService().recent(14);
    const inApp = await salesOrder.aggregate([
      {
        $match: {
          posting_date: { $gte: new Date(days[0].day + "T00:00:00Z") },
        },
      },
      {
        $group: {
          _id: { $dateToString: { date: "$posting_date", format: "%Y-%m-%d" } },
          n: { $sum: 1 },
        },
      },
    ]);
    const counts = new Map(inApp.map((r) => [r._id, r.n]));
    res
      .set("Cache-Control", "no-store")
      .json({
        days: days.map((d) => ({ ...d, inApp: counts.get(d.day) ?? 0 })),
      });
  } catch (error) {
    failure(res, error);
  }
});

mongoose.connection.once("open", () => {
  getService()
    .init()
    .catch((error) =>
      console.error("SAP history index setup failed", error.code),
    );
});

// 0 or blank turns the nightly recheck off.
export function recheckDays(value = process.env.SAP_RECHECK_DAYS) {
  const days = Number(value || 0);
  if (!Number.isInteger(days) || days < 0 || days > 180)
    throw new Error("Invalid SAP_RECHECK_DAYS");
  return days;
}

export async function recheck(days, service = getService(), pause = wait) {
  for (const body of recheckRanges(days, todayIST(new Date()))) {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await service.execute({ trigger: "RECHECK", body });
        console.info("SAP recheck", result);
        break;
      } catch (error) {
        // Another sync holds the lock. Wait for it, then retry this range.
        if (error instanceof SyncError && error.status === 409 && attempt < 5) {
          await pause(60000);
          continue;
        }
        console.error(
          "SAP recheck",
          body.from,
          body.to,
          error instanceof SyncError ? error.message : error.name,
        );
        break;
      }
    }
  }
}

export function scheduleRecheck() {
  const days = recheckDays();
  if (!days) return null;
  return cron.schedule(
    "7 2 * * *",
    () =>
      recheck(days).catch((error) =>
        console.error(
          "SAP recheck",
          error instanceof SyncError ? error.message : error.name,
        ),
      ),
    { timezone: "Asia/Kolkata" },
  );
}

export const scheduleSync = () =>
  cron.schedule(
    "*/15 * * * *",
    async () => {
      try {
        console.info(
          "Scheduled SAP sync",
          await getService().execute({ automatic: true }),
        );
      } catch (error) {
        console.error(
          "Scheduled SAP sync",
          error instanceof SyncError ? error.message : error.name,
          error.code,
        );
      }
    },
    { timezone: "Asia/Kolkata" },
  );

export default router;
