// Read-only checks. No application import, sync worker or schema initialization.
import "dotenv/config";
import mongoose from "mongoose";
import { access, constants, readFile, stat } from "node:fs/promises";
import path from "node:path";
import Design from "../models/design/designSchema.js";
import Order from "../models/salesOrder/SO_Schema.js";
import Store from "../models/stores/storeDataExcel.js";
import User from "../models/User/userSchema.js";

const env = process.env,
  issues = [];
const check = (condition, name) => {
  if (!condition) issues.push(name);
};
const port = Number(env.PORT);
check(Number.isInteger(port) && port > 0 && port <= 65535, "PORT");
check(
  env.DB_CONNECTION?.endsWith("/") && !!env.DATABASE?.trim(),
  "DB_CONNECTION or DATABASE",
);
check(
  env.JWT_SECRET?.trim()?.length >= 32,
  "JWT_SECRET length (minimum 32 characters)",
);
check(env.SAP_APPROVER_EMP_IDS?.trim() === "NCP-101", "SAP_APPROVER_EMP_IDS");
check(
  ["true", "false"].includes(env.SAP_SCHEDULE_ENABLED),
  "explicit SAP_SCHEDULE_ENABLED",
);
check(/^https?:\/\//i.test(env.SAP_SO_URL || ""), "SAP_SO_URL");
check(/^\d+[smhd]$/.test(env.EXPIRES_IN || "8h"), "EXPIRES_IN");
for (const [dir, mode] of [
  ["uploads", constants.W_OK | constants.R_OK],
  [env.ARTWORK_PATH || "uploads", constants.R_OK],
]) {
  try {
    check((await stat(dir)).isDirectory(), "storage directory");
    await access(dir, mode);
    const rel = path.relative(path.resolve("build"), path.resolve(dir));
    check(
      rel.startsWith(".." + path.sep) || path.isAbsolute(rel),
      "private storage inside build",
    );
  } catch {
    issues.push("private storage access");
  }
}
if (!process.argv.includes("--split")) {
  try {
    const html = await readFile("build/index.html", "utf8");
    const assets = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)];
    check(assets.length > 0, "compiled frontend");
    for (const [, file] of assets)
      await access(path.join("build", file), constants.R_OK);
  } catch {
    issues.push("backend/build assets");
  }
}
if (env.DB_CONNECTION && env.DATABASE) {
  let client;
  try {
    client = new mongoose.mongo.MongoClient(env.DB_CONNECTION + env.DATABASE, {
      serverSelectionTimeoutMS: 6000,
    });
    await client.connect();
    const db = client.db();
    for (const model of [Order, Design, Store, User]) {
      const actual = await db
        .collection(model.collection.name)
        .listIndexes()
        .toArray();
      for (const [key, opts] of model.schema.indexes()) {
        if (!opts.unique && !opts.name?.startsWith("queue_")) continue;
        const match = actual.some(
          (i) =>
            JSON.stringify(i.key) === JSON.stringify(key) &&
            !!i.unique === !!opts.unique &&
            !i.sparse &&
            !i.hidden &&
            JSON.stringify(i.partialFilterExpression) ===
              JSON.stringify(opts.partialFilterExpression),
        );
        check(
          match,
          model.collection.name + " index " + Object.keys(key).join(","),
        );
      }
    }
    const sessions = await db.collection("appsessions").listIndexes().toArray();
    check(
      sessions.some((i) => i.key.expires === 1 && i.expireAfterSeconds === 0),
      "session expiry index",
    );
    const alerts = await db
      .collection("workflowalerts")
      .listIndexes()
      .toArray();
    check(
      alerts.some((i) => i.key.lineId === 1) &&
        alerts.some(
          (i) => i.key.audiences === 1 && i.key.at === -1 && i.key._id === -1,
        ),
      "alert indexes",
    );
  } catch {
    issues.push("MongoDB connectivity, required collections or index access");
  } finally {
    await client?.close();
  }
}
if (issues.length) {
  console.error("Review these checks before rollout", issues);
  process.exitCode = 2;
} else
  console.log(
    "Release configuration and index checks passed. No live SAP request was sent.",
  );
