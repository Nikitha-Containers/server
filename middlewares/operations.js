import { randomUUID } from "node:crypto";
import mongoose from "mongoose";

export function observe(req, res, next) {
  const requestId = randomUUID(),
    start = performance.now();
  res.locals.requestId = requestId;
  res.set("X-Request-ID", requestId);
  res.once("finish", () => {
    const elapsed = Math.round(performance.now() - start);
    if (
      res.statusCode < 500 &&
      elapsed < 1000 &&
      process.env.REQUEST_LOG !== "1"
    )
      return;
    // Only log matched route templates and fixed API names, never private URLs.
    const api = req.originalUrl.split(/[/?]/)[1];
    const group = [
      "design",
      "alerts",
      "management",
      "user",
      "employee",
      "store",
      "machine",
      "salesorder",
      "sap",
      "health",
    ].includes(api)
      ? api
      : "other";
    console.info(
      JSON.stringify({
        at: new Date(),
        requestId,
        method: req.method,
        group,
        route: req.route?.path || "unmatched",
        status: res.statusCode,
        ms: elapsed,
      }),
    );
  });
  next();
}
export async function ready(req, res) {
  res.set("Cache-Control", "no-store");
  try {
    if (mongoose.connection.readyState !== 1) throw new Error();
    await mongoose.connection.db.command({ ping: 1 }, { timeoutMS: 2500 });
    res.json({ ready: true });
  } catch {
    res.status(503).json({ ready: false });
  }
}
export function handleError(err, req, res, next) {
  if (res.headersSent) return next(err);
  const code =
    err.code === 11000
      ? 409
      : err.status === 413 || err.code === "LIMIT_FILE_SIZE"
        ? 413
        : ["CastError", "ValidationError", "MulterError"].includes(err.name) ||
            err.status === 400
          ? 400
          : err.status === 404
            ? 404
            : 500;
  const message =
    {
      400: "Invalid data or unsupported file.",
      404: "Resource not found.",
      409: "Duplicate record. Refresh and check the existing data.",
      413: "Upload or request exceeds the size limit.",
    }[code] || "Unable to complete request.";
  res.status(code).json({
    success: false,
    message,
    error: message,
    requestId: res.locals.requestId,
  });
}
