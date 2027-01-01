import mongoose from "mongoose";

const machineSchema = new mongoose.Schema(
  {
    machine_name: {
      type: String,
      required: true,
      trim: true,
    },

    machine_type: {
      type: String,
      required: true,
      enum: ["coating", "printing", "varnish"],
    },

    sheets_per_hour: {
      type: Number,
      required: true,
    },

    // Printing machines only: how many colours one run prints.
    colours_per_run: {
      type: Number,
      enum: [1, 2],
      default: 1,
    },
  },
  {
    timestamps: true,
  },
);

const MachineInfo = mongoose.model("MachineInfo", machineSchema);

export default MachineInfo;
