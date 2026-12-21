import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { safeName } from "./access.js";

fs.mkdirSync("uploads", { recursive: true });
const storage = multer.diskStorage({
  destination: "uploads",
  filename: (_req, file, cb) =>
    cb(null, randomUUID() + path.extname(file.originalname).toLowerCase()),
});
export const uploadComp = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024, files: 16, fields: 80 },
  fileFilter(req, file, cb) {
    if (
      req.user.department !== "Designing" ||
      !safeName(file.fieldname) ||
      !/^\.(png|jpe?g|gif|webp|bmp|tiff?|pdf)$/i.test(
        path.extname(file.originalname),
      )
    ) {
      return cb(
        Object.assign(new Error("Unsupported upload"), { status: 400 }),
      );
    }
    cb(null, true);
  },
});
