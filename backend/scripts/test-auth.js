require("dotenv").config({
  path: require("path").resolve(__dirname, "../.env"),
});
process.env.NODE_ENV = "test";

if (process.env.DB_NAME !== "wandernest_test") {
  throw new Error(
    `Auth tests blocked: expected database "wandernest_test", ` +
    `but received "${process.env.DB_NAME}".`
  );
}

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");

async function testAuth() {
  try {
    if (!process.env.JWT_SECRET) {
      throw new Error("JWT_SECRET is missing from .env");
    }

    const testName = "WanderNest Test User";
    const testEmail = `test_${Date.now()}@wandernest.local`;
    const testPassword = "TestPass123";

    // 1. Signup: hash password and insert user
    const passwordHash = await bcrypt.hash(testPassword, 12);

    const [insertResult] = await pool.execute(
      `INSERT INTO users (name, email, password_hash)
       VALUES (?, ?, ?)`,
      [testName, testEmail, passwordHash]
    );

    const userId = String(insertResult.insertId);
    console.log("1. SIGNUP SUCCESS:", userId);

    // 2. Login: fetch user and verify password
    const [rows] = await pool.execute(
      `SELECT user_id, name, email, password_hash
       FROM users WHERE email = ? LIMIT 1`,
      [testEmail]
    );

    const user = rows[0];

    if (!user || !(await bcrypt.compare(testPassword, user.password_hash))) {
      throw new Error("Login verification failed");
    }

    console.log("2. LOGIN SUCCESS:", user.email);

    // 3. JWT verification
    const token = jwt.sign(
      { sub: String(user.user_id) },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (decoded.sub !== userId) {
      throw new Error("JWT verification failed");
    }

    console.log("3. JWT VERIFICATION SUCCESS");

    // 4. Duplicate email check
    let duplicateRejected = false;

    try {
      await pool.execute(
        `INSERT INTO users (name, email, password_hash)
         VALUES (?, ?, ?)`,
        [testName, testEmail, passwordHash]
      );
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") {
        duplicateRejected = true;
      } else {
        throw error;
      }
    }

    if (!duplicateRejected) {
      throw new Error("Duplicate email was not rejected");
    }

    console.log("4. DUPLICATE EMAIL CHECK SUCCESS");

    // 5. Remove only the temporary test user
    await pool.execute(
      "DELETE FROM users WHERE user_id = ?",
      [user.user_id]
    );

    console.log("5. TEST USER CLEANED UP");
    console.log("\nALL MYSQL AUTH TESTS PASSED");
  } catch (error) {
    console.error("\nAUTH TEST FAILED:", error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

testAuth();
