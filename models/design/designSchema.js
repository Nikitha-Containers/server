import mongoose from "mongoose";

const designSchema = new mongoose.Schema(
  {
    unique_id: { type: String, required: true, unique: true },
    workflowEvents: {
      type: [mongoose.Schema.Types.Mixed],
      select: false,
      default: undefined,
    },
    // The manual upload this design uses. Empty when it uses the SAP file.
    artworkUpload: { type: mongoose.Schema.Types.Mixed },
    // Artwork changes made by Planning after Designing completed.
    artworkEvents: {
      type: [mongoose.Schema.Types.Mixed],
      select: false,
      default: undefined,
    },
    workflowVersion: { type: Number, min: 0 },
    saleorder_no: { type: Number, required: true },
    item_line_no: { type: Number, required: true },
    posting_date: { type: Date },
    item_quantity: { type: String, default: "" },
    machine: { type: String, default: "" },
    components: { type: Object, default: {} },
    art_work: { type: String, default: "" },
    item_description: { type: String, default: "" },
    customer_name: { type: String, default: "" },
    due_date: { type: Date },
    sales_employee: { type: String },
    telephone: { type: String, default: "" },
    file_name: { type: String, default: "" },
    file_ext: { type: String, default: "" },
    thickness: { type: String, default: "" },

    // Design
    design_pending_details: { type: Object, default: {} },
    design_status: { type: Number },

    // Printing Manager
    printingmanager_pending_details: { type: Object, default: {} },
    printingmanager_status: { type: Number },

    // Flim Plate
    flimplate_pending_reason: { type: Object, default: {} },
    flim_plate_status: { type: Number },

    // Planning
    planning_work_details: { type: Object, default: {} },
    planning_pending_details: { type: Object, default: {} },
    planning_status: { type: Number },

    // Changes to the machine plan after Planning completed it.
    planVersion: { type: Number, min: 0 },
    planEvents: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    // When a team pressed Start for the first time.
    coating_started_at: { type: Date },
    printingteam_started_at: { type: Date },
    varnish_started_at: { type: Date },
    // Every click of a team at the machine. See routes/design/workLog.js.
    coating_log: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    // The order of the steps, when the team changed it.
    coating_order: { type: [String], default: undefined },
    printingteam_order: { type: [String], default: undefined },
    varnish_order: { type: [String], default: undefined },
    // Who changed that order, and when.
    coating_moves: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    printingteam_moves: {
      type: [mongoose.Schema.Types.Mixed],
      default: undefined,
    },
    varnish_moves: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    printingteam_log: {
      type: [mongoose.Schema.Types.Mixed],
      default: undefined,
    },
    varnish_log: { type: [mongoose.Schema.Types.Mixed], default: undefined },

    // Coating
    coating_work_details: { type: Object, default: {} },
    coating_pending_details: { type: Object, default: {} },
    coating_status: { type: Number },

    // Printing Team
    printingteam_work_details: { type: Object, default: {} },
    printingteam_pending_details: { type: Object, default: {} },
    printingteam_status: { type: Number },

    // Varnish
    varnish_work_details: { type: Object, default: {} },
    varnish_pending_details: { type: Object, default: {} },
    varnish_status: { type: Number },

    // Fabrication
    fabrication_work_details: { type: Object, default: {} },
    fabrication_pending_details: { type: Object, default: {} },
    fabrication_status: { type: Number },

    // Dispatch

    dispatch_work_details: { type: Object, default: {} },
    dispatch_pending_details: { type: Object, default: {} },
    dispatch_status: { type: Number },
  },

  { timestamps: true },
);

// Only include designs ready for each queue. Status at the end also covers
// the three summary counts without indexing component data.
const queues = [
  "design",
  "printingmanager",
  "flim_plate",
  "planning",
  "coating",
  "printingteam",
  "varnish",
  "fabrication",
  "dispatch",
];
queues.slice(1).forEach((key, index) => {
  const prev = queues[index] + "_status";
  designSchema.index(
    {
      [prev]: 1,
      saleorder_no: -1,
      item_line_no: -1,
      unique_id: 1,
      [key + "_status"]: 1,
    },
    { name: "queue_" + key, partialFilterExpression: { [prev]: 2 } },
  );
});

const Design = mongoose.model("upsDesign", designSchema);

export default Design;
