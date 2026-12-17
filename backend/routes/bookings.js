const express = require("express");

const { pool } = require("../config/database");
const auth = require("../middleware/authMiddleware");

const { calculateBookingPrice } = require("../services/bookingPricing");
const { policy } = require("../services/cancellationPolicy");
const razorpayClient = require("../services/razorpayClient");
const {
  validId,
  safePaise,
  mapRefundStatus,
  upsertPaymentRecord,
  upsertRefundRecord,
} = require("../services/paymentRecords");
const {
  reconcileOrderForCancellation,
} = require("../services/razorpayReconcile");

const router = express.Router();

const err = (res, status, message) =>
  res.status(status).json({ success: false, message });

const normalize = (value) =>
  String(value || "").trim().toLowerCase();

function normalizeDate(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Invalid dates");
  }

  const input = value.trim();

  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    const date = new Date(`${input}T00:00:00.000Z`);

    if (
      !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== input
    ) {
      throw new Error("Invalid dates");
    }

    return input;
  }

  const date = new Date(input);

  if (!Number.isFinite(date.getTime())) {
    throw new Error("Invalid dates");
  }

  return date.toISOString().slice(0, 10);
}

function formatBookingRow(row) {
  if (!row) return null;

  return {
    ...row,
    rooms: Number(row.rooms),
    adults: Number(row.adults),
    children: Number(row.children || 0),
    nights: Number(row.nights),
    subtotal: Number(row.subtotal),
    discount: Number(row.discount || 0),
    taxes: Number(row.taxes),
    total: Number(row.total),
    pricingVerified: Boolean(row.pricingVerified),
    verifiedAmountPaise:
      row.verifiedAmountPaise === null || row.verifiedAmountPaise === undefined
        ? null
        : Number(row.verifiedAmountPaise),
    refundPercentage:
      row.refundPercentage === null || row.refundPercentage === undefined
        ? null
        : Number(row.refundPercentage),
    refundAmountPaise: Number(row.refundAmountPaise || 0),
    refundError: row.refundError || "",
  };
}

const bookingSelect = `
  SELECT
    CAST(b.booking_id AS CHAR) AS _id,
    CAST(b.user_id AS CHAR) AS user,
    CAST(b.destination_id AS CHAR) AS destinationId,
    CAST(b.hotel_id AS CHAR) AS hotelId,
    CAST(b.package_id AS CHAR) AS packageId,
    b.customer_name AS name,
    b.customer_email AS email,
    b.phone,
    b.destination_label AS destination,
    b.booking_type AS bookingType,
    b.package_name AS packageName,
    b.hotel_name AS hotel,
    b.duration,
    DATE_FORMAT(b.check_in, '%Y-%m-%d') AS checkIn,
    DATE_FORMAT(b.check_out, '%Y-%m-%d') AS checkOut,
    b.rooms,
    b.adults,
    b.children,
    b.payment_method AS payment,
    b.coupon,
    b.reference,
    b.nights,
    b.subtotal,
    b.discount,
    b.taxes,
    b.total,
    b.status,
    b.payment_status AS paymentStatus,
    b.razorpay_order_id AS razorpayOrderId,
    b.razorpay_payment_id AS razorpayPaymentId,
    b.paid_at AS paidAt,
    b.cancelled_at AS cancelledAt,
    b.pricing_verified AS pricingVerified,
    b.verified_amount_paise AS verifiedAmountPaise,
    b.cancellation_status AS cancellationStatus,
    b.cancellation_started_at AS cancellationStartedAt,
    b.cancellation_policy_version AS cancellationPolicyVersion,
    b.refund_percentage AS refundPercentage,
    b.refund_amount_paise AS refundAmountPaise,
    b.refund_status AS refundStatus,
    b.razorpay_refund_id AS razorpayRefundId,
    b.refund_processed_at AS refundProcessedAt,
    b.refund_error AS refundError,
    b.created_at AS createdAt,
    b.updated_at AS updatedAt
  FROM bookings b
`;

async function getOwnedBooking(bookingId, userId, runner = pool) {
  const [rows] = await runner.execute(
    `${bookingSelect}
     WHERE b.booking_id = ?
       AND b.user_id = ?
     LIMIT 1`,
    [bookingId, userId]
  );

  return formatBookingRow(rows[0]);
}

async function markCancellationReview(
  bookingId,
  userId,
  message,
  refundId = null
) {
  await pool.execute(
    `UPDATE bookings
     SET cancellation_status = 'review_required',
         refund_status = 'review_required',
         refund_error = ?,
         razorpay_refund_id = CASE
           WHEN ? IS NULL OR ? = '' THEN razorpay_refund_id
           ELSE ?
         END
     WHERE booking_id = ?
       AND user_id = ?
       AND cancellation_status = 'processing'`,
    [
      message,
      refundId,
      refundId,
      refundId,
      bookingId,
      userId,
    ]
  );
}

async function releaseCancellation(bookingId, userId, message) {
  await pool.execute(
    `UPDATE bookings
     SET cancellation_status = 'none',
         refund_status = 'not_applicable',
         refund_error = ?
     WHERE booking_id = ?
       AND user_id = ?
       AND cancellation_status = 'processing'`,
    [message, bookingId, userId]
  );
}

// ======================================
// GET MY BOOKINGS
// GET /api/bookings
// ======================================

router.get("/", auth, async (req, res, next) => {
  try {
    const userId = req.user?.id;

    if (!validId(userId)) {
      return err(res, 401, "Invalid session");
    }

    const [rows] = await pool.execute(
      `${bookingSelect}
       WHERE b.user_id = ?
       ORDER BY b.created_at DESC, b.booking_id DESC`,
      [userId]
    );

    const bookings = rows.map(formatBookingRow);

    return res.json({
      success: true,
      count: bookings.length,
      bookings,
    });
  } catch (error) {
    next(error);
  }
});

// ======================================
// CREATE BOOKING
// POST /api/bookings
// ======================================

router.post("/", auth, async (req, res, next) => {
  let connection;

  try {
    const userId = req.user?.id;

    if (!validId(userId)) {
      return err(res, 401, "Invalid session");
    }

    const {
      name,
      email,
      phone,
      destination,
      bookingType,
      packageName,
      hotelId,
      duration,
      checkIn,
      checkOut,
      rooms,
      adults,
      children,
      payment,
      coupon,
      reference,
    } = req.body || {};

    if (
      ![name, email, phone, destination, reference].every(
        (value) => typeof value === "string" && value.trim()
      ) ||
      !checkIn ||
      !checkOut
    ) {
      return err(res, 400, "Required booking details missing");
    }

    if (
      ![
        "UPI",
        "Credit/Debit Card",
        "Net Banking",
        "Cash on Arrival",
      ].includes(payment)
    ) {
      return err(res, 400, "Invalid payment method");
    }

    let pricing;
    let startDate;
    let endDate;

    try {
      startDate = normalizeDate(checkIn);
      endDate = normalizeDate(checkOut);

      pricing = calculateBookingPrice({
        bookingType,
        destination,
        packageName,
        hotelId,
        checkIn: startDate,
        checkOut: endDate,
        rooms,
        adults,
        children,
        coupon,
      });
    } catch (error) {
      return err(res, 400, error.message || "Invalid booking");
    }

    if (endDate <= startDate) {
      return err(res, 400, "Invalid dates");
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [users] = await connection.execute(
      `SELECT user_id
       FROM users
       WHERE user_id = ?
       LIMIT 1`,
      [userId]
    );

    if (!users.length) {
      await connection.rollback();
      return err(res, 401, "Invalid session");
    }

    let destinationId;
    let hotelDbId = null;
    let packageDbId = null;

    if (bookingType === "package") {
      const [packages] = await connection.execute(
        `SELECT
           p.package_id,
           p.destination_id,
           d.name AS destination_name
         FROM packages p
         INNER JOIN destinations d
           ON d.destination_id = p.destination_id
         WHERE p.package_name = ?
         LIMIT 1`,
        [pricing.packageName]
      );

      if (!packages.length) {
        await connection.rollback();
        return err(res, 400, "Package not found");
      }

      const selectedPackage = packages[0];
      const expectedDestination = normalize(
        pricing.destination.split(",")[0]
      );

      if (
        normalize(selectedPackage.destination_name) !== expectedDestination
      ) {
        await connection.rollback();
        return err(res, 400, "Package destination mismatch");
      }

      packageDbId = selectedPackage.package_id;
      destinationId = selectedPackage.destination_id;
    } else {
      const [destinations] = await connection.execute(
        `SELECT destination_id, name
         FROM destinations
         WHERE LOWER(name) = LOWER(?)
         LIMIT 1`,
        [pricing.destination]
      );

      if (!destinations.length) {
        await connection.rollback();
        return err(res, 400, "Destination not found");
      }

      destinationId = destinations[0].destination_id;
    }

    if (bookingType === "hotel") {
      const [hotels] = await connection.execute(
        `SELECT hotel_id, destination_id, name
         FROM hotels
         WHERE source_id = ?
         LIMIT 1`,
        [pricing.hotelId]
      );

      if (!hotels.length) {
        await connection.rollback();
        return err(res, 400, "Hotel not found");
      }

      const selectedHotel = hotels[0];

      if (
        String(selectedHotel.destination_id) !== String(destinationId) ||
        normalize(selectedHotel.name) !== normalize(pricing.hotel)
      ) {
        await connection.rollback();
        return err(res, 400, "Hotel selection does not match destination");
      }

      hotelDbId = selectedHotel.hotel_id;
    }

    const [insertResult] = await connection.execute(
      `INSERT INTO bookings (
        user_id,
        destination_id,
        hotel_id,
        package_id,
        customer_name,
        customer_email,
        phone,
        destination_label,
        booking_type,
        package_name,
        hotel_name,
        duration,
        check_in,
        check_out,
        rooms,
        adults,
        children,
        payment_method,
        coupon,
        reference,
        nights,
        subtotal,
        discount,
        taxes,
        total,
        pricing_verified,
        verified_amount_paise,
        status,
        payment_status
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, 'pending', 'unpaid'
      )`,
      [
        userId,
        destinationId,
        hotelDbId,
        packageDbId,
        name.trim(),
        email.trim().toLowerCase(),
        phone.trim(),
        pricing.destination,
        bookingType,
        pricing.packageName,
        pricing.hotel,
        typeof duration === "string" ? duration.trim() : "",
        startDate,
        endDate,
        Number(rooms),
        Number(adults),
        Number(children || 0),
        payment,
        pricing.coupon,
        reference.trim(),
        pricing.nights,
        pricing.subtotal,
        pricing.discount,
        pricing.taxes,
        pricing.total,
        pricing.pricingVerified ? 1 : 0,
        pricing.verifiedAmountPaise,
      ]
    );

    const createdBooking = await getOwnedBooking(
      String(insertResult.insertId),
      userId,
      connection
    );

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Booking saved with verified pricing.",
      booking: createdBooking,
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (_) {
        // Preserve original error.
      }
    }

    if (error.code === "ER_DUP_ENTRY") {
      return err(res, 409, "Booking reference already exists");
    }

    next(error);
  } finally {
    if (connection) connection.release();
  }
});

// ======================================
// CANCELLATION QUOTE
// GET /api/bookings/:bookingId/cancellation-quote
// ======================================

router.get("/:bookingId/cancellation-quote", auth, async (req, res, next) => {
  try {
    const { bookingId } = req.params;
    const userId = req.user?.id;

    if (!validId(bookingId) || !validId(userId)) {
      return err(res, 400, "Invalid booking or session");
    }

    const booking = await getOwnedBooking(bookingId, userId);

    if (!booking) {
      return err(res, 404, "Booking not found");
    }

    const storedAmount = safePaise(booking.verifiedAmountPaise);

    const amount =
      booking.paymentStatus === "paid" && storedAmount !== null
        ? storedAmount
        : 0;

    const quote = policy(booking.checkIn, amount);

    const canRequestCancellation =
      quote.eligible &&
      ["pending", "confirmed"].includes(booking.status) &&
      booking.cancellationStatus === "none";

    return res.json({
      success: true,
      quote: {
        ...quote,
        eligible: canRequestCancellation,
      },
      canRequestCancellation,
      notice:
        "Estimate only. Final refund depends on verified Razorpay payment.",
    });
  } catch (error) {
    next(error);
  }
});

// ======================================
// CANCEL BOOKING
// PATCH /api/bookings/:bookingId/cancel
// ======================================

router.patch("/:bookingId/cancel", auth, async (req, res, next) => {
  const { bookingId } = req.params;
  const userId = req.user?.id;

  try {
    if (!validId(bookingId) || !validId(userId)) {
      return err(res, 400, "Invalid booking or session");
    }

    const booking = await getOwnedBooking(bookingId, userId);

    if (!booking) {
      return err(res, 404, "Booking not found");
    }

    if (booking.status === "cancelled") {
      return err(res, 409, "Booking is already cancelled");
    }

    if (!["pending", "confirmed"].includes(booking.status)) {
      return err(res, 409, "Booking cannot be cancelled");
    }

    if (booking.cancellationStatus !== "none") {
      return err(
        res,
        409,
        "Cancellation is already processing or requires manual review"
      );
    }

    const initialQuote = policy(booking.checkIn, 0);

    if (!initialQuote.eligible) {
      return err(
        res,
        409,
        "Booking is no longer eligible for cancellation"
      );
    }

    // Atomic claim: only one request can claim this booking.
    const [claim] = await pool.execute(
      `UPDATE bookings
       SET cancellation_status = 'processing',
           cancellation_started_at = UTC_TIMESTAMP(),
           refund_status = 'not_started',
           refund_error = NULL
       WHERE booking_id = ?
         AND user_id = ?
         AND status IN ('pending', 'confirmed')
         AND cancellation_status = 'none'`,
      [bookingId, userId]
    );

    if (claim.affectedRows !== 1) {
      return err(res, 409, "Cancellation is already being processed");
    }

    const review = async (message, refundId = null) => {
      await markCancellationReview(bookingId, userId, message, refundId);

      return err(
        res,
        409,
        "Cancellation requires manual payment reconciliation. Do not retry automatically."
      );
    };

    const release = async (message) => {
      await releaseCancellation(bookingId, userId, message);
      return err(res, 409, message);
    };

    try {
      const storedAmount = safePaise(booking.verifiedAmountPaise);

      if (booking.pricingVerified && storedAmount === null) {
        return await review("Stored verified booking amount is invalid.");
      }

      const reconciliation = await reconcileOrderForCancellation(
        () => razorpayClient.client(),
        {
          orderId: booking.razorpayOrderId,
          expectedAmountPaise: storedAmount,
          storedPaymentId: booking.razorpayPaymentId,
          storedPaymentStatus: booking.paymentStatus,
        }
      );

      if (reconciliation.outcome === "release") {
        return await release(reconciliation.message);
      }

      if (reconciliation.outcome === "review") {
        return await review(reconciliation.message);
      }

      const verifiedPayment = reconciliation.payment;
      const verifiedAmount = verifiedPayment ? verifiedPayment.amount : 0;

      const finalQuote = policy(booking.checkIn, verifiedAmount);

      if (!finalQuote.eligible) {
        return await release(
          "Booking is no longer eligible under the cancellation policy."
        );
      }

      const refundAmount = safePaise(finalQuote.refundAmountPaise);

      if (refundAmount === null || refundAmount > verifiedAmount) {
        return await review(
          "Cancellation policy returned an invalid refund amount."
        );
      }

      // No captured payment or no refund due.
      if (!verifiedPayment || refundAmount === 0) {
        let connection;
        try {
          connection = await pool.getConnection();
          await connection.beginTransaction();

          const [updated] = await connection.execute(
            `UPDATE bookings
             SET status = 'cancelled',
                 cancelled_at = UTC_TIMESTAMP(),
                 cancellation_status = 'completed',
                 cancellation_policy_version = ?,
                 refund_percentage = ?,
                 refund_amount_paise = ?,
                 refund_status = 'not_applicable',
                 razorpay_payment_id = ?,
                 payment_status = ?,
                 paid_at = CASE
                   WHEN ? = 'paid'
                   THEN COALESCE(paid_at, UTC_TIMESTAMP())
                   ELSE paid_at
                 END,
                 refund_error = NULL
             WHERE booking_id = ?
               AND user_id = ?
               AND cancellation_status = 'processing'`,
            [
              finalQuote.version,
              finalQuote.refundPercentage,
              refundAmount,
              verifiedPayment?.id || "",
              verifiedPayment ? "paid" : booking.paymentStatus,
              verifiedPayment ? "paid" : booking.paymentStatus,
              bookingId,
              userId,
            ]
          );

          if (updated.affectedRows !== 1) {
            await connection.rollback();
            return await review(
              "Cancellation database update could not be confirmed."
            );
          }

          if (verifiedPayment) {
            await upsertPaymentRecord(connection, {
              bookingId,
              providerOrderId: booking.razorpayOrderId,
              providerPaymentId: verifiedPayment.id,
              amountPaise: verifiedPayment.amount,
              paymentStatus: "captured",
            });
          }

          const updatedBooking = await getOwnedBooking(
            bookingId,
            userId,
            connection
          );

          await connection.commit();

          return res.json({
            success: true,
            message:
              "Booking cancelled. No refund is due under this policy.",
            booking: updatedBooking,
          });
        } catch (txError) {
          if (connection) {
            try {
              await connection.rollback();
            } catch (_) {
              // Preserve review handling.
            }
          }
          throw txError;
        } finally {
          if (connection) connection.release();
        }
      }

      // Save intent before calling Razorpay.
      const [intent] = await pool.execute(
        `UPDATE bookings
         SET cancellation_policy_version = ?,
             refund_percentage = ?,
             refund_amount_paise = ?,
             razorpay_payment_id = ?,
             payment_status = 'paid',
             paid_at = COALESCE(paid_at, UTC_TIMESTAMP()),
             refund_status = 'review_required',
             refund_error = 'Refund request submitted; reconciliation pending.'
         WHERE booking_id = ?
           AND user_id = ?
           AND cancellation_status = 'processing'`,
        [
          finalQuote.version,
          finalQuote.refundPercentage,
          refundAmount,
          verifiedPayment.id,
          bookingId,
          userId,
        ]
      );

      if (intent.affectedRows !== 1) {
        return await review("Unable to persist refund intent.");
      }

      let refund;

      try {
        const razorpay = razorpayClient.client();

        refund = await razorpay.payments.refund(verifiedPayment.id, {
          amount: refundAmount,
          speed: "normal",
          notes: {
            bookingId: String(bookingId),
            policy: String(finalQuote.version),
          },
        });
      } catch (_) {
        return await review(
          "Razorpay refund response is uncertain. Verify the Razorpay dashboard before taking further action."
        );
      }

      if (
        !refund ||
        !refund.id ||
        refund.payment_id !== verifiedPayment.id ||
        refund.amount !== refundAmount ||
        (refund.currency && refund.currency !== "INR")
      ) {
        return await review(
          "Razorpay refund response does not match the requested refund.",
          refund?.id || null
        );
      }

      const refundStatus = mapRefundStatus(refund.status);

      if (!refundStatus) {
        return await review(
          "Razorpay returned an unexpected refund status.",
          refund.id
        );
      }

      const processed = refundStatus === "processed";
      const fullRefund = refundAmount === verifiedAmount;
      const processedAt = processed ? new Date() : null;

      let connection;
      try {
        connection = await pool.getConnection();
        await connection.beginTransaction();

        const [completed] = await connection.execute(
          `UPDATE bookings
           SET status = 'cancelled',
               cancelled_at = UTC_TIMESTAMP(),
               cancellation_status = 'completed',
               refund_status = ?,
               razorpay_refund_id = ?,
               refund_processed_at = ?,
               payment_status = ?,
               refund_error = NULL
           WHERE booking_id = ?
             AND user_id = ?
             AND cancellation_status = 'processing'`,
          [
            refundStatus,
            refund.id,
            processedAt,
            processed
              ? fullRefund
                ? "refunded"
                : "partially_refunded"
              : "paid",
            bookingId,
            userId,
          ]
        );

        if (completed.affectedRows !== 1) {
          await connection.rollback();
          return await review(
            "Refund was created but the booking update could not be confirmed.",
            refund.id
          );
        }

        await upsertRefundRecord(connection, {
          bookingId,
          providerOrderId: booking.razorpayOrderId,
          providerPaymentId: verifiedPayment.id,
          amountPaise: verifiedPayment.amount,
          providerRefundId: refund.id,
          refundAmountPaise: refundAmount,
          refundStatus,
          reason: `Policy ${finalQuote.version} (${finalQuote.refundPercentage}%)`,
          processedAt,
        });

        const updatedBooking = await getOwnedBooking(
          bookingId,
          userId,
          connection
        );

        await connection.commit();

        return res.json({
          success: true,
          message: "Booking cancelled; Razorpay refund request recorded.",
          booking: updatedBooking,
        });
      } catch (txError) {
        console.error("Booking cancellation DB sync error:", txError.message);
        if (connection) {
          try {
            await connection.rollback();
          } catch (_) {
            // Preserve review handling.
          }
        }
        return await review(
          "Refund was created but database synchronization failed. Manual reconciliation required.",
          refund.id
        );
      } finally {
        if (connection) connection.release();
      }
    } catch (_) {
      await markCancellationReview(
        bookingId,
        userId,
        "Unexpected cancellation reconciliation error. Manual review required."
      );

      return err(res, 409, "Cancellation requires manual review.");
    }
  } catch (error) {
    next(error);
  }
});

// ======================================
// REFUND STATUS
// GET /api/bookings/:bookingId/refund-status
// ======================================

router.get("/:bookingId/refund-status", auth, async (req, res, next) => {
  const { bookingId } = req.params;
  const userId = req.user?.id;

  try {
    if (!validId(bookingId) || !validId(userId)) {
      return err(res, 400, "Invalid booking or session");
    }

    const booking = await getOwnedBooking(bookingId, userId);

    if (!booking) {
      return err(res, 404, "Booking not found");
    }

    if (booking.status !== "cancelled") {
      return err(
        res,
        409,
        "Refund status is available only for cancelled bookings."
      );
    }

    if (!booking.razorpayRefundId || !booking.razorpayPaymentId) {
      return err(
        res,
        409,
        "No Razorpay refund is recorded for this booking. Manual reconciliation may be required."
      );
    }

    if (booking.refundStatus === "processed") {
      return res.json({
        success: true,
        refundStatus: "processed",
        booking,
        message: "Refund has already been processed.",
      });
    }

    let remoteRefund;

    try {
      const razorpay = razorpayClient.client();
      remoteRefund = await razorpay.refunds.fetch(booking.razorpayRefundId);
    } catch (_) {
      return err(
        res,
        502,
        "Unable to fetch refund status from Razorpay. Try again later."
      );
    }

    const storedRefundAmount = safePaise(booking.refundAmountPaise);

    if (
      !remoteRefund ||
      remoteRefund.id !== booking.razorpayRefundId ||
      remoteRefund.payment_id !== booking.razorpayPaymentId ||
      storedRefundAmount === null ||
      remoteRefund.amount !== storedRefundAmount ||
      (remoteRefund.currency && remoteRefund.currency !== "INR")
    ) {
      return err(
        res,
        409,
        "Razorpay refund details do not match the stored booking. Manual review required."
      );
    }

    const mappedStatus = mapRefundStatus(remoteRefund.status);

    if (!mappedStatus) {
      return err(
        res,
        409,
        "Razorpay returned an unsupported refund status."
      );
    }

    const verifiedAmount = safePaise(booking.verifiedAmountPaise);

    if (verifiedAmount === null || storedRefundAmount > verifiedAmount) {
      return err(
        res,
        409,
        "Stored refund amount is invalid. Manual review required."
      );
    }

    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [updateResult] = await connection.execute(
        `UPDATE bookings
         SET refund_status = ?,
             refund_processed_at = CASE
               WHEN ? = 'processed'
               THEN COALESCE(refund_processed_at, UTC_TIMESTAMP())
               ELSE refund_processed_at
             END,
             payment_status = CASE
               WHEN ? = 'processed' AND ? = ?
               THEN 'refunded'
               WHEN ? = 'processed'
               THEN 'partially_refunded'
               ELSE payment_status
             END,
             refund_error = CASE
               WHEN ? = 'failed'
               THEN 'Razorpay reported refund failure. Manual review required.'
               WHEN ? = 'processed'
               THEN NULL
               ELSE refund_error
             END
         WHERE booking_id = ?
           AND user_id = ?
           AND status = 'cancelled'
           AND razorpay_refund_id = ?
           AND razorpay_payment_id = ?
           AND refund_amount_paise = ?
           AND refund_status <> 'processed'`,
        [
          mappedStatus,
          mappedStatus,
          mappedStatus,
          storedRefundAmount,
          verifiedAmount,
          mappedStatus,
          mappedStatus,
          mappedStatus,
          bookingId,
          userId,
          booking.razorpayRefundId,
          booking.razorpayPaymentId,
          storedRefundAmount,
        ]
      );

      if (updateResult.affectedRows === 1) {
        await upsertRefundRecord(connection, {
          bookingId,
          providerOrderId: booking.razorpayOrderId,
          providerPaymentId: booking.razorpayPaymentId,
          amountPaise: verifiedAmount,
          providerRefundId: booking.razorpayRefundId,
          refundAmountPaise: storedRefundAmount,
          refundStatus: mappedStatus,
          reason:
            mappedStatus === "failed"
              ? "Razorpay reported refund failure. Manual review required."
              : null,
          processedAt: mappedStatus === "processed" ? new Date() : null,
        });
      }

      const latestBooking = await getOwnedBooking(
        bookingId,
        userId,
        connection
      );

      if (!latestBooking) {
        await connection.rollback();
        return err(res, 404, "Booking not found");
      }

      await connection.commit();

      if (
        updateResult.affectedRows === 0 &&
        latestBooking.refundStatus !== "processed"
      ) {
        return err(
          res,
          409,
          "Refund status changed concurrently. Fetch the latest status again."
        );
      }

      return res.json({
        success: true,
        refundStatus: latestBooking.refundStatus,
        booking: latestBooking,
        message:
          latestBooking.refundStatus === "processed"
            ? "Refund has been processed."
            : latestBooking.refundStatus === "failed"
              ? "Razorpay reported a refund failure. Manual review required."
              : "Refund is still being processed.",
      });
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
  } catch (error) {
    next(error);
  }
});

module.exports = router;
module.exports.formatBookingRow = formatBookingRow;
module.exports.bookingSelect = bookingSelect;
module.exports.getOwnedBooking = getOwnedBooking;
