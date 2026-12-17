/**
 * Shared Razorpay order/payment reconciliation before booking cancellation.
 */

const {
  safePaise,
  paymentInProgress,
  paymentCapturedOrRefunded,
} = require("./paymentRecords");

/**
 * Reconciles Razorpay order and payment state before cancelling a booking.
 * Returns { outcome: "ok", payment } | { outcome: "release", message } | { outcome: "review", message }.
 */
async function reconcileOrderForCancellation(
  clientOrGetter,
  { orderId, expectedAmountPaise, storedPaymentId, storedPaymentStatus }
) {
  if (!orderId) {
    if (
      storedPaymentId ||
      ["paid", "refunded", "partially_refunded"].includes(storedPaymentStatus)
    ) {
      return {
        outcome: "review",
        message: "Payment details exist without a Razorpay order ID.",
      };
    }

    return { outcome: "ok", payment: null };
  }

  if (expectedAmountPaise === null) {
    return {
      outcome: "review",
      message:
        "Cannot verify Razorpay order without a valid stored booking amount.",
    };
  }

  let razorpay;
  let order;
  let paymentList;

  try {
    razorpay =
      typeof clientOrGetter === "function" ? clientOrGetter() : clientOrGetter;
    order = await razorpay.orders.fetch(orderId);
    paymentList = await razorpay.orders.fetchPayments(orderId);
  } catch (_) {
    return {
      outcome: "review",
      message: "Unable to reconcile Razorpay order and payments.",
    };
  }

  if (
    !order ||
    order.id !== orderId ||
    order.currency !== "INR" ||
    order.amount !== expectedAmountPaise
  ) {
    return {
      outcome: "review",
      message:
        "Razorpay order amount or currency does not match the verified booking.",
    };
  }

  const payments = Array.isArray(paymentList?.items)
    ? paymentList.items
    : Array.isArray(paymentList?.payments)
      ? paymentList.payments
      : [];

  if (
    Number.isFinite(Number(paymentList?.count)) &&
    Number(paymentList.count) > payments.length
  ) {
    return {
      outcome: "review",
      message: "Razorpay payment list is incomplete.",
    };
  }

  if (payments.some((payment) => paymentInProgress(payment.status))) {
    return {
      outcome: "release",
      message:
        "Payment is still in progress. Try cancellation after payment settlement.",
    };
  }

  const capturedPayments = payments.filter((payment) =>
    paymentCapturedOrRefunded(payment.status)
  );

  if (capturedPayments.length > 1) {
    return {
      outcome: "review",
      message:
        "Multiple captured or refunded payments were found for this order.",
    };
  }

  if (capturedPayments.length === 0) {
    if (safePaise(order.amount_paid || 0) > 0) {
      return {
        outcome: "review",
        message:
          "Razorpay reports a paid order but no captured payment was found.",
      };
    }

    if (
      storedPaymentId ||
      ["paid", "refunded", "partially_refunded"].includes(storedPaymentStatus)
    ) {
      return {
        outcome: "review",
        message:
          "Stored payment details exist but no captured payment was found for this order.",
      };
    }

    return { outcome: "ok", payment: null };
  }

  const listedPayment = capturedPayments[0];
  let payment;

  try {
    payment = await razorpay.payments.fetch(listedPayment.id);
  } catch (_) {
    return {
      outcome: "review",
      message: "Unable to verify the captured Razorpay payment.",
    };
  }

  if (
    !payment ||
    payment.id !== listedPayment.id ||
    payment.order_id !== orderId ||
    payment.currency !== "INR" ||
    payment.amount !== expectedAmountPaise
  ) {
    return {
      outcome: "review",
      message: "Razorpay payment details do not match the verified booking.",
    };
  }

  if (payment.status !== "captured") {
    return {
      outcome: "review",
      message: "Payment is already refunded or is no longer captured.",
    };
  }

  if (safePaise(payment.amount_refunded || 0) !== 0) {
    return {
      outcome: "review",
      message: "Payment already has a refund recorded.",
    };
  }

  if (storedPaymentId && storedPaymentId !== payment.id) {
    return {
      outcome: "review",
      message:
        "Stored payment ID does not match the Razorpay order payment.",
    };
  }

  return { outcome: "ok", payment };
}

module.exports = { reconcileOrderForCancellation };
