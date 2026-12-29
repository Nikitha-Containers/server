import { mayUploadArtwork, stages } from "../../middlewares/access.js";
import {
  artworkChanged,
  artworkInUse,
  artworkOpen,
  orderArtwork,
  sapArtwork,
  sapReplaced,
} from "./artworkFile.js";

export const designFields =
  "unique_id file_name file_ext artworkUpload +artworkEvents " +
  [...stages.values()].map((k) => k + "_status").join(" ");
export function stageOf(design) {
  const step = [...stages].find(([, k]) => design?.[k + "_status"] !== 2);
  return step ? step[0].replace("Flim", "Film") : "Dispatched";
}
export function artworkView(order, design, user) {
  const settled = design?.design_status === 2;
  const changed = artworkChanged(order, design);
  return {
    current: artworkInUse(order, design),
    next: changed ? orderArtwork(order) : null,
    changed,
    plain: /^\s*plain\s*$/i.test(order?.plain_or_printed || ""),
    sap: sapArtwork(order),
    sapReplaced: artworkOpen(order, design) && sapReplaced(order),
    settled,
    stage: stageOf(design),
    canUpload: artworkOpen(order, design) && mayUploadArtwork(user),
    // The last upload or change by Planning, shown to every department.
    info: order?.artwork_info || null,
  };
}
