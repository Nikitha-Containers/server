import {quantityError} from "./orderQuantities.js";
import {queueAlerts} from "../alerts.js";
import { activity } from "./tracking.js";
import { installArtwork } from "./artwork.js";
import { installDesigning } from "./designing.js";
import { designError, sameSheet } from "./designRules.js";
import { filmError, printError, skippedAfter } from "./processes.js";
import { snapshotArtwork } from "./artworkFile.js";
import {
  installPlanning,
  invalidatePlans,
  planError,
  planEvent,
} from "./planning.js";
import { installWork } from "./work.js";
import { installReplan } from "./replan.js";
import { installDashboard, invalidateDashboard } from "./dashboard.js";
import { ownedUpdate, safeName } from "../../middlewares/access.js";
import { unlink } from "node:fs/promises";
import Order from "../../models/salesOrder/SO_Schema.js";
import {
  validateTransition,
  persist,
  stale,
  canRevise,
  versionOf,
} from "./workflow.js";
import { invalidateReviews } from "../salesOrder/sapReview.js";
import express from "express";
import Design from "../../models/design/designSchema.js";
import { uploadComp } from "../../middlewares/multer.js";
import { io } from "../../application.js";

const router = express.Router();
installDashboard(router);
installPlanning(router);
installReplan(router);
installWork(router);
installArtwork(router);
installDesigning(router);

function reject(res, problem) {
  const { status, code, message } = problem;
  return res
    .status(status)
    .json({ success: false, code, message, error: message });
}

// Only the Designing editor needs to check for a pre-planning SAP exception.
router.get("/revision/:id", async (req, res) => {
  if (req.user.department !== "Designing") return res.sendStatus(403);
  const unique_id = req.params.id;
  const [order, design] = await Promise.all([
    Order.findOne({ unique_id }).select("+sap_decision").lean(),
    Design.findOne({ unique_id }).lean(),
  ]);
  const allowed = canRevise(order, design);
  res.json({
    allowed,
    version: versionOf(design),
    quantity: allowed ? order.item_quantity : null,
  });
});

// Add a Design
const safeParse = (value) => {
  try {
    if (!value) return null;
    if (typeof value === "string") return JSON.parse(value);
    if (typeof value === "object") return value;
    return null;
  } catch (err) {
    return null;
  }
};

router.post("/add", uploadComp.any(), async (req, res) => {
  try {
    let saved = false;
    res.once("finish", () => {
      if (!saved)
        for (const file of req.files || []) unlink(file.path).catch(() => {});
    });
    const {
      unique_id,
      saleorder_no,
      item_line_no,
      posting_date,
      customer_name,
      sales_employee,
      telephone,
      item_description,
      item_quantity,
      machine,
      art_work,
      components,
      due_date,
      file_name,
      file_ext,
      thickness,

      // Design
      design_pending_details,
      design_status,

      // Printing Manager
      printingmanager_pending_details,
      printingmanager_status,

      //Flim Plate
      flimplate_pending_reason,
      flim_plate_status,

      // Planning
      planning_work_details,
      planning_pending_details,
      planning_status,

      // Coating
      coating_work_details,
      coating_pending_details,
      coating_status,

      // Printing Team
      printingteam_work_details,
      printingteam_pending_details,
      printingteam_status,

      // Varnish
      varnish_work_details,
      varnish_pending_details,
      varnish_status,

      // Fabrication
      fabrication_work_details,
      fabrication_pending_details,
      fabrication_status,

      // Dispatch
      dispatch_work_details,
      dispatch_pending_details,
      dispatch_status,
    } = req.body;

    let componentData = safeParse(components) || {};

    if (
      components !== undefined &&
      (!safeParse(components) ||
        typeof componentData !== "object" ||
        Array.isArray(componentData) ||
        !Object.keys(componentData).every(safeName))
    )
      return res.status(400).json({ message: "Invalid components" });
    if (
      req.files?.some((file) => !Object.hasOwn(componentData, file.fieldname))
    )
      return res.status(400).json({ message: "Unknown component file" });
    if (typeof unique_id !== "string" || !unique_id.trim())
      return res.status(400).json({ error: "Sales order ID required" });
    const existingDesign = await Design.findOne({ unique_id });

    // Design
    let finalDesignPendingDetails =
      existingDesign?.design_pending_details || {};
    if (design_pending_details) {
      finalDesignPendingDetails = safeParse(design_pending_details);
    }

    const finalDesignStatus = design_status ?? existingDesign?.design_status;

    // Printing Manager
    let finalPrintingPendingDetails =
      existingDesign?.printingmanager_pending_details || {};
    if (printingmanager_pending_details) {
      finalPrintingPendingDetails = safeParse(printingmanager_pending_details);
    }

    const finalPrintingManagerStatus =
      printingmanager_status ?? existingDesign?.printingmanager_status;

    // Flim Plate
    let finalFlimPlatePendingReason =
      existingDesign?.flimplate_pending_reason || {};
    if (flimplate_pending_reason) {
      finalFlimPlatePendingReason = safeParse(flimplate_pending_reason);
    }

    const finalFlimPlateStatus =
      flim_plate_status ?? existingDesign?.flim_plate_status;

    // Planning Team
    let finalPlanningWorkDetails = existingDesign?.planning_work_details || {};
    if (planning_work_details) {
      finalPlanningWorkDetails = safeParse(planning_work_details);
    }

    let finalPlanningPendingDetails =
      existingDesign?.planning_pending_details || {};
    if (planning_pending_details) {
      finalPlanningPendingDetails = safeParse(planning_pending_details);
    }

    const finalPlanningStatus =
      planning_status ?? existingDesign?.planning_status;

    //Coating
    let finalCoatingWorkDetails = existingDesign?.coating_work_details || {};
    if (coating_work_details) {
      finalCoatingWorkDetails = safeParse(coating_work_details);
    }

    let finalCoatingPendingDetails =
      existingDesign?.coating_pending_details || {};
    if (coating_pending_details) {
      finalCoatingPendingDetails = safeParse(coating_pending_details);
    }

    const finalCoatingStatus = coating_status ?? existingDesign?.coating_status;

    // Printing Team
    let finalPrintingteamWorkDetails =
      existingDesign?.printingteam_work_details || {};
    if (printingteam_work_details) {
      finalPrintingteamWorkDetails = safeParse(printingteam_work_details);
    }

    let finalPrintingteamPendingDetails =
      existingDesign?.printingteam_pending_details || {};
    if (printingteam_pending_details) {
      finalPrintingteamPendingDetails = safeParse(printingteam_pending_details);
    }

    const finalPrintingteamStatus =
      printingteam_status ?? existingDesign?.printingteam_status;

    // Varnish
    let finalVarnishWorkDetails = existingDesign?.varnish_work_details || {};
    if (varnish_work_details) {
      finalVarnishWorkDetails = safeParse(varnish_work_details);
    }

    let finalVarnishPendingDetails =
      existingDesign?.varnish_pending_details || {};
    if (varnish_pending_details) {
      finalVarnishPendingDetails = safeParse(varnish_pending_details);
    }

    const finalVarnishStatus = varnish_status ?? existingDesign?.varnish_status;

    // Fabrication
    let finalFabricationWorkDetails =
      existingDesign?.fabrication_work_details || {};
    if (fabrication_work_details) {
      finalFabricationWorkDetails = safeParse(fabrication_work_details);
    }

    let finalFabricationPendingDetails =
      existingDesign?.fabrication_pending_details || {};
    if (fabrication_pending_details) {
      finalFabricationPendingDetails = safeParse(fabrication_pending_details);
    }

    const finalFabricationStatus =
      fabrication_status ?? existingDesign?.fabrication_status;

    // Dispatch
    let finalDispatchWorkDetails = existingDesign?.dispatch_work_details || {};
    if (dispatch_work_details) {
      finalDispatchWorkDetails = safeParse(dispatch_work_details);
    }

    let finalDispatchPendingDetails =
      existingDesign?.dispatch_pending_details || {};
    if (dispatch_pending_details) {
      finalDispatchPendingDetails = safeParse(dispatch_pending_details);
    }

    const finalDispatchStatus =
      dispatch_status ?? existingDesign?.dispatch_status;

    if (existingDesign?.components) {
      Object.entries(existingDesign.components).forEach(([name, comp]) => {
        if (componentData[name]) {
          componentData[name] = {
            ...comp,
            ...componentData[name],
          };
        }
      });
    }

    if (!components && existingDesign?.components) {
      componentData = existingDesign.components;
    }

    req.files?.forEach((file) => {
      const componentName = file.fieldname;
      if (!componentData[componentName]) componentData[componentName] = {};
      componentData[componentName].file = file.filename;
    });

    const updateData = {
      unique_id,
      saleorder_no,
      item_line_no,
      posting_date,
      item_quantity,
      machine,
      components: componentData,
      art_work,
      item_description,
      customer_name,
      sales_employee,
      telephone,
      due_date,
      file_name,
      file_ext,
      thickness,

      // Design
      design_pending_details: finalDesignPendingDetails,
      design_status: finalDesignStatus,

      // Printing Manager
      printingmanager_pending_details: finalPrintingPendingDetails,
      printingmanager_status: finalPrintingManagerStatus,

      //Flim Plate
      flimplate_pending_reason: finalFlimPlatePendingReason,
      flim_plate_status: finalFlimPlateStatus,

      // Planning
      planning_work_details: finalPlanningWorkDetails,
      planning_pending_details: finalPlanningPendingDetails,
      planning_status: finalPlanningStatus,

      // Coating
      coating_work_details: finalCoatingWorkDetails,
      coating_pending_details: finalCoatingPendingDetails,
      coating_status: finalCoatingStatus,

      // Printing Team
      printingteam_work_details: finalPrintingteamWorkDetails,
      printingteam_pending_details: finalPrintingteamPendingDetails,
      printingteam_status: finalPrintingteamStatus,

      //Varnish
      varnish_work_details: finalVarnishWorkDetails,
      varnish_pending_details: finalVarnishPendingDetails,
      varnish_status: finalVarnishStatus,

      // Fabrication
      fabrication_work_details: finalFabricationWorkDetails,
      fabrication_pending_details: finalFabricationPendingDetails,
      fabrication_status: finalFabricationStatus,

      // Dispatch
      dispatch_work_details: finalDispatchWorkDetails,
      dispatch_pending_details: finalDispatchPendingDetails,
      dispatch_status: finalDispatchStatus,
    };

    Object.keys(updateData).forEach(
      (key) => updateData[key] === undefined && delete updateData[key],
    );

    if (!existingDesign && req.user.department !== "Designing")
      return reject(res, {
        status: 409,
        code: "PREVIOUS_STAGE",
        message: "Complete Designing first.",
      });
    const patch = ownedUpdate(req.user, updateData, req.body, existingDesign);
    if (!patch)
      return res
        .status(403)
        .json({ message: "Department cannot save these fields." });
    const order = await Order.findOne({ unique_id })
      .select("+sap_decision")
      .lean();
    const raw = req.body.expectedVersion;
    const expectedVersion =
      typeof raw === "string" && /^(-1|0|[1-9]\d*)$/.test(raw)
        ? Number(raw)
        : raw;
    // Designing completes the order with the artwork the order has now.
    // A redesign keeps the artwork in use. Only Planning changes it after that.
    if (order && Object.hasOwn(patch, "design_status")) {
      if (existingDesign?.design_status === 2) {
        delete patch.file_name;
        delete patch.file_ext;
      } else Object.assign(patch, snapshotArtwork(order));
    }
    // One sheet carries the lid and its inner side, whatever the page sent.
    if (
      patch.components &&
      ["design_status", "printingmanager_status"].some((k) =>
        Object.hasOwn(patch, k),
      )
    )
      patch.components = sameSheet(patch.components);
    const issue =
      quantityError(patch, existingDesign) ||
      (Object.hasOwn(patch, "design_status") && designError(patch)) ||
      (Object.hasOwn(patch, "printingmanager_status") && printError(patch)) ||
      (Object.hasOwn(patch, "flim_plate_status") &&
        filmError(patch, existingDesign));
    if (issue) return res.status(400).json({ message: issue, error: issue });
    const problem = validateTransition(
      req.user.department,
      order,
      existingDesign,
      { ...req.body, expectedVersion },
      patch,
    );
    if (problem) return reject(res, problem);
    const clash =
      Object.hasOwn(patch, "planning_status") &&
      (await planError(patch, existingDesign));
    if (clash) return res.status(400).json({ message: clash, error: clash });
    if (Number(patch.planning_status) === 2)
      patch.planEvents = [planEvent(req.user, patch.planning_work_details)];
    const event = activity(req.user, existingDesign, patch, order);
    // Departments with nothing to do on this order complete by themselves.
    const skipped =
      event.status === 2
        ? skippedAfter(event.key, { ...existingDesign?.toObject(), ...patch })
        : [];
    for (const key of skipped) patch[key + "_status"] = 2;
    const design = await persist(Design, existingDesign, patch, [
      event,
      ...skipped.map((key) => ({
        key,
        status: 2,
        version: event.version,
        at: event.at,
        skipped: true,
      })),
    ]);
    if (!design) return reject(res, stale());
    saved = true;
    queueAlerts([unique_id]);
    invalidateReviews();
    invalidateDashboard();
    if (req.user.department === "Planning") invalidatePlans();
    io.emit("design:updated");

    res.status(201).json({
      success: true,
      message: "Design saved successfully",
      design: design.toObject
        ? design.toObject({
            transform: (_, obj) => {
              delete obj.workflowEvents;
              delete obj.artworkEvents;
              return obj;
            },
          })
        : design,
    });
  } catch (error) {
    if (error.code === 11000) return reject(res, stale());
    throw error;
  }
});

// Get all Designs
router.get("/", async (req, res) => {
  try {
    const allDesign = await Design.find();
    res.status(200).json({ success: true, allDesign });
  } catch (error) { throw error; }
});

export default router;
