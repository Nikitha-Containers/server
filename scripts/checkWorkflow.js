// Aggregate counts only. Uses a native connection so no Mongoose index or
// collection creation, app startup, scheduled sync or production writes occur.
import "dotenv/config";
import mongoose from "mongoose";
import Design from "../models/design/designSchema.js";
import Order from "../models/salesOrder/SO_Schema.js";
import { stages } from "../middlewares/access.js";

const { DB_CONNECTION, DATABASE } = process.env;
if (!DB_CONNECTION || !DATABASE) {
  console.error("Missing DB_CONNECTION or DATABASE.");
  process.exit(1);
}
const client = new mongoose.mongo.MongoClient(DB_CONNECTION + DATABASE, {
  serverSelectionTimeoutMS: 8000,
});
try {
  await client.connect();
  const designs = client.db().collection(Design.collection.name);
  const indexes = await designs.listIndexes().toArray();
  const uniqueIndex = indexes.some(
    (i) =>
      i.unique &&
      i.key.unique_id === 1 &&
      Object.keys(i.key).length === 1 &&
      !i.partialFilterExpression,
  );
  const keys = [...stages.values()].map((k) => k + "_status");
  const project = Object.fromEntries(keys.map((k) => [k, 1]));
  const rows = designs.aggregate([
    { $project: { ...project, unique_id: 1, workflowVersion: 1 } },
    {
      $lookup: {
        from: Order.collection.name,
        localField: "unique_id",
        foreignField: "unique_id",
        as: "orders",
      },
    },
    {
      $project: {
        ...project,
        workflowVersion: 1,
        links: { $size: "$orders" },
        active: { $first: "$orders.status" },
        cancelled: { $first: "$orders.sap_cancelled" },
      },
    },
  ]);
  const counts = {
    records: 0,
    legacyVersion: 0,
    invalidVersion: 0,
    invalidStatus: 0,
    brokenSequence: 0,
    missingOrAmbiguousOrder: 0,
    closedOrders: 0,
  };
  for await (const row of rows) {
    counts.records++;
    if (row.workflowVersion === undefined) counts.legacyVersion++;
    else if (
      !Number.isSafeInteger(row.workflowVersion) ||
      row.workflowVersion < 0
    )
      counts.invalidVersion++;
    if (keys.some((k) => ![0, 1, 2].includes(row[k] ?? 0)))
      counts.invalidStatus++;
    if (
      keys.some(
        (k, i) =>
          row[k] > 0 &&
          keys.slice(0, i).some((previous) => row[previous] !== 2),
      )
    )
      counts.brokenSequence++;
    if (row.links !== 1) counts.missingOrAmbiguousOrder++;
    else if (row.active !== 1 || row.cancelled === true) counts.closedOrders++;
  }
  console.table({ ...counts, uniqueIndex });
  if (
    !uniqueIndex ||
    counts.invalidVersion ||
    counts.invalidStatus ||
    counts.brokenSequence ||
    counts.missingOrAmbiguousOrder
  ) {
    console.error(
      "Review the flagged data and indexes before rollout. No records were modified.",
    );
    process.exitCode = 2;
  }
} catch (error) {
  console.error(
    "Check MongoDB settings, read access and collection availability.",
    error.name,
  );
  process.exitCode = 1;
} finally {
  await client.close();
}
