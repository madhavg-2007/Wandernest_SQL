
require("dotenv").config();
process.env.NODE_ENV = "test";

if (process.env.DB_NAME !== "wandernest_test") {
  throw new Error(
    `Booking tests blocked: expected database "wandernest_test", ` +
    `but received "${process.env.DB_NAME}".`
  );
}

const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

const { pool } = require("../config/database");
const bookingsRouter = require("../routes/bookings");

async function run() {
  let connection;
  let server;
  let testUserId;
  let testBookingId;

  const email = `booking-test-${crypto.randomUUID()}@example.com`;
  const reference = `TEST-${crypto.randomUUID()}`;

  try {
    if (!process.env.JWT_SECRET) {
      throw new Error("JWT_SECRET is missing from environment");
    }

    connection = await pool.getConnection();

    // ======================================
    // CREATE TEMPORARY TEST USER
    // ======================================

    const [userResult] = await connection.execute(
      `INSERT INTO users (name, email, password_hash)
       VALUES (?, ?, ?)`,
      [
        "Booking API Test",
        email,
        crypto.randomBytes(32).toString("hex"),
      ]
    );

    testUserId = String(userResult.insertId);

    const token = jwt.sign(
      { sub: testUserId },
      process.env.JWT_SECRET,
      { expiresIn: "10m" }
    );

    // ======================================
    // START ISOLATED EXPRESS SERVER
    // ======================================

    const app = express();

    app.use(express.json());
    app.use("/api/bookings", bookingsRouter);

    server = app.listen(0);

    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });

    const address = server.address();

    const baseUrl =
      `http://127.0.0.1:${address.port}/api/bookings`;

    // ======================================
    // TEST 1: BOOKING CREATION
    // ======================================

    const createResponse = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        name: "Booking Test",
        email,
        phone: "9999999999",
        destination: "Goa",
        bookingType: "trip",
        duration: "3 Nights / 4 Days",
        checkIn: "2027-02-10",
        checkOut: "2027-02-13",
        rooms: 1,
        adults: 2,
        children: 0,
        payment: "UPI",
        coupon: "",
        reference,
      }),
    });

    const created = await createResponse.json();

    if (
      !createResponse.ok ||
      !created.booking?._id
    ) {
      throw new Error(
        `CREATE TEST FAILED (${createResponse.status}): ${JSON.stringify(created)}`
      );
    }

    testBookingId = created.booking._id;

    console.log("PASS: Booking creation");
    console.log("Booking ID:", testBookingId);
    console.log("Destination:", created.booking.destination);
    console.log("Total:", created.booking.total);

    // ======================================
    // TEST 2: BOOKING LISTING
    // ======================================

    const listResponse = await fetch(baseUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    const listed = await listResponse.json();

    if (
      !listResponse.ok ||
      !Array.isArray(listed.bookings) ||
      !listed.bookings.some(
        (booking) => booking._id === testBookingId
      )
    ) {
      throw new Error(
        `LIST TEST FAILED (${listResponse.status}): ${JSON.stringify(listed)}`
      );
    }

    console.log("PASS: Booking listing");
    console.log("Listed booking count:", listed.count);

    // ======================================
    // TEST 3: CANCELLATION QUOTE
    // ======================================

    const quoteResponse = await fetch(
      `${baseUrl}/${testBookingId}/cancellation-quote`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }
    );

    const quoteResult = await quoteResponse.json();

    if (
      !quoteResponse.ok ||
      !quoteResult.success ||
      !quoteResult.canRequestCancellation
    ) {
      throw new Error(
        `CANCELLATION QUOTE TEST FAILED (${quoteResponse.status}): ${JSON.stringify(quoteResult)}`
      );
    }

    if (
      quoteResult.quote.refundAmountPaise !== 0
    ) {
      throw new Error(
        "Expected zero refund for an unpaid booking"
      );
    }

    console.log("PASS: Cancellation quote");

    console.log(
      "Cancellation eligible:",
      quoteResult.canRequestCancellation
    );

    console.log(
      "Estimated refund (paise):",
      quoteResult.quote.refundAmountPaise
    );

    // ======================================
    // FINAL RESULT
    // ======================================

    console.log(
      "\nALL MYSQL BOOKING API TESTS PASSED"
    );
  } finally {
    // ======================================
    // CLOSE TEST SERVER
    // ======================================

    if (server) {
      await new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }

    // ======================================
    // CLEANUP TEST DATA
    // ======================================

    if (connection) {
      try {
        if (testBookingId) {
          await connection.execute(
            `DELETE FROM bookings
             WHERE booking_id = ?
               AND user_id = ?`,
            [testBookingId, testUserId]
          );
        }

        if (testUserId) {
          await connection.execute(
            `DELETE FROM users
             WHERE user_id = ?`,
            [testUserId]
          );
        }

        console.log("Test data cleanup completed.");
      } finally {
        connection.release();
      }
    }

    await pool.end();
  }
}

run().catch((error) => {
  console.error("\nMYSQL BOOKING TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
