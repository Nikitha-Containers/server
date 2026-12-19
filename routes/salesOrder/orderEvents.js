import jwt from "jsonwebtoken";
import { invalidateOrders } from "./orderPages.js";
import { invalidateReviews } from "./sapReview.js";

// Generic listeners receive an invalidation only. A signed-in Designing screen
// can subscribe to identifiers until its token expires or it unmounts.
export function subscribe(socket) {
  socket.on("so:subscribe", token => {
    try {
      const user = jwt.verify(token, process.env.JWT_SECRET);
      socket.data.orderExpiry = user.department === "Designing" ? user.exp * 1000 : 0;
    } catch { socket.data.orderExpiry=0; }
  });
  socket.on("so:unsubscribe",()=>{socket.data.orderExpiry=0;});
}

export function ordersChanged(io,ids) {
  invalidateOrders();
  invalidateReviews();
  const bounded=ids?.length && ids.length<=200;
  for(const socket of io.of("/").sockets.values()) {
    if(bounded && socket.data.orderExpiry>Date.now()) socket.emit("so:updated",{ids});
    else socket.emit("so:updated");
  }
}
