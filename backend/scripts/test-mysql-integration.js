require("dotenv").config({
  path: require("path").resolve(__dirname, "../.env"),
});
process.env.NODE_ENV = "test";

if (process.env.DB_NAME !== "wandernest_test") {
  throw new Error(
    `Integration tests blocked: expected database "wandernest_test", ` +
    `but received "${process.env.DB_NAME}".`
  );
}
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { pool } = require("../config/database");
const razorpayClient = require("../services/razorpayClient");
const app = require("../server");

function signWebhook(bodyString, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(Buffer.from(bodyString, "utf8"))
    .digest("hex");
}

function signPayment(orderId, paymentId, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

function futureIstIso(daysAhead, hhmm) {
  const [hh, mm] = hhmm.split(":").map(Number);
  const now = new Date(Date.now() + daysAhead * 86400000);
  const istParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

  return `${istParts}T${String(hh).padStart(2, "0")}:${String(mm).padStart(
    2,
    "0"
  )}:00+05:30`;
}

async function jsonReq(baseUrl, path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, options);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = text;
  }
  return { status: res.status, headers: res.headers, data };
}

async function run() {
  const originalKeySecret = process.env.RAZORPAY_KEY_SECRET;
  const originalKeyId = process.env.RAZORPAY_KEY_ID;
  const originalWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const originalClient = razorpayClient.client;

  const testWebhookSecret = "whsec_test_wandernest_integration_secret";
  process.env.RAZORPAY_WEBHOOK_SECRET = testWebhookSecret;
  if (!process.env.RAZORPAY_KEY_ID?.startsWith("rzp_test_")) {
    process.env.RAZORPAY_KEY_ID = "rzp_test_mock_key_id";
  }
  if (!process.env.RAZORPAY_KEY_SECRET) {
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_mock_key_secret";
  }

  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  // Mock Razorpay state store (no real Razorpay API calls ever made).
  const mockState = {
    orders: new Map(),
    payments: new Map(),
    refunds: new Map(),
    orderCreateCount: 0,
    refundCallCount: 0,
    nextRefundMode: "processed", // 'processed' | 'pending' | 'throw' | 'mismatch'
    nextRefundFetchStatus: null,
  };

  razorpayClient.client = () => ({
    orders: {
      async create({ amount, currency, receipt }) {
        mockState.orderCreateCount += 1;
        const id = `order_mock_${crypto.randomBytes(6).toString("hex")}`;
        const order = {
          id,
          amount,
          currency,
          receipt,
          status: "created",
          amount_paid: 0,
        };
        mockState.orders.set(id, order);
        return order;
      },
      async fetch(orderId) {
        const order = mockState.orders.get(orderId);
        if (!order) throw new Error("Mock order not found");
        return order;
      },
      async fetchPayments(orderId) {
        const items = [...mockState.payments.values()].filter(
          (p) => p.order_id === orderId
        );
        return { count: items.length, items };
      },
    },
    payments: {
      async fetch(paymentId) {
        const p = mockState.payments.get(paymentId);
        if (!p) throw new Error("Mock payment not found");
        return p;
      },
      async refund(paymentId, { amount }) {
        mockState.refundCallCount += 1;
        if (mockState.nextRefundMode === "throw") {
          throw new Error("Simulated uncertain Razorpay network timeout");
        }
        const payment = mockState.payments.get(paymentId);
        if (mockState.nextRefundMode === "mismatch") {
          return {
            id: `rfnd_bad_${crypto.randomBytes(5).toString("hex")}`,
            payment_id: paymentId,
            amount: amount - 100,
            currency: "INR",
            status: "processed",
          };
        }
        const id = `rfnd_mock_${crypto.randomBytes(6).toString("hex")}`;
        const status =
          mockState.nextRefundMode === "pending" ? "pending" : "processed";
        const refund = {
          id,
          payment_id: paymentId,
          amount,
          currency: "INR",
          status,
        };
        mockState.refunds.set(id, refund);
        if (payment && status === "processed") {
          payment.amount_refunded = amount;
        }
        return refund;
      },
    },
    refunds: {
      async fetch(refundId) {
        const rfnd = mockState.refunds.get(refundId);
        if (!rfnd) throw new Error("Mock refund not found");
        if (mockState.nextRefundFetchStatus) {
          return { ...rfnd, status: mockState.nextRefundFetchStatus };
        }
        return rfnd;
      },
    },
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Keep unique test-account identifiers outside the try block so finally can
  // discover rows even if an API creates a record but a later assertion fails.
  const suffix = crypto.randomUUID();
  const emailA = `usera-${suffix}@wandernest.local`;
  const emailB = `userb-${suffix}@wandernest.local`;

  const createdUserIds = [];
  const createdBookingIds = [];
  const createdTravelIds = [];
  const results = [];

  const pass = (name) => {
    results.push(name);
    console.log(`PASS: ${name}`);
  };

  try {
    // 1. Health check & catalog endpoints
    const health = await jsonReq(baseUrl, "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.success, true);
    assert.equal(health.data.database, "connected");
    pass("GET /api/health (MySQL connected)");

    const destList = await jsonReq(baseUrl, "/api/destinations?q=Goa");
    assert.equal(destList.status, 200);
    assert.equal(destList.data.success, true);
    assert.ok(destList.data.data.some((d) => d.name === "Goa" && d.id === 1));
    assert.ok(Array.isArray(destList.data.data[0].places));
    pass("GET /api/destinations?q=Goa");

    const allDest = await jsonReq(baseUrl, "/api/destinations");
    assert.equal(allDest.status, 200);
    assert.equal(allDest.data.count, 30);
    pass("GET /api/destinations (30 catalog destinations)");

    const singleDest = await jsonReq(baseUrl, "/api/destinations/1");
    assert.equal(singleDest.status, 200);
    assert.equal(singleDest.data.data.name, "Goa");
    assert.equal(singleDest.data.data.hotelCount, 8);
    pass("GET /api/destinations/1 (hotelCount = 8)");

    const hotelsList = await jsonReq(
      baseUrl,
      "/api/hotels?destinationId=1&sort=priceAsc&limit=5"
    );
    assert.equal(hotelsList.status, 200);
    assert.equal(hotelsList.data.count, 5);
    assert.ok(hotelsList.data.data[0].price <= hotelsList.data.data[1].price);
    assert.ok(Array.isArray(hotelsList.data.data[0].amenities));
    pass("GET /api/hotels?destinationId=1&sort=priceAsc&limit=5");

    const singleHotel = await jsonReq(baseUrl, "/api/hotels/101");
    assert.equal(singleHotel.status, 200);
    assert.equal(singleHotel.data.data.id, 101);
    assert.equal(singleHotel.data.data.destinationId, 1);
    pass("GET /api/hotels/101");

    // 2. Auth: signup + login for User A and User B, plus invalid/missing token checks
    const signupA = await jsonReq(baseUrl, "/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "User A", email: emailA, password: "Password123" }),
    });
    if (signupA.data?.user?.id != null) createdUserIds.push(signupA.data.user.id);
    assert.equal(signupA.status, 201);

    const signupB = await jsonReq(baseUrl, "/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "User B", email: emailB, password: "Password123" }),
    });
    if (signupB.data?.user?.id != null) createdUserIds.push(signupB.data.user.id);
    assert.equal(signupB.status, 201);

    const loginA = await jsonReq(baseUrl, "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emailA, password: "Password123" }),
    });
    assert.equal(loginA.status, 200);
    const tokenA = loginA.data.token;

    const loginB = await jsonReq(baseUrl, "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emailB, password: "Password123" }),
    });
    assert.equal(loginB.status, 200);
    const tokenB = loginB.data.token;

    const noAuth = await jsonReq(baseUrl, "/api/bookings");
    assert.equal(noAuth.status, 401);
    const badAuth = await jsonReq(baseUrl, "/api/bookings", {
      headers: { Authorization: "Bearer invalid.jwt.token" },
    });
    assert.equal(badAuth.status, 401);
    pass("Auth & unauthorized rejection (401)");

    // 3. Create hotel booking with coupon, check duplicate reference, check cross-user isolation
    const refHotel = `WN-HOTEL-${suffix.slice(0, 8).toUpperCase()}`;
    const createHotel = await jsonReq(baseUrl, "/api/bookings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        name: "User A",
        email: emailA,
        phone: "9876543210",
        destination: "Goa",
        bookingType: "hotel",
        hotelId: "101",
        duration: "3 Nights / 4 Days",
        checkIn: "2027-06-10",
        checkOut: "2027-06-13",
        rooms: 1,
        adults: 2,
        children: 0,
        payment: "UPI",
        coupon: "WELCOME10",
        reference: refHotel,
      }),
    });
    const bookingHotelId = createHotel.data?.booking?._id;
    if (bookingHotelId != null) createdBookingIds.push(bookingHotelId);
    assert.equal(createHotel.status, 201);
    assert.equal(createHotel.data.booking.pricingVerified, true);

    // Duplicate reference must fail with 409
    const dupRef = await jsonReq(baseUrl, "/api/bookings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        name: "User A",
        email: emailA,
        phone: "9876543210",
        destination: "Goa",
        bookingType: "hotel",
        hotelId: "101",
        checkIn: "2027-06-10",
        checkOut: "2027-06-13",
        rooms: 1,
        adults: 2,
        children: 0,
        payment: "UPI",
        coupon: "WELCOME10",
        reference: refHotel,
      }),
    });
    assert.equal(dupRef.status, 409);

    // Cross-user access checks for User B against User A's booking
    const bList = await jsonReq(baseUrl, "/api/bookings", {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(bList.status, 200);
    assert.equal(bList.data.bookings.length, 0);

    const bQuote = await jsonReq(
      baseUrl,
      `/api/bookings/${bookingHotelId}/cancellation-quote`,
      { headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(bQuote.status, 404);

    const bCancel = await jsonReq(
      baseUrl,
      `/api/bookings/${bookingHotelId}/cancel`,
      { method: "PATCH", headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(bCancel.status, 404);

    const bOrder = await jsonReq(
      baseUrl,
      `/api/payments/${bookingHotelId}/order`,
      { method: "POST", headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(bOrder.status, 404);

    const bPdf = await fetch(
      `${baseUrl}/api/documents/booking/${bookingHotelId}/invoice`,
      { headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(bPdf.status, 404);
    pass("Booking creation, duplicate reference (409), and cross-user isolation (404)");

    // 4. Concurrent order creation + payment verification (mocked Razorpay)
    const beforeOrders = mockState.orderCreateCount;
    const [ord1, ord2] = await Promise.all([
      jsonReq(baseUrl, `/api/payments/${bookingHotelId}/order`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
      }),
      jsonReq(baseUrl, `/api/payments/${bookingHotelId}/order`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
      }),
    ]);
    const ordStatuses = [ord1.status, ord2.status].sort();
    assert.deepEqual(ordStatuses, [200, 409]);
    assert.equal(mockState.orderCreateCount, beforeOrders + 1);
    const createdOrder = ord1.status === 200 ? ord1.data.order : ord2.data.order;

    // Fetch existing order idempotently
    const ordReuse = await jsonReq(
      baseUrl,
      `/api/payments/${bookingHotelId}/order`,
      { method: "POST", headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(ordReuse.status, 200);
    assert.equal(ordReuse.data.order.id, createdOrder.id);

    // Prepare captured mock payment
    const mockPaymentId = `pay_mock_${crypto.randomBytes(6).toString("hex")}`;
    mockState.payments.set(mockPaymentId, {
      id: mockPaymentId,
      order_id: createdOrder.id,
      amount: createdOrder.amount,
      currency: "INR",
      status: "captured",
      amount_refunded: 0,
    });
    createdOrder.amount_paid = createdOrder.amount;

    // Bad signature rejected
    const badVerify = await jsonReq(
      baseUrl,
      `/api/payments/${bookingHotelId}/verify`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          razorpay_order_id: createdOrder.id,
          razorpay_payment_id: mockPaymentId,
          razorpay_signature: "0".repeat(64),
        }),
      }
    );
    assert.equal(badVerify.status, 400);

    // Concurrent valid verify calls should both return 200 without duplicate payment rows
    const validSig = signPayment(createdOrder.id, mockPaymentId, keySecret);
    const [ver1, ver2] = await Promise.all([
      jsonReq(baseUrl, `/api/payments/${bookingHotelId}/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          razorpay_order_id: createdOrder.id,
          razorpay_payment_id: mockPaymentId,
          razorpay_signature: validSig,
        }),
      }),
      jsonReq(baseUrl, `/api/payments/${bookingHotelId}/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          razorpay_order_id: createdOrder.id,
          razorpay_payment_id: mockPaymentId,
          razorpay_signature: validSig,
        }),
      }),
    ]);
    assert.equal(ver1.status, 200);
    assert.equal(ver2.status, 200);
    assert.equal(ver1.data.booking.status, "confirmed");
    assert.equal(ver1.data.booking.paymentStatus, "paid");

    const [paymentRows] = await pool.execute(
      `SELECT payment_status, provider_payment_id FROM payments WHERE booking_id = ?`,
      [bookingHotelId]
    );
    assert.equal(paymentRows.length, 1);
    assert.equal(paymentRows[0].payment_status, "captured");
    assert.equal(paymentRows[0].provider_payment_id, mockPaymentId);
    pass("Concurrent Razorpay order claim, HMAC verify, and payments table sync");

    // 5. PDF downloads for booking (invoice ok, ticket rejected 400, cancellation rejected 409 before cancel)
    const invPdf = await fetch(
      `${baseUrl}/api/documents/booking/${bookingHotelId}/invoice`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(invPdf.status, 200);
    assert.ok(invPdf.headers.get("content-type").includes("application/pdf"));
    const invBuf = Buffer.from(await invPdf.arrayBuffer());
    assert.equal(invBuf.subarray(0, 5).toString("ascii"), "%PDF-");

    const ticketOnBooking = await fetch(
      `${baseUrl}/api/documents/booking/${bookingHotelId}/ticket`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(ticketOnBooking.status, 400);

    const cancelBeforeCancel = await fetch(
      `${baseUrl}/api/documents/booking/${bookingHotelId}/cancellation`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(cancelBeforeCancel.status, 409);
    pass("Booking PDF generation & authorization checks");

    // 6. Concurrent cancellation + pending refund + webhook reconciliation
    mockState.nextRefundMode = "pending";
    const beforeRefunds = mockState.refundCallCount;
    const [can1, can2] = await Promise.all([
      jsonReq(baseUrl, `/api/bookings/${bookingHotelId}/cancel`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${tokenA}` },
      }),
      jsonReq(baseUrl, `/api/bookings/${bookingHotelId}/cancel`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${tokenA}` },
      }),
    ]);
    const canStatuses = [can1.status, can2.status].sort();
    assert.deepEqual(canStatuses, [200, 409]);
    assert.equal(mockState.refundCallCount, beforeRefunds + 1);
    const cancelRes = can1.status === 200 ? can1.data : can2.data;
    assert.equal(cancelRes.booking.status, "cancelled");
    assert.equal(cancelRes.booking.refundStatus, "pending");
    const refundId = cancelRes.booking.razorpayRefundId;
    assert.ok(refundId);

    // Cancellation PDF now succeeds
    const cancelPdf = await fetch(
      `${baseUrl}/api/documents/booking/${bookingHotelId}/cancellation`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(cancelPdf.status, 200);
    assert.equal(
      Buffer.from(await cancelPdf.arrayBuffer()).subarray(0, 5).toString("ascii"),
      "%PDF-"
    );

    // Webhook invalid signature -> 400
    const webhookBody = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: {
          entity: {
            id: refundId,
            payment_id: mockPaymentId,
            amount: cancelRes.booking.refundAmountPaise,
            currency: "INR",
          },
        },
      },
    });
    const badWebhook = await jsonReq(baseUrl, "/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": "f".repeat(64),
      },
      body: webhookBody,
    });
    assert.equal(badWebhook.status, 400);

    // Concurrent first delivery of the same refund.processed webhook.
    // Both requests arrive while the refund is still pending. The handler must
    // process the refund exactly once and acknowledge both deliveries.
    const [goodWebhook1, goodWebhook2] = await Promise.all([
      jsonReq(baseUrl, "/api/webhooks/razorpay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-razorpay-signature": signWebhook(webhookBody, testWebhookSecret),
        },
        body: webhookBody,
      }),
      jsonReq(baseUrl, "/api/webhooks/razorpay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-razorpay-signature": signWebhook(webhookBody, testWebhookSecret),
        },
        body: webhookBody,
      }),
    ]);

    assert.equal(goodWebhook1.status, 200);
    assert.equal(goodWebhook2.status, 200);
    assert.equal(goodWebhook1.data.success, true);
    assert.equal(goodWebhook2.data.success, true);

    // Stale refund.failed webhook must NOT downgrade processed!
    const staleFailBody = JSON.stringify({
      event: "refund.failed",
      payload: {
        refund: {
          entity: {
            id: refundId,
            payment_id: mockPaymentId,
            amount: cancelRes.booking.refundAmountPaise,
            currency: "INR",
          },
        },
      },
    });
    const staleFail = await jsonReq(baseUrl, "/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": signWebhook(staleFailBody, testWebhookSecret),
      },
      body: staleFailBody,
    });
    assert.equal(staleFail.status, 200);

    // Duplicate refund prevention: re-cancelling already-cancelled booking is rejected without refunding again
    const recancel = await jsonReq(baseUrl, `/api/bookings/${bookingHotelId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(recancel.status, 409);
    assert.equal(mockState.refundCallCount, beforeRefunds + 1);

    // Duplicate refund.processed webhook is idempotent and does not duplicate refunds
    const dupWebhook = await jsonReq(baseUrl, "/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": signWebhook(webhookBody, testWebhookSecret),
      },
      body: webhookBody,
    });
    assert.equal(dupWebhook.status, 200);

    // Verify DB state via refund-status endpoint and direct SQL
    const statusCheck = await jsonReq(
      baseUrl,
      `/api/bookings/${bookingHotelId}/refund-status`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(statusCheck.status, 200);
    assert.equal(statusCheck.data.refundStatus, "processed");
    assert.equal(statusCheck.data.booking.paymentStatus, "refunded");

    const [refundDbRows] = await pool.execute(
      `SELECT r.refund_status, p.payment_status
       FROM refunds r
       INNER JOIN payments p ON p.payment_id = r.payment_id
       WHERE r.provider_refund_id = ?`,
      [refundId]
    );
    assert.equal(refundDbRows.length, 1);
    assert.equal(refundDbRows[0].refund_status, "processed");
    assert.equal(refundDbRows[0].payment_status, "refunded");
    pass("Concurrent cancellation, concurrent first webhook delivery, duplicate replay, raw-body signature, and no-downgrade");

    // 7. Uncertain Razorpay refund result moves to review_required & never auto-retries
    const refUncertain = `WN-UNC-${suffix.slice(0, 8).toUpperCase()}`;
    const createUnc = await jsonReq(baseUrl, "/api/bookings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        name: "User A",
        email: emailA,
        phone: "9876543210",
        destination: "Jaipur",
        bookingType: "package",
        packageName: "Royal Rajasthan",
        checkIn: "2027-07-10",
        checkOut: "2027-07-15",
        rooms: 1,
        adults: 2,
        children: 0,
        payment: "Credit/Debit Card",
        reference: refUncertain,
      }),
    });
    const uncBookingId = createUnc.data?.booking?._id;
    if (uncBookingId != null) createdBookingIds.push(uncBookingId);
    assert.equal(createUnc.status, 201);

    const uncOrd = await jsonReq(
      baseUrl,
      `/api/payments/${uncBookingId}/order`,
      { method: "POST", headers: { Authorization: `Bearer ${tokenA}` } }
    );
    const uncPayId = `pay_unc_${crypto.randomBytes(6).toString("hex")}`;
    mockState.payments.set(uncPayId, {
      id: uncPayId,
      order_id: uncOrd.data.order.id,
      amount: uncOrd.data.order.amount,
      currency: "INR",
      status: "captured",
      amount_refunded: 0,
    });
    mockState.orders.get(uncOrd.data.order.id).amount_paid = uncOrd.data.order.amount;

    const uncVer = await jsonReq(
      baseUrl,
      `/api/payments/${uncBookingId}/verify`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          razorpay_order_id: uncOrd.data.order.id,
          razorpay_payment_id: uncPayId,
          razorpay_signature: signPayment(
            uncOrd.data.order.id,
            uncPayId,
            keySecret
          ),
        }),
      }
    );
    assert.equal(uncVer.status, 200);

    mockState.nextRefundMode = "throw";
    const callsBeforeUnc = mockState.refundCallCount;
    const uncCancel = await jsonReq(
      baseUrl,
      `/api/bookings/${uncBookingId}/cancel`,
      { method: "PATCH", headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(uncCancel.status, 409);
    assert.equal(mockState.refundCallCount, callsBeforeUnc + 1);

    // Retry must be blocked without calling Razorpay refund again!
    mockState.nextRefundMode = "processed";
    const uncRetry = await jsonReq(
      baseUrl,
      `/api/bookings/${uncBookingId}/cancel`,
      { method: "PATCH", headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(uncRetry.status, 409);
    assert.equal(mockState.refundCallCount, callsBeforeUnc + 1);

    const [uncRows] = await pool.execute(
      `SELECT cancellation_status, refund_status FROM bookings WHERE booking_id = ?`,
      [uncBookingId]
    );
    assert.equal(uncRows[0].cancellation_status, "review_required");
    assert.equal(uncRows[0].refund_status, "review_required");
    pass("Uncertain Razorpay refund moves to review_required and blocks auto-retry");

    // 8. Travel bookings (roundtrip flight + passengers + payment + ticket PDF + cancel + webhook)
    const inv = await jsonReq(
      baseUrl,
      "/api/travel/inventory?kind=flight&region=domestic"
    );
    assert.equal(inv.status, 200);
    const onward = inv.data.items.find((x) => x.kind === "flight");
    const ret = inv.data.items.find(
      (x) =>
        x.kind === "flight" &&
        x.fromCity === onward.toCity &&
        x.toCity === onward.fromCity
    );
    assert.ok(onward && ret);

    const travelCreate = await jsonReq(baseUrl, "/api/travel/book", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        itemId: onward.id,
        travelDate: futureIstIso(10, onward.departure),
        travelClass: onward.classes[0],
        returnItemId: ret.id,
        returnDate: futureIstIso(12, ret.departure),
        returnTravelClass: ret.classes[0],
        passengers: [
          { name: "Alice Traveler", age: 29, gender: "Female" },
          { name: "Bob Traveler", age: 31, gender: "Male" },
        ],
      }),
    });
    const travelId = travelCreate.data?.booking?._id;
    if (travelId != null) createdTravelIds.push(travelId);
    assert.equal(travelCreate.status, 201);
    assert.equal(travelCreate.data.booking.tripType, "roundtrip");
    assert.equal(travelCreate.data.booking.passengers.length, 2);

    // Cross-user access on travel booking denied
    const travelCrossOrder = await jsonReq(
      baseUrl,
      `/api/travel/${travelId}/order`,
      { method: "POST", headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(travelCrossOrder.status, 404);

    // Ticket PDF rejected before payment (409)
    const ticketUnpaid = await fetch(
      `${baseUrl}/api/documents/travel/${travelId}/ticket`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(ticketUnpaid.status, 409);

    // Order + Verify travel payment
    const trOrd = await jsonReq(baseUrl, `/api/travel/${travelId}/order`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(trOrd.status, 200);
    const trPayId = `pay_tr_${crypto.randomBytes(6).toString("hex")}`;
    mockState.payments.set(trPayId, {
      id: trPayId,
      order_id: trOrd.data.order.id,
      amount: trOrd.data.order.amount,
      currency: "INR",
      status: "captured",
      amount_refunded: 0,
    });
    mockState.orders.get(trOrd.data.order.id).amount_paid = trOrd.data.order.amount;

    const trVer = await jsonReq(baseUrl, `/api/travel/${travelId}/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        razorpay_order_id: trOrd.data.order.id,
        razorpay_payment_id: trPayId,
        razorpay_signature: signPayment(trOrd.data.order.id, trPayId, keySecret),
      }),
    });
    assert.equal(trVer.status, 200);
    assert.equal(trVer.data.booking.status, "confirmed");

    // Ticket PDF succeeds after payment & cross-user fails
    const ticketPaid = await fetch(
      `${baseUrl}/api/documents/travel/${travelId}/ticket`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(ticketPaid.status, 200);
    assert.equal(
      Buffer.from(await ticketPaid.arrayBuffer()).subarray(0, 5).toString("ascii"),
      "%PDF-"
    );
    const ticketCross = await fetch(
      `${baseUrl}/api/documents/travel/${travelId}/ticket`,
      { headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(ticketCross.status, 404);

    // Mine + quote + cancel + refund webhook for travel booking
    const mine = await jsonReq(baseUrl, "/api/travel/mine", {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(mine.status, 200);
    assert.equal(mine.data.bookings[0].passengers.length, 2);

    const trQuote = await jsonReq(baseUrl, `/api/travel/${travelId}/quote`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(trQuote.status, 200);
    assert.equal(trQuote.data.eligible, true);
    assert.equal(trQuote.data.percentage, 100);

    mockState.nextRefundMode = "pending";
    const trCancel = await jsonReq(baseUrl, `/api/travel/${travelId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(trCancel.status, 200);
    assert.equal(trCancel.data.booking.status, "cancelled");

    const trWebhookBody = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: {
          entity: {
            id: trCancel.data.booking.razorpayRefundId,
            payment_id: trPayId,
            amount: trCancel.data.booking.refundAmountPaise,
            currency: "INR",
          },
        },
      },
    });
    const trWebhook = await jsonReq(baseUrl, "/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": signWebhook(trWebhookBody, testWebhookSecret),
      },
      body: trWebhookBody,
    });
    assert.equal(trWebhook.status, 200);

    mockState.nextRefundFetchStatus = "processed";
    const trRefundStatus = await jsonReq(
      baseUrl,
      `/api/travel/${travelId}/refund-status`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(trRefundStatus.status, 200);
    assert.equal(trRefundStatus.data.booking.refundStatus, "processed");
    assert.equal(trRefundStatus.data.booking.paymentStatus, "refunded");
    pass("Travel roundtrip, passengers, Razorpay verify, PDF ticket, cancel & webhook");

    // 8a. Recovery when Razorpay creates a refund but the cancellation DB
    // transaction fails. The refund-status endpoint must reconcile it later.
    const recoveryTravelCreate = await jsonReq(baseUrl, "/api/travel/book", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        itemId: onward.id,
        travelDate: futureIstIso(15, onward.departure),
        travelClass: onward.classes[0],
        passengers: [{ name: "Recovery Traveler", age: 28, gender: "Female" }],
      }),
    });
    assert.equal(recoveryTravelCreate.status, 201);
    const recoveryTravelId = recoveryTravelCreate.data.booking._id;
    createdTravelIds.push(recoveryTravelId);

    const recoveryOrderRes = await jsonReq(
      baseUrl,
      `/api/travel/${recoveryTravelId}/order`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
      }
    );
    assert.equal(recoveryOrderRes.status, 200);
    const recoveryOrder = recoveryOrderRes.data.order;
    const recoveryPaymentId = `pay_recovery_${crypto.randomBytes(6).toString("hex")}`;
    mockState.payments.set(recoveryPaymentId, {
      id: recoveryPaymentId,
      order_id: recoveryOrder.id,
      amount: recoveryOrder.amount,
      currency: "INR",
      status: "captured",
      amount_refunded: 0,
    });
    mockState.orders.get(recoveryOrder.id).amount_paid = recoveryOrder.amount;

    const recoveryVerify = await jsonReq(
      baseUrl,
      `/api/travel/${recoveryTravelId}/verify`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          razorpay_order_id: recoveryOrder.id,
          razorpay_payment_id: recoveryPaymentId,
          razorpay_signature: signPayment(
            recoveryOrder.id,
            recoveryPaymentId,
            keySecret
          ),
        }),
      }
    );
    assert.equal(recoveryVerify.status, 200);

    // Fail exactly the transaction write that finalizes cancellation after
    // the mocked Razorpay refund has already been created. All other SQL,
    // including the review_required marker and later reconciliation, works.
    const originalGetConnection = pool.getConnection.bind(pool);
    let injectedCancellationSaveFailure = false;
    pool.getConnection = async (...args) => {
      const connection = await originalGetConnection(...args);
      return {
        beginTransaction: connection.beginTransaction.bind(connection),
        commit: connection.commit.bind(connection),
        rollback: connection.rollback.bind(connection),
        release: connection.release.bind(connection),
        execute: async (sql, params) => {
          if (
            !injectedCancellationSaveFailure &&
            /^\s*UPDATE\s+travel_bookings\s+SET\s+status\s*=\s*'cancelled'/i.test(
              String(sql)
            )
          ) {
            injectedCancellationSaveFailure = true;
            throw new Error("Injected test failure: cancellation DB save");
          }
          return connection.execute(sql, params);
        },
      };
    };

    let recoveryCancel;
    try {
      mockState.nextRefundMode = "processed";
      recoveryCancel = await jsonReq(
        baseUrl,
        `/api/travel/${recoveryTravelId}/cancel`,
        {
          method: "PATCH",
          headers: { Authorization: `Bearer ${tokenA}` },
        }
      );
    } finally {
      pool.getConnection = originalGetConnection;
    }

    assert.equal(injectedCancellationSaveFailure, true);
    assert.equal(recoveryCancel.status, 409);

    const [recoveryReviewRows] = await pool.execute(
      `SELECT status, cancellation_status, refund_status,
              razorpay_refund_id, razorpay_payment_id
       FROM travel_bookings
       WHERE travel_booking_id = ? AND user_id = ?`,
      [recoveryTravelId, signupA.data.user.id]
    );
    assert.equal(recoveryReviewRows.length, 1);
    assert.notEqual(recoveryReviewRows[0].status, "cancelled");
    assert.equal(recoveryReviewRows[0].cancellation_status, "review_required");
    assert.equal(recoveryReviewRows[0].refund_status, "review_required");
    assert.ok(recoveryReviewRows[0].razorpay_refund_id);
    assert.equal(recoveryReviewRows[0].razorpay_payment_id, recoveryPaymentId);

    // Razorpay already has the processed refund. Reconciliation must now
    // finalize both booking and cancellation state without issuing a new refund.
    const refundCallsBeforeRecovery = mockState.refundCallCount;
    mockState.nextRefundFetchStatus = "processed";
    const recoveryStatus = await jsonReq(
      baseUrl,
      `/api/travel/${recoveryTravelId}/refund-status`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(recoveryStatus.status, 200);
    assert.equal(recoveryStatus.data.booking.status, "cancelled");
    assert.equal(recoveryStatus.data.booking.cancellationStatus, "completed");
    assert.equal(recoveryStatus.data.booking.refundStatus, "processed");
    assert.equal(recoveryStatus.data.booking.paymentStatus, "refunded");
    assert.equal(mockState.refundCallCount, refundCallsBeforeRecovery);

    const [recoveryFinalRows] = await pool.execute(
      `SELECT status, cancellation_status, refund_status
       FROM travel_bookings
       WHERE travel_booking_id = ? AND user_id = ?`,
      [recoveryTravelId, signupA.data.user.id]
    );
    assert.equal(recoveryFinalRows[0].status, "cancelled");
    assert.equal(recoveryFinalRows[0].cancellation_status, "completed");
    assert.equal(recoveryFinalRows[0].refund_status, "processed");
    pass("Travel refund recovery after Razorpay success and cancellation DB save failure");

    mockState.nextRefundFetchStatus = null;

    // 8b. Zero-refund cancellation + in-progress payment release + cab booking
    const todayIst = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const tomorrowIst = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(Date.now() + 86400000));

    const createZero = await jsonReq(baseUrl, "/api/bookings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        name: "User A",
        email: emailA,
        phone: "9876543210",
        destination: "Goa",
        bookingType: "trip",
        checkIn: todayIst,
        checkOut: tomorrowIst,
        rooms: 1,
        adults: 1,
        children: 0,
        payment: "UPI",
        reference: `WN-ZERO-${suffix.slice(0, 8).toUpperCase()}`,
      }),
    });
    const zeroId = createZero.data?.booking?._id;
    if (zeroId != null) createdBookingIds.push(zeroId);
    assert.equal(createZero.status, 201);

    const zeroOrd = await jsonReq(baseUrl, `/api/payments/${zeroId}/order`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const zeroPayId = `pay_zero_${crypto.randomBytes(6).toString("hex")}`;
    mockState.payments.set(zeroPayId, {
      id: zeroPayId,
      order_id: zeroOrd.data.order.id,
      amount: zeroOrd.data.order.amount,
      currency: "INR",
      status: "authorized",
      amount_refunded: 0,
    });

    // Authorized (in-progress) payment must release cancellation lock
    const authCancel = await jsonReq(baseUrl, `/api/bookings/${zeroId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(authCancel.status, 409);
    const afterRelease = await jsonReq(baseUrl, `/api/bookings`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const releasedRow = afterRelease.data.bookings.find((b) => b._id === zeroId);
    assert.equal(releasedRow.cancellationStatus, "none");

    // Capture payment, then cancel on check-in day -> 0% refund
    mockState.payments.get(zeroPayId).status = "captured";
    mockState.orders.get(zeroOrd.data.order.id).amount_paid = zeroOrd.data.order.amount;
    const zeroCancel = await jsonReq(baseUrl, `/api/bookings/${zeroId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(zeroCancel.status, 200);
    assert.equal(zeroCancel.data.booking.status, "cancelled");
    assert.equal(zeroCancel.data.booking.refundStatus, "not_applicable");
    assert.equal(zeroCancel.data.booking.refundAmountPaise, 0);

    // Mock OSRM for cab quote + cab booking
    const realFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).startsWith("https://router.project-osrm.org/")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              code: "Ok",
              routes: [{ distance: 25400, duration: 2400 }],
            };
          },
        };
      }
      return realFetch(url, opts);
    };
    try {
      const pickup = {
        placeId: "osm:node:1",
        address: "Airport Terminal 1, Mumbai, Maharashtra, India",
        lat: 19.0902,
        lon: 72.8628,
      };
      const drop = {
        placeId: "osm:node:2",
        address: "Gateway of India, Colaba, Mumbai, Maharashtra, India",
        lat: 18.922,
        lon: 72.8347,
      };
      const cabQuoteRes = await jsonReq(baseUrl, "/api/travel/cab/quote", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({ pickup, drop, vehicle: "Sedan" }),
      });
      assert.equal(cabQuoteRes.status, 200);
      assert.ok(cabQuoteRes.data.quote.quoteId);

      const cabBookRes = await jsonReq(baseUrl, "/api/travel/book", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          itemId: "CAB",
          travelDate: futureIstIso(3, "10:30"),
          pickup,
          drop,
          vehicle: "Sedan",
          quote: cabQuoteRes.data.quote,
          passengers: [{ name: "Cab Rider", age: 34, gender: "Male" }],
        }),
      });
      assert.equal(cabBookRes.status, 201);
      createdTravelIds.push(cabBookRes.data.booking._id);
      assert.equal(cabBookRes.data.booking.kind, "cab");
      assert.equal(cabBookRes.data.booking.passengers[0].name, "Cab Rider");
    } finally {
      global.fetch = realFetch;
    }
    pass("In-progress payment release, zero-refund cancel, and cab quote/booking");

    // 8c. Partial (50%) and immediate full (100%) refunds with captured payments
    async function createPaidHotelBooking(checkInDate, checkOutDate, tag) {
      const ref = `WN-${tag}-${suffix.slice(0, 6).toUpperCase()}`;
      const created = await jsonReq(baseUrl, "/api/bookings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          name: "User A",
          email: emailA,
          phone: "9876543210",
          destination: "Goa",
          bookingType: "hotel",
          hotelId: "101",
          checkIn: checkInDate,
          checkOut: checkOutDate,
          rooms: 1,
          adults: 2,
          children: 0,
          payment: "UPI",
          reference: ref,
        }),
      });
      assert.equal(created.status, 201);
      const bId = created.data.booking._id;
      createdBookingIds.push(bId);

      const ordRes = await jsonReq(baseUrl, `/api/payments/${bId}/order`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(ordRes.status, 200);
      const order = ordRes.data.order;
      const payId = `pay_${tag}_${crypto.randomBytes(5).toString("hex")}`;
      mockState.payments.set(payId, {
        id: payId,
        order_id: order.id,
        amount: order.amount,
        currency: "INR",
        status: "captured",
        amount_refunded: 0,
      });
      mockState.orders.get(order.id).amount_paid = order.amount;

      const verRes = await jsonReq(baseUrl, `/api/payments/${bId}/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          razorpay_order_id: order.id,
          razorpay_payment_id: payId,
          razorpay_signature: signPayment(order.id, payId, keySecret),
        }),
      });
      assert.equal(verRes.status, 200);
      return { bookingId: bId, orderId: order.id, paymentId: payId, amount: order.amount };
    }

    const istDate = (daysAhead) =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(Date.now() + daysAhead * 86400000));

    // Partial refund: 4 days before check-in => 50% refund
    const partial = await createPaidHotelBooking(istDate(4), istDate(6), "PART");
    mockState.nextRefundMode = "processed";
    const partialCancel = await jsonReq(baseUrl, `/api/bookings/${partial.bookingId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(partialCancel.status, 200);
    assert.equal(partialCancel.data.booking.status, "cancelled");
    assert.equal(partialCancel.data.booking.refundPercentage, 50);
    assert.equal(
      partialCancel.data.booking.refundAmountPaise,
      Math.floor((partial.amount * 50) / 100)
    );
    assert.equal(partialCancel.data.booking.refundStatus, "processed");
    assert.equal(partialCancel.data.booking.paymentStatus, "partially_refunded");

    const [partialPayRows] = await pool.execute(
      `SELECT payment_status FROM payments WHERE booking_id = ?`,
      [partial.bookingId]
    );
    assert.equal(partialPayRows[0].payment_status, "partially_refunded");

    // Full immediate processed refund: 10 days before check-in => 100% refund
    const full = await createPaidHotelBooking(istDate(10), istDate(12), "FULL");
    mockState.nextRefundMode = "processed";
    const fullCancel = await jsonReq(baseUrl, `/api/bookings/${full.bookingId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(fullCancel.status, 200);
    assert.equal(fullCancel.data.booking.refundPercentage, 100);
    assert.equal(fullCancel.data.booking.refundAmountPaise, full.amount);
    assert.equal(fullCancel.data.booking.refundStatus, "processed");
    assert.equal(fullCancel.data.booking.paymentStatus, "refunded");
    pass("Partial (50%) and full (100%) processed refund cancellations");

    // 8d. Payment/order mismatches, reconciliation failures, and manual review scenarios
    // 1) Order mismatch on verify -> 400
    const badVerifyTarget = await createPaidHotelBooking(istDate(10), istDate(12), "VERM");
    const badOrderVerify = await jsonReq(
      baseUrl,
      `/api/payments/${badVerifyTarget.bookingId}/verify`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          razorpay_order_id: "order_wrong_id",
          razorpay_payment_id: badVerifyTarget.paymentId,
          razorpay_signature: signPayment("order_wrong_id", badVerifyTarget.paymentId, keySecret),
        }),
      }
    );
    assert.equal(badOrderVerify.status, 400);

    // 2) Razorpay order amount mismatch during reconciliation -> review_required (409)
    const ordMismatch = await createPaidHotelBooking(istDate(10), istDate(12), "ORDM");
    mockState.orders.get(ordMismatch.orderId).amount = ordMismatch.amount - 500;
    const callsBeforeMismatch = mockState.refundCallCount;
    const ordMismatchRes = await jsonReq(baseUrl, `/api/bookings/${ordMismatch.bookingId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(ordMismatchRes.status, 409);
    assert.equal(mockState.refundCallCount, callsBeforeMismatch);
    const [ordMismatchDb] = await pool.execute(
      `SELECT cancellation_status, refund_status FROM bookings WHERE booking_id = ?`,
      [ordMismatch.bookingId]
    );
    assert.equal(ordMismatchDb[0].cancellation_status, "review_required");

    // 3) Stored paid booking with missing captured payment on order -> review_required (409)
    const missingPay = await createPaidHotelBooking(istDate(10), istDate(12), "MISP");
    mockState.payments.delete(missingPay.paymentId);
    mockState.orders.get(missingPay.orderId).amount_paid = 0;
    const missingPayRes = await jsonReq(baseUrl, `/api/bookings/${missingPay.bookingId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(missingPayRes.status, 409);
    const [missingPayDb] = await pool.execute(
      `SELECT cancellation_status, status FROM bookings WHERE booking_id = ?`,
      [missingPay.bookingId]
    );
    assert.equal(missingPayDb[0].cancellation_status, "review_required");
    assert.equal(missingPayDb[0].status, "confirmed");

    // 4) Reconciliation failure when Razorpay order fetch fails -> review_required (409)
    const recFail = await createPaidHotelBooking(istDate(10), istDate(12), "RECF");
    mockState.orders.delete(recFail.orderId);
    const recFailRes = await jsonReq(baseUrl, `/api/bookings/${recFail.bookingId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(recFailRes.status, 409);
    const [recFailDb] = await pool.execute(
      `SELECT cancellation_status FROM bookings WHERE booking_id = ?`,
      [recFail.bookingId]
    );
    assert.equal(recFailDb[0].cancellation_status, "review_required");

    // 5) Refund response mismatch -> review_required with refund ID saved and retry blocked
    const rfndMismatch = await createPaidHotelBooking(istDate(10), istDate(12), "RFNM");
    mockState.nextRefundMode = "mismatch";
    const callsBeforeRfndMismatch = mockState.refundCallCount;
    const rfndMismatchRes = await jsonReq(baseUrl, `/api/bookings/${rfndMismatch.bookingId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(rfndMismatchRes.status, 409);
    assert.equal(mockState.refundCallCount, callsBeforeRfndMismatch + 1);
    const [rfndMismatchDb] = await pool.execute(
      `SELECT cancellation_status, refund_status, razorpay_refund_id FROM bookings WHERE booking_id = ?`,
      [rfndMismatch.bookingId]
    );
    assert.equal(rfndMismatchDb[0].cancellation_status, "review_required");
    assert.equal(rfndMismatchDb[0].refund_status, "review_required");
    assert.ok(rfndMismatchDb[0].razorpay_refund_id.startsWith("rfnd_bad_"));

    // Retry must be blocked without invoking Razorpay refund again
    mockState.nextRefundMode = "processed";
    const rfndMismatchRetry = await jsonReq(baseUrl, `/api/bookings/${rfndMismatch.bookingId}/cancel`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(rfndMismatchRetry.status, 409);
    assert.equal(mockState.refundCallCount, callsBeforeRfndMismatch + 1);
    pass("Payment/order mismatches, reconciliation failures, and manual review blocks");

    // 9. Foreign-key integrity check on live database
    const [fkCheck] = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM bookings b LEFT JOIN users u ON u.user_id = b.user_id WHERE u.user_id IS NULL) AS orphan_bookings,
        (SELECT COUNT(*) FROM travel_bookings tb LEFT JOIN users u ON u.user_id = tb.user_id WHERE u.user_id IS NULL) AS orphan_travel,
        (SELECT COUNT(*) FROM travel_passengers tp LEFT JOIN travel_bookings tb ON tb.travel_booking_id = tp.travel_booking_id WHERE tb.travel_booking_id IS NULL) AS orphan_passengers,
        (SELECT COUNT(*) FROM payments p WHERE (p.booking_id IS NOT NULL) + (p.travel_booking_id IS NOT NULL) <> 1) AS invalid_payment_parents,
        (SELECT COUNT(*) FROM refunds r LEFT JOIN payments p ON p.payment_id = r.payment_id WHERE p.payment_id IS NULL) AS orphan_refunds
    `);
    assert.deepEqual(fkCheck[0], {
      orphan_bookings: 0,
      orphan_travel: 0,
      orphan_passengers: 0,
      invalid_payment_parents: 0,
      orphan_refunds: 0,
    });
    pass("Database referential integrity & parent exclusivity checks");

    console.log(`\nALL ${results.length} MYSQL INTEGRATION TEST SUITES PASSED`);
  } finally {
    razorpayClient.client = originalClient;
    if (originalWebhookSecret === undefined) {
      delete process.env.RAZORPAY_WEBHOOK_SECRET;
    } else {
      process.env.RAZORPAY_WEBHOOK_SECRET = originalWebhookSecret;
    }
    if (originalKeyId === undefined) delete process.env.RAZORPAY_KEY_ID;
    else process.env.RAZORPAY_KEY_ID = originalKeyId;
    if (originalKeySecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = originalKeySecret;

    // Close the test server before cleaning up database records.
    try {
      await new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }

        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    } catch (serverCloseError) {
      console.error("Server close error:", serverCloseError.message);
      process.exitCode = 1;
    }

    // Clean up test rows in FK-safe order (refunds -> payments -> dependent rows -> parents -> users)
    let conn;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      // Recover test rows by the unique per-run emails. This covers cases where
      // an endpoint committed a row but its response/assertion failed before
      // the corresponding ID could be recorded in the arrays above.
      const [recoveredUsers] = await conn.execute(
        `SELECT user_id FROM users WHERE email IN (?, ?)`,
        [emailA, emailB]
      );
      for (const row of recoveredUsers) createdUserIds.push(row.user_id);
      const userIdsForCleanup = [...new Set(createdUserIds)];

      if (userIdsForCleanup.length) {
        const userPh = userIdsForCleanup.map(() => "?").join(", ");
        const [recoveredBookings] = await conn.execute(
          `SELECT booking_id FROM bookings WHERE user_id IN (${userPh})`,
          userIdsForCleanup
        );
        const [recoveredTravelBookings] = await conn.execute(
          `SELECT travel_booking_id FROM travel_bookings WHERE user_id IN (${userPh})`,
          userIdsForCleanup
        );
        for (const row of recoveredBookings) createdBookingIds.push(row.booking_id);
        for (const row of recoveredTravelBookings) createdTravelIds.push(row.travel_booking_id);
      }

      const bookingIdsForCleanup = [...new Set(createdBookingIds)];
      const travelIdsForCleanup = [...new Set(createdTravelIds)];

      if (bookingIdsForCleanup.length) {
        const ph = bookingIdsForCleanup.map(() => "?").join(", ");

        await conn.execute(
          `DELETE r FROM refunds r
           INNER JOIN payments p ON p.payment_id = r.payment_id
           WHERE p.booking_id IN (${ph})`,
          bookingIdsForCleanup
        );

        await conn.execute(
          `DELETE FROM payments WHERE booking_id IN (${ph})`,
          bookingIdsForCleanup
        );

        // booking_guests may use RESTRICT or CASCADE; delete explicitly for safe cleanup.
        await conn.execute(
          `DELETE FROM booking_guests WHERE booking_id IN (${ph})`,
          bookingIdsForCleanup
        );

        await conn.execute(
          `DELETE FROM bookings WHERE booking_id IN (${ph})`,
          bookingIdsForCleanup
        );
      }

      if (travelIdsForCleanup.length) {
        const ph = travelIdsForCleanup.map(() => "?").join(", ");

        await conn.execute(
          `DELETE r FROM refunds r
           INNER JOIN payments p ON p.payment_id = r.payment_id
           WHERE p.travel_booking_id IN (${ph})`,
          travelIdsForCleanup
        );

        await conn.execute(
          `DELETE FROM payments WHERE travel_booking_id IN (${ph})`,
          travelIdsForCleanup
        );

        // travel_passengers currently cascades on parent deletion; explicit deletion
        // keeps cleanup deterministic even if the FK rule changes later.
        await conn.execute(
          `DELETE FROM travel_passengers WHERE travel_booking_id IN (${ph})`,
          travelIdsForCleanup
        );

        await conn.execute(
          `DELETE FROM travel_bookings WHERE travel_booking_id IN (${ph})`,
          travelIdsForCleanup
        );
      }

      if (userIdsForCleanup.length) {
        const ph = userIdsForCleanup.map(() => "?").join(", ");

        await conn.execute(
          `DELETE FROM users WHERE user_id IN (${ph})`,
          userIdsForCleanup
        );
      }

      await conn.commit();
      console.log("Integration test data cleanup completed.");
    } catch (cleanupError) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error("Cleanup rollback error:", rollbackError.message);
        }
      }

      console.error("Cleanup error:", cleanupError.message);
      process.exitCode = 1;
    } finally {
      if (conn) conn.release();

      try {
        await pool.end();
      } catch (poolError) {
        console.error("Pool shutdown error:", poolError.message);
        process.exitCode = 1;
      }
    }
  }
}

run().catch((error) => {
  console.error("\nMYSQL INTEGRATION TEST FAILED:");
  console.error(error);
  process.exitCode = 1;
});
