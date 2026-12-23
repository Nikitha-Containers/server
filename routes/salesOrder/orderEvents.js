import { queueAlerts } from "../alerts.js";
import {invalidateDashboard} from "../design/dashboard.js";
import {has} from "../../middlewares/access.js";
import { invalidateOrders } from "./orderPages.js";
import { invalidateReviews } from "./sapReview.js";

// Generic listeners receive an invalidation only. A signed-in Designing screen
// can subscribe to identifiers until its token expires or it unmounts.
export function subscribe(socket) {
  socket.on("so:subscribe", () => {
    const user=socket.data.user;
    socket.data.orderExpiry=user.department==="Designing" && has(user,"Dashboard") ? user.exp*1000 : 0;
  });
  socket.on("so:unsubscribe",()=>{socket.data.orderExpiry=0;});
}

export function ordersChanged(io,ids) {
  queueAlerts(ids);
  invalidateDashboard("design");
  invalidateOrders();
  invalidateReviews();
  const bounded=ids?.length && ids.length<=200;
  for(const socket of io.of("/").sockets.values()) {
    if(bounded && socket.data.orderExpiry>Date.now()) socket.emit("so:updated",{ids});
    else socket.emit("so:updated");
  }
}
