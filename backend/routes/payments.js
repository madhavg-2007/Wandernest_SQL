const crypto = require("crypto");
const express = require("express");

const { pool } = require("../config/database");
const auth = require("../middleware/authMiddleware");
const razorpayClient = require("../services/razorpayClient");
const {
  validId,
  upsertPaymentRecord,
} = require("../services/paymentRecords");
const { getOwnedBooking } = require("./bookings");

const router = express.Router();

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

// ======================================
// CREATE / FETCH RAZORPAY ORDER
// POST /api/payments/:bookingId/order
// ======================================

router.post("/:bookingId/order", auth, async (req, res, next) => {
  try {
    const { bookingId } = req.params;
    const userId = req.user?.id;

    if (!validId(bookingId) || !validId(userId)) {
      return fail(res, 400, "Invalid booking or session");
    }

    const booking = await getOwnedBooking(bookingId, userId);

    if (!booking) {
      return fail(res, 404, "Booking not found");
    }

    if (
      booking.status === "cancelled" ||
      booking.cancellationStatus !== "none"
    ) {
      return fail(res, 409, "Booking cancellation is in progress");
    }

    if (
      ["paid", "refunded", "partially_refunded"].includes(
        booking.paymentStatus
      )
    ) {
      return fail(res, 409, "Already paid");
    }

    if (booking.payment === "Cash on Arrival") {
      return fail(res, 400, "Cash on Arrival needs no Razorpay order");
    }

    const amount = booking.verifiedAmountPaise;

    if (
      !booking.pricingVerified ||
      !Number.isSafeInteger(amount) ||
      amount < 100 ||
      Math.round(booking.total * 100) !== amount
    ) {
      return fail(res, 400, "Price not verified");
    }

    const razorpay = razorpayClient.client();

    if (booking.razorpayOrderId) {
      const order = await razorpay.orders.fetch(booking.razorpayOrderId);

      if (order.amount !== amount || order.currency !== "INR") {
        return fail(res, 409, "Order amount mismatch");
      }

      return res.json({
        success: true,
        keyId: process.env.RAZORPAY_KEY_ID,
        order,
      });
    }

    // Reserve state BEFORE network call, preventing cancellation while order creation is underway.
    const [claim] = await pool.execute(
      `UPDATE bookings
       SET payment_status = 'pending'
       WHERE booking_id = ?
         AND user_id = ?
         AND status = 'pending'
         AND cancellation_status = 'none'
         AND razorpay_order_id = ''
         AND payment_status IN ('unpaid', 'failed')`,
      [bookingId, userId]
    );

    if (claim.affectedRows !== 1) {
      return fail(res, 409, "Booking changed. Refresh and retry.");
    }

    // On ambiguous API failure, leave payment_status pending: prevents unsafe cancellation.
    const order = await razorpay.orders.create({
      amount,
      currency: "INR",
      receipt: String(booking._id),
    });

    if (
      !order?.id ||
      order.amount !== amount ||
      order.currency !== "INR"
    ) {
      return fail(
        res,
        409,
        "Order response mismatch. Contact support; do not retry payment."
      );
    }

    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [saved] = await connection.execute(
        `UPDATE bookings
         SET razorpay_order_id = ?
         WHERE booking_id = ?
           AND user_id = ?
           AND payment_status = 'pending'
           AND cancellation_status = 'none'
           AND razorpay_order_id = ''`,
        [order.id, bookingId, userId]
      );

      if (saved.affectedRows !== 1) {
        await connection.rollback();
        return fail(
          res,
          409,
          "Order created but save uncertain. Contact support; do not retry payment."
        );
      }

      await upsertPaymentRecord(connection, {
        bookingId,
        providerOrderId: order.id,
        amountPaise: amount,
        currency: "INR",
        paymentStatus: "created",
      });

      await connection.commit();
    } catch (txError) {
      if (connection) {
        try {
          await connection.rollback();
        } catch (_) {
          // Preserve original error.
        }
      }
      throw txError;
    } finally {
      if (connection) connection.release();
    }

    return res.json({
      success: true,
      keyId: process.env.RAZORPAY_KEY_ID,
      order,
    });
  } catch (error) {
    next(error);
  }
});

// ======================================
// VERIFY RAZORPAY PAYMENT
// POST /api/payments/:bookingId/verify
// ======================================

router.post("/:bookingId/verify", auth, async (req, res, next) => {
  try {
    const { bookingId } = req.params;
    const userId = req.user?.id;

    if (!validId(bookingId) || !validId(userId)) {
      return fail(res, 400, "Invalid booking or session");
    }

    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body || {};

    if (
      ![razorpay_order_id, razorpay_payment_id].every(
        (value) => typeof value === "string" && value.trim().length > 0
      ) ||
      typeof razorpay_signature !== "string" ||
      !/^[a-f0-9]{64}$/i.test(razorpay_signature)
    ) {
      return fail(res, 400, "Invalid payment data");
    }

    const orderId = razorpay_order_id.trim();
    const paymentId = razorpay_payment_id.trim();

    const booking = await getOwnedBooking(bookingId, userId);

    if (!booking) {
      return fail(res, 404, "Booking not found");
    }

    if (
      booking.status === "cancelled" ||
      booking.cancellationStatus !== "none"
    ) {
      return fail(res, 409, "Cancellation in progress");
    }

    if (booking.razorpayOrderId !== orderId) {
      return fail(res, 400, "Order mismatch");
    }

    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!keySecret) {
      return fail(res, 503, "Payment verification is not configured");
    }

    const expected = crypto
      .createHmac("sha256", keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    if (
      !crypto.timingSafeEqual(
        Buffer.from(expected, "hex"),
        Buffer.from(razorpay_signature, "hex")
      )
    ) {
      return fail(res, 400, "Invalid signature");
    }

    const payment = await razorpayClient.client().payments.fetch(paymentId);

    if (
      !payment ||
      payment.id !== paymentId ||
      payment.order_id !== booking.razorpayOrderId ||
      payment.status !== "captured" ||
      payment.currency !== "INR" ||
      payment.amount !== booking.verifiedAmountPaise
    ) {
      return fail(res, 409, "Captured payment mismatch");
    }

    if (booking.paymentStatus === "paid") {
      if (booking.razorpayPaymentId === paymentId) {
        return res.json({
          success: true,
          message: "Already verified",
          booking,
        });
      }

      return fail(res, 409, "Different payment already recorded");
    }

    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [updateResult] = await connection.execute(
        `UPDATE bookings
         SET payment_status = 'paid',
             razorpay_payment_id = ?,
             paid_at = COALESCE(paid_at, UTC_TIMESTAMP()),
             status = 'confirmed'
         WHERE booking_id = ?
           AND user_id = ?
           AND status <> 'cancelled'
           AND cancellation_status = 'none'
           AND payment_status IN ('unpaid', 'pending', 'failed')
           AND razorpay_order_id = ?
           AND pricing_verified = 1
           AND verified_amount_paise = ?`,
        [
          paymentId,
          bookingId,
          userId,
          orderId,
          payment.amount,
        ]
      );

      if (updateResult.affectedRows !== 1) {
        const latest = await getOwnedBooking(bookingId, userId, connection);
        await connection.rollback();

        if (
          latest &&
          latest.paymentStatus === "paid" &&
          latest.razorpayPaymentId === paymentId
        ) {
          return res.json({
            success: true,
            message: "Already verified",
            booking: latest,
          });
        }

        return fail(res, 409, "Booking changed. Refresh My Bookings");
      }

      await upsertPaymentRecord(connection, {
        bookingId,
        providerOrderId: orderId,
        providerPaymentId: paymentId,
        amountPaise: payment.amount,
        currency: "INR",
        paymentStatus: "captured",
      });

      const updated = await getOwnedBooking(bookingId, userId, connection);

      await connection.commit();

      return res.json({
        success: true,
        message: "Payment verified successfully",
        booking: updated,
      });
    } catch (txError) {
      if (connection) {
        try {
          await connection.rollback();
        } catch (_) {
          // Preserve original error.
        }
      }

      if (
        txError.code === "ER_DUP_ENTRY" ||
        String(txError.message || "").includes("already linked")
      ) {
        return fail(res, 409, "Payment ID already linked to another booking");
      }

      throw txError;
    } finally {
      if (connection) connection.release();
    }
  } catch (error) {
    next(error);
  }
});

module.exports = router;
