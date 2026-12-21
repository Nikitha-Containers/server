import "dotenv/config";
import mongoose from "mongoose";
import { httpServer } from "./application.js";
import { scheduleSync } from "./routes/salesOrder/sapFetchRoutes.js";

const { DB_CONNECTION, DATABASE, PORT } = process.env;
try {
  await mongoose.connect(DB_CONNECTION + DATABASE);
  console.log("MongoDB connected");
  scheduleSync();
  httpServer.listen(PORT, "0.0.0.0", () =>
    console.log("Server running on", PORT),
  );
} catch {
  console.error("Startup failed. Check database and server configuration.");
  process.exit(1);
}
