import express from "express";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import speakeasy from "speakeasy";
import User from "../../models/User/userSchema.js";
import protect, {
  issue,
  logout,
  disconnect,
} from "../../middlewares/authMiddleware.js";
import { admin, allow, validGrant } from "../../middlewares/access.js";

const router = express.Router();
const deny = (res) =>
  res.status(401).json({ message: "Invalid credentials or inactive account." });
const text = (v) => typeof v === "string" && Boolean(v.trim());
const bad = (res) =>
  res
    .status(400)
    .json({ message: "Invalid user details or department permissions." });
async function signedIn(user, res) {
  const token = await issue(user);
  res.json({
    success: true,
    token,
    adminID: user.empID,
    access: user.department,
    sidemenus: user.sidemenus,
  });
}

// Bound password retries per employee in this process. Successful login clears the counter.
const attempts = new Map();
const sweep = setInterval(() => {
  for (const [id, item] of attempts)
    if (item.until <= Date.now()) attempts.delete(id);
}, 60000);
sweep.unref();
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
router.post("/login", async (req, res) => {
  const { empID, password } = req.body || {};
  if (!text(empID) || !text(password) || empID.length > 128) return deny(res);
  let entry = attempts.get(empID);
  if (!entry || entry.until <= Date.now()) {
    if (attempts.size >= 10000)
      return res.status(429).json({ message: "Please retry later." });
    entry = { count: 0, until: Date.now() + 300000 };
    attempts.set(empID, entry);
  }
  if (++entry.count > 10)
    return res
      .status(429)
      .json({ message: "Too many attempts. Try again in five minutes." });
  const user = await User.findOne({ empID, status: 1 }).select(
    "+password +sessionVersion",
  );
  if (!user || !(await user.comparePassword(password))) return deny(res);
  attempts.delete(empID);
  if (user.loginType !== "Admin") return signedIn(user, res);
  const challenge = randomUUID();
  const result = await User.updateOne(
    { _id: user._id, status: 1, password: user.password, loginType: "Admin" },
    {
      $set: {
        otpChallenge: challenge,
        otpExpires: new Date(Date.now() + 180000),
        otpAttempts: 0,
      },
    },
  );
  if (!result.matchedCount) return deny(res);
  res.json({
    success: true,
    requiredOTP: true,
    adminID: user.empID,
    challenge,
  });
});
router.post("/verify-otp", async (req, res) => {
  const { empID, challenge, otp } = req.body || {};
  const expired = () =>
    res
      .status(401)
      .json({ message: "Sign in again to request a new code.", restart: true });
  if (
    !text(empID) ||
    !text(challenge) ||
    typeof otp !== "string" ||
    !/^\d{6}$/.test(otp)
  )
    return expired();
  const filter = {
    empID,
    loginType: "Admin",
    status: 1,
    otpChallenge: challenge,
    otpExpires: { $gt: new Date() },
  };
  const user = await User.findOneAndUpdate(
    { ...filter, otpAttempts: { $lt: 5 } },
    { $inc: { otpAttempts: 1 } },
    { new: true },
  ).select("+authCode +otpAttempts");
  if (!user?.authCode) return expired();
  const time = Math.floor(Date.now() / 1000);
  const match = speakeasy.totp.verifyDelta({
    secret: user.authCode,
    encoding: "base32",
    token: otp,
    time,
    window: 1,
  });
  if (!match)
    return user.otpAttempts >= 5
      ? expired()
      : res.status(401).json({ message: "Invalid OTP. Please try again." });
  const counter = Math.floor(time / 30) + match.delta;
  const verified = await User.findOneAndUpdate(
    {
      ...filter,
      _id: user._id,
      otpExpires: { $gt: new Date() },
      $or: [
        { otpCounter: { $exists: false } },
        { otpCounter: { $lt: counter } },
      ],
    },
    {
      $unset: { otpChallenge: 1, otpExpires: 1, otpAttempts: 1 },
      $set: { otpCounter: counter },
    },
    { new: true },
  ).select("+sessionVersion");
  if (!verified)
    return res
      .status(401)
      .json({ message: "Use the next authenticator code." });
  return signedIn(verified, res);
});
router.post("/logout", protect, logout);
router.use(protect, allow(admin));
function details(body) {
  if (!body || !validGrant(body.department, body.pages)) return null;
  const fields = ["empID", "email", "empName", "ipAddress", "department"];
  if (!fields.every((k) => text(body[k]))) return null;
  const data = Object.fromEntries(fields.map((k) => [k, body[k].trim()]));
  data.sidemenus = [...new Set(body.pages)].join(",");
  return data;
}
router.post("/register", async (req, res) => {
  const data = details(req.body);
  if (
    !data ||
    !text(req.body.password) ||
    (req.body.loginType && req.body.loginType !== "User")
  )
    return bad(res);
  await User.create({
    ...data,
    password: req.body.password,
    loginType: "User",
  });
  res.status(201).json({ success: true, message: "User created successfully" });
});
router.get("/all", async (req, res) => {
  const allUsers = await User.find({ loginType: "User" }).select(
    "userID empID email empName ipAddress department sidemenus status",
  );
  res.json({ success: true, allUsers });
});
async function mutate(req, res, changes, message) {
  const target = { userID: Number(req.params.userID), loginType: "User" };
  if (!Number.isSafeInteger(target.userID)) return bad(res);
  const user = changes
    ? await User.findOneAndUpdate(
        target,
        { $set: changes, $inc: { sessionVersion: 1 } },
        { new: true, runValidators: true },
      )
    : await User.findOneAndDelete({ ...target, status: 0 });
  if (!user)
    return res.status(404).json({ message: "No eligible user found." });
  disconnect(req.app.locals.io, (u) => u.userID === target.userID);
  res.json({ success: true, message });
}
router.put("/:userID", async (req, res) => {
  const body = req.body?.updateData;
  const data = details(body);
  if (!data) return bad(res);
  if (body.password) {
    if (!text(body.password)) return bad(res);
    data.password = await bcrypt.hash(body.password, 10);
  }
  return mutate(req, res, data, "User updated successfully");
});
router.put("/:userID/deactivate", (req, res) =>
  mutate(req, res, { status: 0 }, "User deactivated successfully"),
);
router.put("/:userID/activate", (req, res) =>
  mutate(req, res, { status: 1 }, "User activated successfully"),
);
router.delete("/:userID", (req, res) =>
  mutate(req, res, null, "User deleted permanently"),
);
router.use((err, req, res, next) => {
  if (err.code === 11000)
    return res
      .status(409)
      .json({ message: "Employee ID or email already exists." });
  next(err);
});
export default router;
