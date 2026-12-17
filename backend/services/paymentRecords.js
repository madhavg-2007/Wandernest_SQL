
/**
 * Shared MySQL helpers for payment and refund record synchronization.
 *
 * IMPORTANT:
 * All functions must be called inside the caller's active MySQL transaction.
 */

const validId = (value) =>
  typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);

function safePaise(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const amount = Number(value);

  return Number.isSafeInteger(amount) && amount >= 0 ? amount : null;
}

function paymentInProgress(status) {
  return ["authorized", "created", "pending"].includes(
    String(status || "").toLowerCase()
  );
}
function paymentCapturedOrRefunded(status) {
  return ["captured", "partially_refunded", "refunded"].includes(
    String(status || "").toLowerCase()
  );
}

function mapRefundStatus(status) {
  const normalized = String(status || "").toLowerCase();

  if (normalized === "processed") return "processed";
  if (normalized === "failed") return "failed";

  if (["pending", "created", "processing"].includes(normalized)) {
    return "pending";
  }

  return null;
}

const PAYMENT_STATUSES = new Set([
  "created",
  "authorized",
  "captured",
  "failed",
  "partially_refunded",
  "refunded",
]);

const REFUND_STATUSES = new Set([
  "pending",
  "processed",
  "failed",
  "review_required",
]);

const PAYMENT_TRANSITIONS = {
  created: new Set(["created", "authorized", "failed", "captured"]),
  authorized: new Set(["authorized", "failed", "captured"]),
  failed: new Set(["failed", "captured"]),
  captured: new Set(["captured", "partially_refunded", "refunded"]),
  partially_refunded: new Set(["partially_refunded", "refunded"]),
  refunded: new Set(["refunded"]),
};

function resolvePaymentStatus(current, incoming) {
  if (!PAYMENT_STATUSES.has(incoming)) {
    throw new Error(`Invalid payment status: ${incoming}`);
  }

  if (!current) return incoming;

  const allowed = PAYMENT_TRANSITIONS[current];

  if (!allowed) {
    throw new Error(`Unknown existing payment status: ${current}`);
  }

  if (!allowed.has(incoming)) {
    if (
      ["captured", "partially_refunded", "refunded"].includes(current) &&
      ["created", "authorized", "failed"].includes(incoming)
    ) {
      return current;
    }

    throw new Error(
      `Invalid payment status transition: ${current} -> ${incoming}`
    );
  }

  return incoming;
}

function resolveRefundStatus(current, incoming) {
  if (!REFUND_STATUSES.has(incoming)) {
    throw new Error(`Invalid refund status: ${incoming}`);
  }

  if (!current) return incoming;

  if (!REFUND_STATUSES.has(current)) {
    throw new Error(`Unknown existing refund status: ${current}`);
  }

  // Processed is terminal and cannot be downgraded.
  if (current === "processed") return "processed";

  // A delayed processed event may confirm an earlier failed/pending event.
  if (incoming === "processed") return "processed";

  // A late pending event must not downgrade a failed refund.
  if (current === "failed") return "failed";

  // Review-required must remain until a definitive provider result arrives.
  if (current === "review_required" && incoming === "pending") {
    return "review_required";
  }

  return incoming;
}

function normalizePositivePaise(value, fieldName) {
  const amount = safePaise(value);

  if (amount === null || amount <= 0) {
    throw new Error(`${fieldName} must be a positive safe integer.`);
  }

  return amount;
}

/**
 * Creates or updates one payment row.
 *
 * The payment row is locked while being updated.
 *
 * preserveRefundState:
 * Used internally during refund synchronization. It prevents a refund
 * event from temporarily downgrading an already partially/full-refunded
 * payment to captured before cumulative refunds are recalculated.
 */
async function upsertPaymentRecord(
  connection,
  {
    bookingId = null,
    travelBookingId = null,
    provider = "razorpay",
    providerOrderId = null,
    providerPaymentId = null,
    amountPaise,
    currency = "INR",
    paymentStatus = "created",
    paidAt = null,
    preserveRefundState = false,
  }
) {
  const hasBooking = bookingId !== null && bookingId !== undefined;
  const hasTravel =
    travelBookingId !== null && travelBookingId !== undefined;

  if (hasBooking === hasTravel) {
    throw new Error(
      "Payment record must belong to exactly one booking or travel booking."
    );
  }

  const amount = normalizePositivePaise(amountPaise, "Payment amount");
  const cleanProvider = String(provider || "").trim().toLowerCase();
  const cleanCurrency = String(currency || "").trim().toUpperCase();

  if (!cleanProvider || cleanProvider.length > 40) {
    throw new Error("Invalid payment provider.");
  }

  if (!/^[A-Z]{3}$/.test(cleanCurrency)) {
    throw new Error("Invalid payment currency.");
  }

  const orderId = providerOrderId
    ? String(providerOrderId).trim()
    : null;

  const paymentId = providerPaymentId
    ? String(providerPaymentId).trim()
    : null;

  if (orderId && orderId.length > 100) {
    throw new Error("Invalid provider order ID.");
  }

  if (paymentId && paymentId.length > 100) {
    throw new Error("Invalid provider payment ID.");
  }

  if (!PAYMENT_STATUSES.has(paymentStatus)) {
    throw new Error(`Invalid payment status: ${paymentStatus}`);
  }

  const parentColumn = hasBooking ? "booking_id" : "travel_booking_id";
  const parentId = hasBooking ? bookingId : travelBookingId;

  let existing = null;

  // 1. Find by provider payment ID.
  if (paymentId) {
    const [rows] = await connection.execute(
      `SELECT payment_id, booking_id, travel_booking_id,
              provider_order_id, provider_payment_id,
              amount_paise, currency, payment_status
       FROM payments
       WHERE provider = ?
         AND provider_payment_id = ?
       LIMIT 1
       FOR UPDATE`,
      [cleanProvider, paymentId]
    );

    if (rows.length) existing = rows[0];
  }

  // 2. Otherwise find by provider order ID and parent.
  if (!existing && orderId) {
    const [rows] = await connection.execute(
      `SELECT payment_id, booking_id, travel_booking_id,
              provider_order_id, provider_payment_id,
              amount_paise, currency, payment_status
       FROM payments
       WHERE ${parentColumn} = ?
         AND provider = ?
         AND provider_order_id = ?
       ORDER BY payment_id DESC
       LIMIT 1
       FOR UPDATE`,
      [parentId, cleanProvider, orderId]
    );

    if (rows.length) existing = rows[0];
  }

  // 3. Otherwise find the latest payment for this parent.
  if (!existing) {
    const [rows] = await connection.execute(
      `SELECT payment_id, booking_id, travel_booking_id,
              provider_order_id, provider_payment_id,
              amount_paise, currency, payment_status
       FROM payments
       WHERE ${parentColumn} = ?
         AND provider = ?
       ORDER BY payment_id DESC
       LIMIT 1
       FOR UPDATE`,
      [parentId, cleanProvider]
    );

    if (rows.length) existing = rows[0];
  }

  if (existing) {
    const sameParent = hasBooking
      ? String(existing.booking_id || "") === String(bookingId) &&
        existing.travel_booking_id == null
      : String(existing.travel_booking_id || "") ===
          String(travelBookingId) &&
        existing.booking_id == null;

    if (!sameParent) {
      throw new Error(
        "Payment is already linked to a different booking."
      );
    }

    if (
      safePaise(existing.amount_paise) !== amount ||
      String(existing.currency).toUpperCase() !== cleanCurrency
    ) {
      throw new Error(
        "Existing payment amount or currency does not match."
      );
    }

    if (
      orderId &&
      existing.provider_order_id &&
      existing.provider_order_id !== orderId
    ) {
      throw new Error("Existing payment order ID mismatch.");
    }

    if (
      paymentId &&
      existing.provider_payment_id &&
      existing.provider_payment_id !== paymentId
    ) {
      throw new Error("Existing payment ID mismatch.");
    }

    const preserveCurrentRefundState =
      preserveRefundState &&
      ["partially_refunded", "refunded"].includes(
        existing.payment_status
      );

    const nextStatus = preserveCurrentRefundState
      ? existing.payment_status
      : resolvePaymentStatus(
          existing.payment_status,
          paymentStatus
        );

    await connection.execute(
      `UPDATE payments
       SET provider_order_id = COALESCE(provider_order_id, ?),
           provider_payment_id = COALESCE(provider_payment_id, ?),
           payment_status = ?,
           paid_at = CASE
             WHEN ? IS NOT NULL
             THEN COALESCE(paid_at, ?)
             WHEN ? IN ('captured', 'partially_refunded', 'refunded')
             THEN COALESCE(paid_at, UTC_TIMESTAMP())
             ELSE paid_at
           END
       WHERE payment_id = ?`,
      [
        orderId,
        paymentId,
        nextStatus,
        paidAt,
        paidAt,
        nextStatus,
        existing.payment_id,
      ]
    );

    return existing.payment_id;
  }

  const [result] = await connection.execute(
    `INSERT INTO payments (
      booking_id,
      travel_booking_id,
      provider,
      provider_order_id,
      provider_payment_id,
      amount_paise,
      currency,
      payment_status,
      paid_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      hasBooking ? bookingId : null,
      hasTravel ? travelBookingId : null,
      cleanProvider,
      orderId,
      paymentId,
      amount,
      cleanCurrency,
      paymentStatus,
      paidAt ||
        (["captured", "partially_refunded", "refunded"].includes(
          paymentStatus
        )
          ? new Date()
          : null),
    ]
  );

  return result.insertId;
}

/**
 * Creates or updates one refund and recalculates cumulative payment status.
 *
 * All processed refunds are summed while the parent payment row is locked.
 */
async function upsertRefundRecord(
  connection,
  {
    bookingId = null,
    travelBookingId = null,
    providerOrderId = null,
    providerPaymentId = null,
    amountPaise,
    providerRefundId,
    refundAmountPaise,
    refundStatus,
    reason = null,
    processedAt = null,
  }
) {
  const paymentAmount = normalizePositivePaise(
    amountPaise,
    "Payment amount"
  );

  const refundAmount = normalizePositivePaise(
    refundAmountPaise,
    "Refund amount"
  );

  if (!REFUND_STATUSES.has(refundStatus)) {
    throw new Error(`Invalid refund status: ${refundStatus}`);
  }

  const cleanRefundId = providerRefundId
    ? String(providerRefundId).trim()
    : "";

  if (cleanRefundId.length > 100) {
    throw new Error("Invalid provider refund ID.");
  }

  if (!cleanRefundId && refundStatus === "processed") {
    throw new Error(
      "A processed refund must have a provider refund ID."
    );
  }

  // A refund event implies that the original payment was captured.
  // Existing partial/refunded states are preserved until aggregation.
  const paymentRowId = await upsertPaymentRecord(connection, {
    bookingId,
    travelBookingId,
    providerOrderId,
    providerPaymentId,
    amountPaise: paymentAmount,
    paymentStatus: "captured",
    preserveRefundState: true,
  });

  if (!cleanRefundId) {
    return { paymentRowId, refundRowId: null };
  }

  const cleanReason = reason
    ? String(reason).slice(0, 255)
    : null;

  // Lock and validate any previously recorded refund with this ID.
  const [existingRows] = await connection.execute(
    `SELECT refund_id, payment_id, refund_amount_paise, refund_status
     FROM refunds
     WHERE provider_refund_id = ?
     LIMIT 1
     FOR UPDATE`,
    [cleanRefundId]
  );

  let refundRowId;

  if (existingRows.length) {
    const row = existingRows[0];

    if (String(row.payment_id) !== String(paymentRowId)) {
      throw new Error(
        "Refund ID is already linked to a different payment."
      );
    }

    if (safePaise(row.refund_amount_paise) !== refundAmount) {
      throw new Error(
        "Existing refund amount does not match the incoming refund."
      );
    }

    const nextStatus = resolveRefundStatus(
      row.refund_status,
      refundStatus
    );

    await connection.execute(
      `UPDATE refunds
       SET refund_status = ?,
           reason = COALESCE(?, reason),
           processed_at = CASE
             WHEN ? = 'processed'
             THEN COALESCE(processed_at, ?, UTC_TIMESTAMP())
             ELSE processed_at
           END
       WHERE refund_id = ?`,
      [
        nextStatus,
        cleanReason,
        nextStatus,
        processedAt,
        row.refund_id,
      ]
    );

    refundRowId = row.refund_id;
  } else {
    const [result] = await connection.execute(
      `INSERT INTO refunds (
        payment_id,
        provider_refund_id,
        refund_amount_paise,
        refund_status,
        reason,
        processed_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      [
        paymentRowId,
        cleanRefundId,
        refundAmount,
        refundStatus,
        cleanReason,
        refundStatus === "processed"
          ? processedAt || new Date()
          : null,
      ]
    );

    refundRowId = result.insertId;
  }

  // Sum all processed refunds for this payment.
  const [sumRows] = await connection.execute(
    `SELECT COALESCE(SUM(refund_amount_paise), 0) AS total_refunded
     FROM refunds
     WHERE payment_id = ?
       AND refund_status = 'processed'`,
    [paymentRowId]
  );

  const totalRefunded = safePaise(sumRows[0]?.total_refunded);

  if (totalRefunded === null) {
    throw new Error("Unable to safely calculate cumulative refunds.");
  }

  if (totalRefunded > paymentAmount) {
    throw new Error(
      "Cumulative processed refunds exceed the original payment amount."
    );
  }

  let nextPaymentStatus = "captured";

  if (totalRefunded > 0) {
    nextPaymentStatus =
      totalRefunded === paymentAmount
        ? "refunded"
        : "partially_refunded";
  }

  await connection.execute(
    `UPDATE payments
     SET payment_status = ?,
         paid_at = COALESCE(paid_at, UTC_TIMESTAMP())
     WHERE payment_id = ?`,
    [nextPaymentStatus, paymentRowId]
  );

  return { paymentRowId, refundRowId };
}

module.exports = {
  validId,
  safePaise,
  paymentInProgress,
  paymentCapturedOrRefunded,
  mapRefundStatus,
  upsertPaymentRecord,
  upsertRefundRecord,
};
