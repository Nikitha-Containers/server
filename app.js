import { startAlerts } from "./routes/alerts.js";
import "dotenv/config";
import mongoose from "mongoose";
import { httpServer, io } from "./application.js";
import {
  scheduleSync,
  scheduleRecheck,
  recheckDays,
} from "./routes/salesOrder/sapFetchRoutes.js";

const { DB_CONNECTION, DATABASE, PORT } = process.env;
try {
  if (!["true", "false"].includes(process.env.SAP_SCHEDULE_ENABLED ?? "true"))
    throw new Error("Invalid SAP_SCHEDULE_ENABLED");
  recheckDays(); // Stop at startup if SAP_RECHECK_DAYS is not valid.
  await mongoose.connect(DB_CONNECTION + DATABASE);
  console.log("MongoDB connected");
  startAlerts(io);
  if (process.env.SAP_SCHEDULE_ENABLED !== "false") {
    scheduleSync();
    scheduleRecheck();
  }
  httpServer.listen(PORT, "0.0.0.0", () =>
    console.log("Server running on", PORT),
  );
} catch {
  console.error("Startup failed. Check database and server configuration.");
  process.exit(1);
}
