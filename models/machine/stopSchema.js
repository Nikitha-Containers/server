import mongoose from "mongoose";

// A time when a machine does not run. "*" stands for all machines.
const stopSchema = new mongoose.Schema(
  {
    machine: { type: String, required: true, trim: true },
    // Factory time without a zone, like the bookings: "2026-12-31T09:00:00".
    from: { type: String, required: true },
    to: { type: String, required: true, index: true },
    reason: {
      type: String,
      required: true,
      enum: ["Breakdown", "Service", "Holiday"],
    },
    employee: { type: String, default: "" },
    name: { type: String, default: "" },
  },
  { timestamps: true },
);

export default mongoose.model("MachineStop", stopSchema);
