const clean = (v) => (v == null || v === "NULL" ? "" : String(v));
const lower = (v) => clean(v).trim().toLowerCase();
// One name for the SAP file name and extension. Empty when SAP has no file.
export const artworkName = (row) => {
  const name = clean(row?.file_name),
    ext = clean(row?.file_ext);
  return name.trim() && ext.trim() ? name + "." + ext : "";
};

export function sapArtwork(row) {
  const name = artworkName(row);
  return name
    ? {
        source: "SAP",
        key: "SAP:" + lower(name),
        name,
        src: "/artworkImages/" + encodeURIComponent(name),
      }
    : null;
}
export const uploadedArtwork = (u) =>
  u?.file
    ? {
        source: "UPLOAD",
        key: "UPLOAD:" + u.file,
        name: u.name,
        src: "/uploads/" + u.file,
        at: u.at,
        by: u.by,
        reason: u.reason,
      }
    : null;

// The artwork an order should use: a manual upload first, then the SAP file.
export const orderArtwork = (order) =>
  uploadedArtwork(order?.artwork_upload) || sapArtwork(order);
// The artwork the design uses since Designing completed it.
export const designArtwork = (design) =>
  uploadedArtwork(design?.artworkUpload) || sapArtwork(design);
export const snapshotArtwork = (order) => ({
  file_name: clean(order.file_name),
  file_ext: clean(order.file_ext),
  artworkUpload: order.artwork_upload || null,
});

export const artworkOpen = (order, design) =>
  Boolean(
    order &&
      order.status === 1 &&
      !order.sap_cancelled &&
      design?.dispatch_status !== 2,
  );
// After Designing completes, departments keep the file saved on the design.
export const artworkInUse = (order, design) =>
  design?.design_status === 2 || !order
    ? designArtwork(design)
    : orderArtwork(order);
// SAP has another file than the one in use. Planning decides which one to use.
export const artworkChanged = (order, design) =>
  artworkOpen(order, design) &&
  design?.design_status === 2 &&
  (orderArtwork(order)?.key || "") !== (designArtwork(design)?.key || "") &&
  !(
    order.artwork_kept != null &&
    !order.artwork_upload &&
    lower(artworkName(order)) === lower(order.artwork_kept)
  );
// SAP received another file after this order got a manual upload.
export const sapReplaced = (order) =>
  Boolean(
    order?.artwork_upload?.file &&
      artworkName(order) &&
      lower(artworkName(order)) !== lower(order.artwork_upload.sap),
  );
