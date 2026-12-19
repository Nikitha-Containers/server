import { io } from "../../app.js";
import protect from "../../middlewares/authMiddleware.js";
import { ordersChanged } from "./orderEvents.js";
import express from "express";
import salesOrder from "../../models/salesOrder/SO_Schema.js";

const router = express.Router();

router.post("/changes", protect, async (req,res)=>{
  const ids=req.body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length>200 ||
      ids.some(id=>typeof id!=="string" || !/^SO_\d+_\d+$/.test(id)))
    return res.status(400).json({message:"Invalid sales order IDs"});
  const [data,latest]=await Promise.all([
    salesOrder.find({unique_id:{$in:ids},status:1,sap_cancelled:{$ne:true}}).lean(),
    salesOrder.findOne().sort({sap_sync_time:-1}).select("sap_sync_time").lean()
  ]);
  res.json({data,lastSync:latest?.sap_sync_time || null});
});

// Get all
router.get("/", async (req, res) => {
  try {
    const data = await salesOrder.find({ status: 1, sap_cancelled: { $ne: true } }).lean();

    const latestSync = await salesOrder
      .findOne()
      .sort({ sap_sync_time: -1 })
      .select("sap_sync_time");

    res.status(200).json({
      success: true,
      data,
      lastSync: latestSync?.sap_sync_time || null,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all
router.get("/all", async (req, res) => {
  try {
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
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Cancel Sales Order (Soft Delete)
router.put("/:unique_id", async (req, res) => {
  try {
    const cancelOrder = await salesOrder.findOneAndUpdate(
      { unique_id: req.params.unique_id },
      { status: 0 },
      { new: true },
    );

    if (!cancelOrder) {
      return res.status(404).json({ message: "Order not found" });
    }

    ordersChanged(io,[cancelOrder.unique_id]);
    res.json({
      success: true,
      message: "Sales Order Cancelled",
      data: cancelOrder,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

export default router;
