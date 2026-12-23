const valid = (n) => Number.isSafeInteger(n) && n >= 0;
export function quantityError(patch, current) {
  for (const field of ["fabrication_work_details", "dispatch_work_details"]) {
    const units = patch[field]?.units;
    if (units == null) continue;
    if (!valid(units)) return "Enter a non-negative whole number of units.";
    const completed = current?.fabrication_work_details?.units;
    if (
      field === "dispatch_work_details" &&
      valid(completed) &&
      units > completed
    )
      return "Dispatched units cannot exceed recorded finished units.";
  }
  const stock = patch.planning_work_details?.availableSheets;
  if (
    stock != null &&
    (typeof stock !== "object" ||
      Array.isArray(stock) ||
      Object.entries(stock).some(
        ([k, v]) => !Object.hasOwn(current?.components || {}, k) || !valid(v),
      ))
  )
    return "Check available sheets for each component.";
  return null;
}
