import { customers } from "./customerOrders.js";
import { ordersChanged } from "./orderEvents.js";
import { parameters, orderPage } from "./orderPages.js";
import { installReviews } from "./sapReview.js";
import mongoose from "mongoose";
import { coordinator } from "./sapCoordinator.js";
import express from "express";
import axios from "axios";
import cron from "node-cron";
import { io } from "../../app.js";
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
  return (service ??= coordinator(mongoose.connection.db, sync));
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

installReviews(router, protect, authorize, () => io.emit("sap:review"));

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
    res.json(await getService().history(page, req.query.summary === "1"));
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
