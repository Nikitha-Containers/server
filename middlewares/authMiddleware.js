import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import User from "../models/User/userSchema.js";

const Session = mongoose.model(
  "AppSession",
  new mongoose.Schema({
    _id: String,
    user: { type: mongoose.Schema.Types.ObjectId, required: true },
    expires: { type: Date, expires: 0, required: true },
  }),
);
const options = { issuer: "nikita", audience: "nikita-client" };
export async function issue(user) {
  const id = randomUUID();
  const token = jwt.sign(
    {
      userID: user.userID,
      empID: user.empID,
      role: user.loginType,
      department: user.department,
      empName: user.empName,
      version: user.sessionVersion ?? 0,
    },
    process.env.JWT_SECRET,
    {
      ...options,
      subject: String(user._id),
      jwtid: id,
      algorithm: "HS256",
      expiresIn: process.env.EXPIRES_IN || "8h",
    },
  );
  await Session.create({
    _id: id,
    user: user._id,
    expires: new Date(jwt.decode(token).exp * 1000),
  });
  return token;
}
export async function authenticate(token) {
  let claims;
  try {
    claims = jwt.verify(token, process.env.JWT_SECRET, {
      ...options,
      algorithms: ["HS256"],
    });
  } catch {
    return null;
  }
  if (!claims.jti || !claims.sub || !Number.isFinite(claims.exp)) return null;
  const [user, session] = await Promise.all([
    User.findById(claims.sub)
      .select(
        "status sessionVersion userID empID department loginType sidemenus empName",
      )
      .lean(),
    Session.exists({
      _id: claims.jti,
      user: claims.sub,
      expires: { $gt: new Date() },
    }),
  ]);
  if (
    !session ||
    !user ||
    user.status !== 1 ||
    user.empID !== claims.empID ||
    user.userID !== claims.userID ||
    (user.sessionVersion ?? 0) !== claims.version ||
    user.loginType !== claims.role ||
    user.department !== claims.department
  )
    return null;
  return { ...user, role: user.loginType, jti: claims.jti, exp: claims.exp };
}
export default async function protect(req, res, next) {
  try {
    const token = /^Bearer (\S+)$/i.exec(req.get("authorization") || "")?.[1];
    const user = token && (await authenticate(token));
    if (!user)
      return res
        .status(401)
        .json({ message: "Session expired. Sign in again." });
    req.user = user;
    res.set("Cache-Control", "private, no-store");
    return next();
  } catch {
    return res.status(503).json({ message: "Session check unavailable" });
  }
}
export function disconnect(io, match) {
  if (!io) return;
  for (const socket of io.of("/").sockets.values()) {
    if (socket.data.user && match(socket.data.user)) socket.disconnect(true);
  }
}
export async function logout(req, res) {
  await Session.deleteOne({ _id: req.user.jti });
  disconnect(req.app.locals.io, (u) => u.jti === req.user.jti);
  res.sendStatus(204);
}
export async function socketAuth(socket, next) {
  try {
    const user = await authenticate(socket.handshake.auth?.token);
    if (!user) return next(new Error("Session expired"));
    socket.data.user = user;
    next();
  } catch {
    next(new Error("Session unavailable"));
  }
}
export function watchSession(socket) {
  const token = socket.handshake.auth.token;
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (!(await authenticate(token))) socket.disconnect(true);
    } catch {
      socket.disconnect(true);
    } finally {
      checking = false;
    }
  }, 30000);
  const remaining = socket.data.user.exp * 1000 - Date.now();
  const expiry =
    remaining <= 2147483647
      ? setTimeout(() => socket.disconnect(true), Math.max(0, remaining))
      : null;
  socket.once("disconnect", () => {
    clearInterval(timer);
    clearTimeout(expiry);
  });
}
