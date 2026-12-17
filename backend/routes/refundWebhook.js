const crypto = require("crypto");
const express = require("express");

const { pool } = require("../config/database");
const {
  safePaise,
  upsertRefundRecord,
} = require("../services/paymentRecords");

const router = express.Router();

// ======================================
// RAZORPAY REFUND WEBHOOK
// IMPORTANT: Mounted with express.raw({ type: "application/json" })
// ======================================

router.post("/", async (req, res, next) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

    if (!secret || !Buffer.isBuffer(req.body)) {
      return res.status(503).send("Webhook not configured");
    }

    const sig = req.get("x-razorpay-signature") || "";

    if (!/^[a-f0-9]{64}$/i.test(sig)) {
      return res.status(400).send("Invalid signature");
    }

    const expected = crypto
      .createHmac("sha256", secret)
      .update(req.body)
      .digest("hex");

    if (
      !crypto.timingSafeEqual(
        Buffer.from(sig, "hex"),
        Buffer.from(expected, "hex")
      )
    ) {
      return res.status(400).send("Invalid signature");
    }

    let data;
    try {
      data = JSON.parse(req.body.toString("utf8"));
    } catch (_) {
      return res.status(400).send("Invalid JSON payload");
    }

    const refund = data.payload?.refund?.entity;

    if (!refund?.id) {
      return res.status(200).json({ success: true });
    }

    if (!["refund.processed", "refund.failed"].includes(data.event)) {
      return res.status(200).json({ success: true });
    }

    const refundId = String(refund.id).trim();
    const refundAmount = safePaise(refund.amount);

    if (!refundId || refundAmount === null) {
      return res.status(200).json({ success: true });
    }

    if (refund.currency && refund.currency !== "INR") {
      return res.status(200).json({ success: true });
    }

    let targetType = null;
    let record = null;

    const [bookingRows] = await pool.execute(
      `SELECT
         booking_id AS recordId,
         razorpay_order_id AS orderId,
         razorpay_payment_id AS paymentId,
         verified_amount_paise AS paidAmountPaise,
         refund_amount_paise AS refundAmountPaise,
         refund_status AS refundStatus
       FROM bookings
       WHERE razorpay_refund_id = ?
         AND cancellation_status = 'completed'
       LIMIT 1`,
      [refundId]
    );

    if (bookingRows.length > 0) {
      targetType = "booking";
      record = bookingRows[0];
    } else {
      const [travelRows] = await pool.execute(
        `SELECT
           travel_booking_id AS recordId,
           razorpay_order_id AS orderId,
           razorpay_payment_id AS paymentId,
           amount_paise AS paidAmountPaise,
           refund_amount_paise AS refundAmountPaise,
           refund_status AS refundStatus
         FROM travel_bookings
         WHERE razorpay_refund_id = ?
           AND cancellation_status = 'completed'
         LIMIT 1`,
        [refundId]
      );

      if (travelRows.length > 0) {
        targetType = "travel";
        record = travelRows[0];
      }
    }

    if (!record) {
      return res.status(200).json({ success: true });
    }

    const expectedRefundAmount = safePaise(record.refundAmountPaise);
    const paidAmount = safePaise(record.paidAmountPaise);

    if (
      refund.payment_id !== record.paymentId ||
      expectedRefundAmount === null ||
      paidAmount === null ||
      refundAmount !== expectedRefundAmount
    ) {
      return res.status(200).json({ success: true });
    }

    const tableName =
      targetType === "booking" ? "bookings" : "travel_bookings";
    const idColumn =
      targetType === "booking" ? "booking_id" : "travel_booking_id";

    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      if (data.event === "refund.processed") {
        const paymentStatus =
          refundAmount === paidAmount ? "refunded" : "partially_refunded";
        const processedAt = new Date();

        const [updateResult] = await connection.execute(
          `UPDATE ${tableName}
           SET refund_status = 'processed',
               refund_processed_at = COALESCE(refund_processed_at, UTC_TIMESTAMP()),
               payment_status = ?
               ${targetType === "booking" ? ", refund_error = NULL" : ""}
           WHERE ${idColumn} = ?
             AND razorpay_refund_id = ?
             AND refund_status <> 'processed'`,
          [paymentStatus, record.recordId, refundId]
        );

        if (updateResult.affectedRows === 1) {
          await upsertRefundRecord(connection, {
            bookingId: targetType === "booking" ? record.recordId : null,
            travelBookingId: targetType === "travel" ? record.recordId : null,
            providerOrderId: record.orderId,
            providerPaymentId: record.paymentId,
            amountPaise: paidAmount,
            providerRefundId: refundId,
            refundAmountPaise: refundAmount,
            refundStatus: "processed",
            processedAt,
          });
        }
      } else if (data.event === "refund.failed") {
        const failReason =
          "Razorpay reported refund failed. Manual review required.";

        const [updateResult] = await connection.execute(
          `UPDATE ${tableName}
           SET refund_status = 'failed'
               ${targetType === "booking" ? ", refund_error = ?" : ""}
           WHERE ${idColumn} = ?
             AND razorpay_refund_id = ?
             AND refund_status <> 'processed'`,
          targetType === "booking"
            ? [failReason, record.recordId, refundId]
            : [record.recordId, refundId]
        );

        if (updateResult.affectedRows === 1) {
          await upsertRefundRecord(connection, {
            bookingId: targetType === "booking" ? record.recordId : null,
            travelBookingId: targetType === "travel" ? record.recordId : null,
            providerOrderId: record.orderId,
            providerPaymentId: record.paymentId,
            amountPaise: paidAmount,
            providerRefundId: refundId,
            refundAmountPaise: refundAmount,
            refundStatus: "failed",
            reason: failReason,
          });
        }
      }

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

    return res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
