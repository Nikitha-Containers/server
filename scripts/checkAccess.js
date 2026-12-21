// Read only. Use the native driver to avoid creating collections or indexes.
import "dotenv/config";
import mongoose from "mongoose";
import User from "../models/User/userSchema.js";
import { admin, validGrant } from "../middlewares/access.js";
import { canSync } from "../routes/salesOrder/sapSyncService.js";
import { mayApprove } from "../routes/salesOrder/sapReview.js";

const { DB_CONNECTION, DATABASE, JWT_SECRET, SAP_APPROVER_EMP_IDS } =
  process.env;
if (!DB_CONNECTION || !DATABASE || !JWT_SECRET?.trim()) {
  console.error("Missing database or JWT settings. Check backend/.env.");
  process.exit(1);
}
const client = new mongoose.mongo.MongoClient(DB_CONNECTION + DATABASE, {
  serverSelectionTimeoutMS: 8000,
});
try {
  await client.connect();
  const rows = client.db().collection(User.collection.name);
  const count = {
    active: 0,
    masterAdmins: 0,
    eligibleNcp101: 0,
    reviewMenus: 0,
  };
  const projection = { department: 1, empID: 1, loginType: 1, sidemenus: 1 };
  for await (const row of rows.find({ status: 1 }, { projection })) {
    count.active++;
    const pages = String(row.sidemenus || "").split(",");
    const master = admin({ ...row, role: row.loginType });
    if (master) count.masterAdmins++;
    if (!master && !validGrant(row.department, pages)) count.reviewMenus++;
    if (
      row.empID === "NCP-101" &&
      canSync({ ...row, status: 1 }) &&
      mayApprove(row.empID)
    )
      count.eligibleNcp101++;
  }
  const exact = (SAP_APPROVER_EMP_IDS ?? "NCP-101").trim() === "NCP-101";
  console.table({ ...count, onlyNcp101Configured: exact });
  if (
    !count.masterAdmins ||
    count.eligibleNcp101 !== 1 ||
    !exact ||
    count.reviewMenus
  ) {
    console.error(
      "Review account and menu settings before rollout. No changes made.",
    );
    process.exitCode = 2;
  }
} catch {
  console.error(
    "Access check failed. Check MongoDB connection and read permissions.",
  );
  process.exitCode = 1;
} finally {
  await client.close();
}
