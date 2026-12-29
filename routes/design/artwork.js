import Order from "../../models/salesOrder/SO_Schema.js";
import Design from "../../models/design/designSchema.js";
import { artworkView, designFields } from "./artworkView.js";

export const loadArtwork = (unique_id, extra = "") =>
  Promise.all([
    Order.findOne({ unique_id })
      .select(
        "unique_id status sap_cancelled saleorder_no item_line_no customer_name item_description file_name file_ext artwork_upload artwork_kept artwork_info plain_or_printed " +
          extra,
      )
      .lean(),
    Design.findOne({ unique_id }).select(designFields).lean(),
  ]);

export function installArtwork(router) {
  router.get("/artwork/:id", async (req, res) => {
    if (req.params.id.length > 160) return res.sendStatus(400);
    const [order, design] = await loadArtwork(req.params.id);
    if (!order && !design)
      return res.status(404).json({ message: "Sales order not found" });
    res
      .set("Cache-Control", "no-store")
      .json(artworkView(order, design, req.user));
  });
}
