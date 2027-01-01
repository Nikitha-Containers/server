// The work of a team on an order is a list of clicks. Everything else, such as
// what runs now and for how long, follows from them. The client has the same
// rules in work/workLog.js.
const list = (group) =>
  Object.entries(group || {}).flatMap(([key, v]) => {
    const [name, n] =
      v && typeof v === "object"
        ? [v.name, Number(v.count) || 1]
        : [key, Number(v) || 0];
    return name ? Array.from({ length: n }, (_, i) => `${name} - ${i + 1}`) : [];
  });
export const passes = {
  coating: (c) => [
    ...list(c?.coating?.insideColor).map((x) => "In - " + x),
    ...list(c?.coating?.outsideColor).map((x) => "Out - " + x),
  ],
  printingteam: (c) => [
    ...list(c?.printingColor?.normalColor),
    ...list(c?.printingColor?.splColor),
  ],
  varnish: (c) => list(c?.varnish?.varnish),
};
export const stepKey = (component, process) => component + "/" + process;

export function replay(events) {
  const steps = {};
  for (const e of events || []) {
    const s = (steps[e.step] ??= { status: "new" });
    if (e.action === "stop") s.was = s.status;
    s.status = {
      wash: "wash",
      run: "run",
      stop: "stop",
      go: s.was,
      finish: "count",
      count: "done",
    }[e.action];
    s.machine = e.machine ?? s.machine;
  }
  return steps;
}
const from = {
  wash: ["new"],
  run: ["new", "wash"],
  stop: ["wash", "run"],
  go: ["stop"],
  finish: ["run"],
  count: ["count"],
};
export const busy = (s) => ["wash", "run", "count"].includes(s.status);
// Why this click is not possible now, if so.
export function clickError(events, action, step) {
  const steps = replay(events);
  if (!from[action]?.includes(steps[step]?.status ?? "new"))
    return "Someone else already changed this. Look at the steps again.";
  const other = Object.entries(steps).find(([k, s]) => k !== step && busy(s));
  return other
    ? `Finish or stop ${other[0].replace("/", ", ")} first.`
    : null;
}
