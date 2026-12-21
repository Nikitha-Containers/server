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
  console.log("Client connected:", socket.id);
  socket.on("disconnect", () => {
    console.log(" Client disconnected:", socket.id);
  });
});

// Middleware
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
app.use("/design", protect, allow(rules.design), DesignRoutes);
app.use("/store", protect, allow(rules.store), StoreRoutes);
app.use("/machine", protect, allow(rules.machine), MachineRoutes);
app.use("/employee", protect, allow(rules.employee), EmployeeRoutes);

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const invalid =
    err.name === "MulterError" ||
    err.status === 400 ||
    err.name === "ValidationError";
  res.status(invalid ? 400 : 500).json({
    message: invalid
      ? "Invalid data or unsupported file."
      : "Unable to complete request.",
  });
});

app.use(express.static(path.join(process.cwd(), "build")));

app.use((req, res) => {
  res.sendFile(path.join(process.cwd(), "build", "index.html"));
});
