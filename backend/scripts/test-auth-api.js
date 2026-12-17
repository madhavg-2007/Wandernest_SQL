
require("dotenv").config();
process.env.NODE_ENV = "test";

if (process.env.DB_NAME !== "wandernest_test") {
  throw new Error(
    `Auth API tests blocked: expected database "wandernest_test", ` +
    `but received "${process.env.DB_NAME}".`
  );
}

const express = require("express");
const { pool } = require("../config/database");
const authRoutes = require("../routes/auth");

const app = express();
app.use(express.json());
app.use("/api/auth", authRoutes);

let server;
let testEmail;

async function runApiTests() {
  try {
    if (!process.env.JWT_SECRET) {
      throw new Error("JWT_SECRET is missing from .env");
    }

    testEmail = `api_test_${Date.now()}@wandernest.local`;

    server = app.listen(0, "127.0.0.1");

    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });

    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}/api/auth`;

    // 1. Signup endpoint
    const signupResponse = await fetch(`${baseUrl}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "WanderNest API Test",
        email: testEmail,
        password: "TestPass123",
      }),
    });

    const signupData = await signupResponse.json();

    if (signupResponse.status !== 201 || !signupData.success) {
      throw new Error(`Signup failed: ${JSON.stringify(signupData)}`);
    }

    console.log("1. SIGNUP API PASSED");

    // 2. Login endpoint
    const loginResponse = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: testEmail,
        password: "TestPass123",
      }),
    });

    const loginData = await loginResponse.json();

    if (
      loginResponse.status !== 200 ||
      !loginData.success ||
      !loginData.token ||
      !loginData.user
    ) {
      throw new Error(`Login failed: ${JSON.stringify(loginData)}`);
    }

    console.log("2. LOGIN API PASSED");
    console.log("3. JWT TOKEN RECEIVED");
    console.log("4. USER RESPONSE VERIFIED");

    // 3. Duplicate signup
    const duplicateResponse = await fetch(`${baseUrl}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "WanderNest API Test",
        email: testEmail,
        password: "TestPass123",
      }),
    });

    const duplicateData = await duplicateResponse.json();

    if (duplicateResponse.status !== 409 || duplicateData.success !== false) {
      throw new Error("Duplicate email API validation failed");
    }

    console.log("5. DUPLICATE EMAIL API PASSED");
    console.log("\nALL AUTH API TESTS PASSED");
  } catch (error) {
    console.error("\nAUTH API TEST FAILED:", error.message);
    process.exitCode = 1;
  } finally {
    try {
      if (testEmail) {
        await pool.execute("DELETE FROM users WHERE email = ?", [testEmail]);
      }
    } catch (cleanupError) {
      console.error("Test-user cleanup failed:", cleanupError.message);
      process.exitCode = 1;
    }

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }

    await pool.end();
  }
}

runApiTests();
