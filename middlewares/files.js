import express from "express";
import path from "node:path";
import protect from "./authMiddleware.js";
import { allow, rules } from "./access.js";

export function protectedFiles(directory) {
  const router = express.Router();
  router.use(protect, allow(rules.files));
  router.get("/:name", (req, res) => {
    const name = req.params.name;
    if (
      !name ||
      /[\\/:\x00-\x1f]/.test(name) ||
      name.startsWith(".") ||
      !/\.(png|jpe?g|gif|webp|bmp|tiff?|pdf)$/i.test(name)
    )
      return res.sendStatus(404);
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    res.sendFile(
      name,
      { root: path.resolve(directory), cacheControl: false, dotfiles: "deny" },
      (err) => {
        if (err && !res.headersSent) res.sendStatus(404);
      },
    );
  });
  router.use((req, res) => res.sendStatus(404));
  return router;
}
