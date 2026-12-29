import { io } from "../../application.js";

import { ordersChanged } from "./orderEvents.js";
import express from "express";
import salesOrder from "../../models/salesOrder/SO_Schema.js";
import Design from "../../models/design/designSchema.js";

const router = express.Router();

router.post("/changes", async (req, res) => {
  const ids = req.body?.ids;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 200 ||
    ids.some((id) => typeof id !== "string" || !/^SO_\d+_\d+$/.test(id))
  )
    return res.status(400).json({ message: "Invalid sales order IDs" });
  const [data, latest] = await Promise.all([
    salesOrder
      .find({
        unique_id: { $in: ids },
        status: 1,
        sap_cancelled: { $ne: true },
      })
      .lean(),
    salesOrder
      .findOne()
      .sort({ sap_sync_time: -1 })
      .select("sap_sync_time")
      .lean(),
  ]);
  res.json({ data, lastSync: latest?.sap_sync_time || null });
});

// Get all
router.get("/", async (req, res) => {
  const data = await salesOrder
    .find({ status: 1, sap_cancelled: { $ne: true } })
    .lean();

  const latestSync = await salesOrder
    .findOne()
    .sort({ sap_sync_time: -1 })
    .select("sap_sync_time");

  res.status(200).json({
    success: true,
    data,
    lastSync: latestSync?.sap_sync_time || null,
  });
});

// Get all
router.get("/all", async (req, res) => {
  const data = await salesOrder.find();

  const latestSync = await salesOrder
    .findOne()
    .sort({ sap_sync_time: -1 })
    .select("sap_sync_time");

  res.status(200).json({
    success: true,
    data,
    lastSync: latestSync?.sap_sync_time || null,
  });
});

// Cancel (status 0) or restore (status 1) a line locally. SAP is not changed.
router.put("/:unique_id", async (req, res) => {
  const { unique_id } = req.params;
  const status = req.body?.status ?? 0;
  if (status !== 0 && status !== 1)
    return res.status(400).json({ message: "Invalid order status" });

  if (status === 0 && (await Design.exists({ unique_id, dispatch_status: 2 })))
    return res
      .status(409)
      .json({
        message: "This line is already dispatched. It cannot be cancelled.",
      });

  const order = await salesOrder.findOneAndUpdate(
    { unique_id, status: status === 0 ? 1 : 0, sap_cancelled: { $ne: true } },
    {
      $set: { status },
      $push: {
        sap_events: {
          type: "LOCAL",
          at: new Date(),
          actor: req.user.empID,
          action: status === 0 ? "CANCEL" : "RESTORE",
        },
      },
    },
    { new: true },
  );

  if (!order) {
    const current = await salesOrder.findOne({ unique_id }).lean();
    if (!current) return res.status(404).json({ message: "Order not found" });
    return res.status(409).json({
      message: current.sap_cancelled
        ? "SAP cancelled this line. Change it in SAP."
        : status === 0
          ? "This line is already cancelled."
          : "This line is already active.",
    });
  }

  ordersChanged(io, [unique_id]);
  res.json({
    success: true,
    message: status === 0 ? "Sales Order Cancelled" : "Sales Order Restored",
    data: order,
  });
});

export default router;
