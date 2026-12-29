import { observe, ready, handleError } from "./middlewares/operations.js";
import alerts from "./routes/alerts.js";
import { management } from "./routes/management.js";
import { admin } from "./middlewares/access.js";
import protect, {
  socketAuth,
  watchSession,
} from "./middlewares/authMiddleware.js";
import { allow, rules } from "./middlewares/access.js";
import { protectedFiles } from "./middlewares/files.js";
import { subscribe } from "./routes/salesOrder/orderEvents.js";
import dotenv from "dotenv";
dotenv.config();
import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";

import cors from "cors";
// import adminRoutes from "./routes/admin/adminRoutes.js";
import userRoutes from "./routes/User/userRoutes.js";
import SO_Routes from "./routes/salesOrder/SO_Routes.js";
import sapFetchRoutes from "./routes/salesOrder/sapFetchRoutes.js";
import DesignRoutes from "./routes/design/designRoutes.js";
import artworkRoutes from "./routes/design/artworkUploads.js";
import StoreRoutes from "./routes/stores/storeDataRoutes.js";
import MachineRoutes from "./routes/machine/machineRoutes.js";
import EmployeeRoutes from "./routes/employee/employeeRoutes.js";
import path from "path";

const { ARTWORK_PATH } = process.env;

if (!process.env.JWT_SECRET?.trim()) throw new Error("JWT_SECRET required");
const app = express();
app.disable("x-powered-by");
export const httpServer = createServer(app);

// Socket.IO — export so routes can use it
export const io = new Server(httpServer, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

app.locals.io = io;
io.use(socketAuth);
io.on("connection", (socket) => {
  watchSession(socket);
  subscribe(socket);
});

// Middleware
app.use(observe);
app.get("/health/live", (_, res) =>
  res.set("Cache-Control", "no-store").json({ live: true }),
);
app.get("/health/ready", ready);
app.use("/store/save", express.json({ limit: "5mb" }));
app.use(express.json());
app.use(cors());

// Multer Config
app.use("/uploads", protectedFiles("uploads"));

// ArtWork Image Local Path Connection
app.use("/artworkImages", protectedFiles(ARTWORK_PATH || "uploads"));

// Routes
// app.use("/admin", adminRoutes);
app.use("/user", userRoutes);
app.use("/sap", sapFetchRoutes);
app.use("/salesorder", protect, allow(rules.salesorder), SO_Routes);
app.use("/alerts", protect, alerts);
app.get("/management", protect, allow(admin), management);
app.use("/design", protect, allow(rules.design), DesignRoutes);
app.use("/artwork", protect, artworkRoutes(io));
app.use("/store", protect, allow(rules.store), StoreRoutes);
app.use("/machine", protect, allow(rules.machine), MachineRoutes);
app.use("/employee", protect, allow(rules.employee), EmployeeRoutes);

app.use(
  [
    "/user",
    "/sap",
    "/salesorder",
    "/alerts",
    "/management",
    "/design",
    "/artwork",
    "/store",
    "/machine",
    "/employee",
    "/health",
  ],
  (_req, res) => res.status(404).json({ message: "API route not found." }),
);
app.use(express.static(path.join(process.cwd(), "build")));
app.use((req, res, next) => {
  if (
    !["GET", "HEAD"].includes(req.method) ||
    req.path.startsWith("/assets/") ||
    !req.accepts("html")
  )
    return res.sendStatus(404);
  res
    .set("Cache-Control", "no-cache")
    .sendFile(path.join(process.cwd(), "build", "index.html"), (err) => {
      if (err) next(err);
    });
});
app.use(handleError);
