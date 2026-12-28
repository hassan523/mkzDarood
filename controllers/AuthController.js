import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";
import { generateAccessToken, generateRefreshToken, generateOTP } from "../utils/TokenGenerator.js";
import UserModel from "../models/UserSchema.js";
import autoMailer from "../utils/AutoMailer.js";
import mongoose from "mongoose";
import AdminModel from "../models/AdminSchema.js";
import ExtractRelativeFilePath from "../middlewares/ExtractRelativePath.js";
import OtpVerificationModel from "../models/UserOtpVerification.js";
import { v2 as cloudinary } from "cloudinary";
import SendGridMailer from "../utils/SendGridMailer.js";
import SearchQuery from "../utils/SearchQuery.js";

const MAX_ATTEMPTS = 5;
const attempts = new Map(); // single server instance ke liye
const collation = { locale: "en", strength: 2 }; // email case-insensitive
const keyFor = (user) => `delete:${user.email}`; // password-reset OTP se alag

const readEmail = (body) => (typeof body?.email === "string" ? body.email.trim() : "");

// REGISTER
// METHOD : POST
// ENDPOINT: /api/register
const register = async (req, res, next) => {
  try {
    const { username, email, phone, password, deviceId, role } = req.body;

    const findOtp = await OtpVerificationModel.findOne({ identifier: email });
    if (findOtp) {
      await OtpVerificationModel.findOneAndDelete({ identifier: email });
    }

    const existingUser =
      (await UserModel.findOne({
        email,
      })) ||
      (await AdminModel.findOne({
        email,
      }));
    if (existingUser) {
      return res.status(400).json({ message: "Username or email already taken" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    if (role === "Admin") {
      const validateAdmin = await AdminModel.find();
      if (validateAdmin.length !== 0) {
        return res.status(400).json({ message: "There can only be one admin" });
      }
      const newUser = new AdminModel({
        username,
        email,
        phone,
        password: hashedPassword,
      });

      await newUser.save();

      // Generate tokens
      const accessToken = generateAccessToken(newUser);
      const refreshToken = generateRefreshToken(newUser, deviceId || "Web");
      newUser.refreshTokens.push({
        token: refreshToken,
        deviceId: deviceId || "Web",
      });
      await newUser.save();

      const userDetails = {
        username: newUser.username,
        email: newUser.email,
        role: newUser.role,
        _id: newUser._id,
      };

      // Return tokens
      return res.status(201).json({
        message: "User registered successfully",
        accessToken,
        refreshToken,
        user: userDetails,
      });
    } else if (role === "User") {
      const otp = generateOTP();
      const otpExpire = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

      SendGridMailer({
        to: email,
        subject: "Email Verification OTP",
        id: "signup-template",
        variable: {
          first_name: "New User",
          signup_code: otp,
        },
      });

      const createUserOtp = new OtpVerificationModel({
        identifier: email,
        otp: otp,
        otpExpire: otpExpire,
      });

      await createUserOtp.save();

      res.status(201).json({
        message: "Otp sent to your email",
      });
    }
  } catch (err) {
    next(err);
  }
};

// LOGIN
// METHOD : POST
// ENDPOINT: /api/login
const login = async (req, res, next) => {
  try {
    const { identifier, password, deviceId } = req.body;

    const user =
      (await UserModel.findOne({
        email: identifier,
      })) ||
      (await AdminModel.findOne({
        email: identifier,
      }));

    if (!user) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const isPasswordMatch = await bcrypt.compare(password, user.password);
    if (!isPasswordMatch) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const accessToken = generateAccessToken(user, deviceId);
    const refreshToken = generateRefreshToken(user, deviceId);

    user.refreshTokens = user.refreshTokens.filter((entry) => entry.deviceId !== deviceId);

    user.refreshTokens.push({
      token: refreshToken,
      deviceId: deviceId,
    });
    await user.save();

    res.status(200).json({ accessToken, refreshToken, user: user });
  } catch (err) {
    next(err);
  }
};

// REFRESH
// METHOD : POST
// ENDPOINT: /api/refresh
const refreshToken = async (req, res) => {
  const { token, deviceId } = req.body;

  if (!token) {
    return res.status(403).json({ message: "Refresh token is required" });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);

    const user = (await UserModel.findById(decoded.id)) || (await AdminModel.findById(decoded.id));

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const matchToken = user.refreshTokens.find((entry) => entry.token === token);

    if (!matchToken) {
      return res.status(403).json({ message: "Invalid refresh token" });
    }

    const accessToken = generateAccessToken(user, deviceId);

    res.status(200).json({ accessToken });
  } catch (err) {
    res.status(403).json({ message: "Invalid refresh token" });
  }
};

// LOGOUT (Invalidate refresh token)
// METHOD : POST
// ENDPOINT: /api/logout
const logout = async (req, res) => {
  const { token, deviceId } = req.body;

  if (!token) {
    return res.status(400).json({ message: "Refresh token is required" });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);

    const user = (await UserModel.findById(decoded.id)) || (await AdminModel.findById(decoded.id));

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // ✅ Remove the matching refresh token by token and optionally deviceId
    user.refreshTokens = user.refreshTokens.filter((entry) => entry.token !== token && (!deviceId || entry.deviceId !== deviceId));

    await user.save();

    res.status(200).json({ message: "Logged out successfully" });
  } catch (err) {
    res.status(403).json({ message: "Invalid refresh token" });
  }
};

// FORGET PASSWORD
// METHOD: POST
// ENDPOINT: /api/forget-password
const forgetPassword = async (req, res, next) => {
  try {
    const { identifier, type } = req.body;

    if (!type || type === "") {
      return res.status(400).json({ message: "Type Field is required" });
    }

    const otp = generateOTP();
    const otpExpire = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
    console.log({ identifier, type });
    if (type === "signup") {
      console.log({ identifier, type }, "From signup");
      const findOtp = await OtpVerificationModel.findOne({ identifier: identifier });
      if (findOtp) {
        await OtpVerificationModel.findOneAndDelete({ identifier: identifier });
      }
      const createUserOtp = new OtpVerificationModel({
        identifier: identifier,
        otp: otp,
        otpExpire: otpExpire,
      });
      await createUserOtp.save();

      SendGridMailer({
        to: identifier,
        subject: "Email Verification OTP",
        id: "signup-template",
        variable: {
          first_name: "New User",
          signup_code: otp,
        },
      });

      res.status(200).json({ message: "OTP sent to your email.", identifier });
    }
    if (type === "otp") {
      const user =
        (await UserModel.findOne({
          email: identifier,
        })) ||
        (await AdminModel.findOne({
          email: identifier,
        }));

      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      user.otp = otp;
      user.otpExpire = otpExpire;
      await user.save();

      SendGridMailer({
        to: identifier,
        subject: "Your email verification code",
        id: "verification-code",
        variable: {
          first_name: user.username,
          otp_code: otp,
        },
      });

      res.status(200).json({ message: "OTP sent to your email.", identifier });
    }
  } catch (err) {
    next(err);
  }
};

// VERIFY OTP
// METHOD: POST
// ENDPOINT: /api/verify-otp
const verifyOtp = async (req, res, next) => {
  try {
    const { identifier, otp, type } = req.body;

    if (!type || type === "") {
      return res.status(400).json({ message: "Type Field is required" });
    }

    if (type === "signup") {
      const { username, email, phone, password, deviceId } = req.body;

      if (!username || !email || !phone || !password || !deviceId) {
        return res.status(400).json({ message: "Please fill all the required fields" });
      }

      if (username === "" || email === "" || phone === "" || password === "" || deviceId === "") {
        return res.status(400).json({ message: "Please fill all the required fields" });
      }

      const findOtp = await OtpVerificationModel.findOne({ identifier: identifier });
      if (!findOtp) {
        return res.status(404).json({ message: "Otp not found" });
      }
      if (!findOtp.otp || !findOtp.otpExpire) {
        return res.status(400).json({ message: "No OTP requested." });
      }
      if (findOtp.otp !== otp) {
        return res.status(400).json({ message: "Invalid OTP." });
      }
      if (findOtp.otpExpire < new Date()) {
        return res.status(400).json({ message: "OTP expired." });
      }

      const hashedPassword = await bcrypt.hash(password, 10);

      const newUser = new UserModel({
        username,
        email,
        phone,
        password: hashedPassword,
        role: "User",
      });

      await newUser.save();

      // Generate tokens
      const accessToken = generateAccessToken(newUser);
      const refreshToken = generateRefreshToken(newUser, deviceId || "Web");
      newUser.refreshTokens.push({
        token: refreshToken,
        deviceId: deviceId || "Web",
      });
      await newUser.save();

      const userDetails = {
        username: newUser.username,
        email: newUser.email,
        role: newUser.role,
        _id: newUser._id,
      };

      await OtpVerificationModel.findOneAndDelete({ identifier: identifier });

      return res.status(200).json({ accessToken, refreshToken, user: newUser });
    } else if (type === "otp") {
      const user =
        (await UserModel.findOne({
          email: identifier,
        })) ||
        (await AdminModel.findOne({
          email: identifier,
        }));

      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      if (!user.otp || !user.otpExpire) {
        return res.status(400).json({ message: "No OTP requested." });
      }
      if (user.otp !== otp) {
        return res.status(400).json({ message: "Invalid OTP." });
      }
      if (user.otpExpire < new Date()) {
        return res.status(400).json({ message: "OTP expired." });
      }
      return res.status(200).json({ message: "OTP verified.", identifier, otp });
    } else {
      res.status(400).json({ message: "Invalid Request" });
    }
  } catch (err) {
    next(err);
  }
};

// CHANGE PASSWORD
// METHOD: POST
// ENDPOINT: /api/change-password
const changePassword = async (req, res, next) => {
  try {
    const { identifier, otp, newPassword } = req.body;
    const user = await UserModel.findOne({
      email: identifier,
    });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    if (!user.otp || !user.otpExpire) {
      return res.status(400).json({ message: "No OTP requested." });
    }
    if (user.otp !== otp) {
      return res.status(400).json({ message: "Invalid OTP." });
    }
    if (user.otpExpire < new Date()) {
      return res.status(400).json({ message: "OTP expired." });
    }
    user.password = await bcrypt.hash(newPassword, 10);
    user.otp = null;
    user.otpExpire = null;
    await user.save();
    res.status(200).json({ message: "Password changed successfully." });
  } catch (err) {
    next(err);
  }
};

// GET PROFILE
// METHOD: GET
// ENDPOINT: /api/profile/:id
const HandleGetProfile = async (req, res, next) => {
  try {
    const { id } = req.params;

    const user = (await UserModel.findById(id)) || (await AdminModel.findById(id));

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.status(200).json({ profile: user });
  } catch (error) {
    console.log(error);
    next(error);
  }
};

// UPDATE PROFILE
// METHOD: PATCH
// ENDPOINT: /api/update-profile/:id
const HandleUpdateProfile = async (req, res, next) => {
  try {
    const { id } = req.params;

    let user = await UserModel.findById(id);
    let model = UserModel;

    if (!user) {
      user = await AdminModel.findById(id);
      model = AdminModel;
    }

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const { oldPassword, newPassword } = req.body;

    const profilePicture = req?.files?.profilePicture;
    const uploadResult = profilePicture
      ? await cloudinary.uploader.upload(profilePicture.tempFilePath, {
          resource_type: "image",
          folder: `profiles`,
        })
      : "";

    const updatedFields = {};

    const { country, city, username, phone, countryCode } = req.body;

    if (profilePicture) {
      updatedFields.profilePicture = uploadResult.secure_url;
    }
    if (country) {
      updatedFields.country = country;
    }
    if (city) {
      updatedFields.city = city;
    }
    if (username) {
      updatedFields.username = username;
    }
    if (phone) {
      updatedFields.phone = phone;
    }
    if (countryCode) {
      updatedFields.countryCode = countryCode;
    }

    if (oldPassword && !newPassword) {
      return res.status(400).json({ message: "new password is required when you enter old password" });
    }

    if (oldPassword && newPassword) {
      const isMatch = await bcrypt.compare(oldPassword, user.password);
      if (!isMatch) {
        return res.status(400).json({ message: "Old password is incorrect" });
      }
      const hashedNewPassword = await bcrypt.hash(newPassword, 10);
      updatedFields.password = hashedNewPassword;
    }

    await model.updateOne({ _id: id }, { $set: updatedFields });

    const updatedUser = await model.findById(id);

    res.status(200).json({
      message: "Profile updated successfully",
      user: updatedUser,
    });
  } catch (error) {
    next(error);
  }
};

// GET USERS
// METHOD: GET
// ENDPOINT: /api/get-users
const handleGetUser = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;
    const search = req.query.search || {};

    const matchStage = SearchQuery(search);
    const pipeline = [];

    if (matchStage) pipeline.push(matchStage);

    pipeline.push({
      $project: {
        _id: 1,
        username: 1,
        phone: 1,
        email: 1,
        country: 1,
        city: 1,
        createdAt: 1,
      },
    });

    pipeline.push({ $sort: { createdAt: -1 } });

    pipeline.push({ $skip: skip });
    pipeline.push({ $limit: limit });

    const users = await UserModel.aggregate(pipeline);

    const countPipeline = [];
    if (matchStage) countPipeline.push(matchStage);
    countPipeline.push({ $count: "totalItems" });

    const countResult = await UserModel.aggregate(countPipeline);
    const totalItems = countResult.length > 0 ? countResult[0].totalItems : 0;
    const totalPages = Math.ceil(totalItems / limit);

    res.status(200).json({
      users,
      meta: {
        totalItems,
        totalPages,
        page,
        limit,
      },
    });
  } catch (error) {
    console.log(error);
    next(error);
  }
};

// DELETE USER
// METHOD : PATCH
// ENDPOINT: /api/:userId/verify-delete-account
const handleVerifyDeleteAccount = async (req, res, next) => {
  try {
    const { userId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid User ID" });
    }

    const user = await UserModel.findOne({ _id: userId });

    if (!user) {
      return res.status(404).json({ message: "User Not Found or Already Deleted" });
    }

    const findVerification = await OtpVerificationModel.findOne({ identifier: user.email });

    if (findVerification && findVerification.otpExpire > new Date()) {
      const remainingMinutes = Math.ceil((findVerification.otpExpire - new Date()) / (1000 * 60));

      return res.status(400).json({
        message: `A deletion OTP has already been sent. Please wait ${remainingMinutes} minute(s) before requesting another.`,
      });
    }

    if (findVerification) {
      await OtpVerificationModel.findOneAndDelete({ identifier: user.email });
    }

    const otp = generateOTP();
    const otpExpire = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    SendGridMailer({
      to: user.email,
      subject: "Confirm Account Deletion",
      id: "delete_account",
      variable: {
        first_name: user.username,
        otp_code: otp,
      },
    });

    const createUserOtp = new OtpVerificationModel({
      identifier: user.email,
      otp: otp,
      otpExpire: otpExpire,
    });

    await createUserOtp.save();

    return res.status(200).json({
      message: "Please verify to delete your account.",
    });
  } catch (error) {
    console.error(error);
    next(error);
  }
};

// DELETE USER
// METHOD : PATCH
// ENDPOINT: /api/:userId/delete-account
const handleDeleteAccount = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const { otp } = req.body;

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid User ID" });
    }

    const user = await UserModel.findOne({ _id: userId });

    if (!user) {
      return res.status(404).json({ message: "User Not Found or Already Deleted" });
    }

    const findVerification = await OtpVerificationModel.findOne({ identifier: user.email });

    if (!findVerification) {
      return res.status(404).json({ message: "No OTP verification found. Please request account deletion first." });
    }

    if (findVerification.otp !== otp) {
      return res.status(400).json({ message: "Invalid OTP. Please check the OTP sent to your email." });
    }

    await UserModel.findByIdAndDelete(userId);
    await OtpVerificationModel.findOneAndDelete({ identifier: user.email });

    return res.status(200).json({
      message: "Account deleted successfully.",
    });
  } catch (error) {
    console.error(error);
    next(error);
  }
};

export const requestPublicDeleteOtp = async (req, res, next) => {
  try {
    const email = readEmail(req.body);
    if (!email) return res.status(400).json({ message: "Email is required." });

    // Jawab hamesha same, taake koi registered emails check na kar sake
    const reply = { message: "If an account exists for this email, an OTP has been sent." };

    const user = await UserModel.findOne({ email }).collation(collation);
    if (!user) return res.status(200).json(reply);

    const identifier = keyFor(user);
    const existing = await OtpVerificationModel.findOne({ identifier });
    if (existing && existing.otpExpire > new Date()) return res.status(200).json(reply);

    await OtpVerificationModel.deleteMany({ identifier });

    const otp = generateOTP();
    await OtpVerificationModel.create({
      identifier,
      otp,
      otpExpire: new Date(Date.now() + 10 * 60 * 1000),
    });
    attempts.delete(identifier);

    await SendGridMailer({
      to: user.email,
      subject: "Confirm Account Deletion",
      id: "delete_account",
      variable: { first_name: user.username, otp_code: otp },
    });

    return res.status(200).json(reply);
  } catch (error) {
    console.error(error);
    next(error);
  }
};

// POST /public/delete-account/confirm
export const confirmPublicDelete = async (req, res, next) => {
  try {
    const email = readEmail(req.body);
    const otp = String(req.body?.otp ?? "").trim();
    if (!email || !otp) return res.status(400).json({ message: "Email and OTP are required." });

    const invalid = () => res.status(400).json({ message: "Invalid or expired OTP." });

    const user = await UserModel.findOne({ email }).collation(collation);
    if (!user) return invalid();

    const identifier = keyFor(user);
    const record = await OtpVerificationModel.findOne({ identifier });
    if (!record || record.otpExpire <= new Date()) return invalid();

    const count = (attempts.get(identifier) || 0) + 1;
    attempts.set(identifier, count);

    if (count > MAX_ATTEMPTS) {
      return res.status(429).json({ message: "Too many attempts. Request a new OTP after 10 minutes." });
    }

    if (String(record.otp) !== otp) return invalid();

    await UserModel.findByIdAndDelete(new mongoose.Types.ObjectId(user._id));
    await OtpVerificationModel.deleteMany({ identifier });
    attempts.delete(identifier);

    return res.status(200).json({ message: "Account deleted successfully." });
  } catch (error) {
    console.error(error);
    next(error);
  }
};

export {
  register,
  login,
  logout,
  refreshToken,
  forgetPassword,
  verifyOtp,
  changePassword,
  HandleGetProfile,
  HandleUpdateProfile,
  handleGetUser,
  handleVerifyDeleteAccount,
  handleDeleteAccount,
};
