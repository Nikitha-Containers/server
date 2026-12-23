import express from "express";
import Store from "../../models/stores/storeDataExcel.js";
const router = express.Router();
// Serialize the check and insert on the supported single-process server.
let previous = Promise.resolve();
router.post("/save", async (req, res) => {
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || !rows.length)
    return res.status(400).json({ message: "No rows to save." });
  const numbers = rows.map((r) => r?.doc_no);
  if (
    numbers.some(
      (n) =>
        !["string", "number"].includes(typeof n) ||
        !String(n).trim() ||
        !Number.isFinite(Number(n)),
    )
  )
    return res.status(400).json({ message: "Invalid document number." });
  const unique = new Set(numbers.map(Number));
  if (unique.size !== rows.length)
    return res
      .status(400)
      .json({ message: "Duplicate document number in this file." });
  const work = previous.then(async () => {
    if (await Store.exists({ doc_no: { $in: [...unique] } })) return false;
    const clean = rows.map(
      ({ doc_no, doc_date, size, location, quantity, price, total_value }) => ({
        doc_no,
        doc_date,
        size,
        location,
        quantity,
        price,
        total_value,
      }),
    );
    await Store.insertMany(clean);
    return true;
  });
  previous = work.catch(() => {});
  if (!(await work))
    return res
      .status(409)
      .json({ message: "A document number already exists. Check the sheet." });
  res.json({ message: "Saved successfully" });
});
router.get("/data", async (req, res) => {
  res.json({
    success: true,
    message: "Data get successfully",
    data: await Store.find().lean(),
  });
});
export default router;
