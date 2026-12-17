const express = require("express");
const crypto = require("crypto");

const { pool } = require("../config/database");
const auth = require("../middleware/authMiddleware");
const inventory = require("../data/searchInventory");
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

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

const safe = (value) => (typeof value === "string" ? value.trim() : "");

// Flight/train schedules use IST in this demo.
function matchesIstSchedule(value, hhmm) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(hhmm || ""))) {
    return false;
  }

  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return false;

  const ist = new Date(date.getTime() + 330 * 60000);

  return (
    `${String(ist.getUTCHours()).padStart(2, "0")}:` +
    `${String(ist.getUTCMinutes()).padStart(2, "0")}`
  ) === hhmm;
}

function toMySqlDateTime(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 19).replace("T", " ");
}

// =======================================
// MYSQL TRAVEL BOOKING QUERIES & FORMATTERS
// =======================================

const travelSelect = `
  SELECT
    CAST(tb.travel_booking_id AS CHAR) AS _id,
    CAST(tb.user_id AS CHAR) AS user,
    tb.kind,
    tb.item_id AS itemId,
    tb.reference,
    tb.from_city AS fromCity,
    tb.to_city AS toCity,
    tb.travel_date AS travelDate,
    tb.travel_time AS travelTime,
    tb.return_date AS returnDate,
    tb.return_item_id AS returnItemId,
    tb.return_from_city AS returnFromCity,
    tb.return_to_city AS returnToCity,
    tb.return_provider AS returnProvider,
    tb.return_travel_time AS returnTravelTime,
    tb.return_travel_class AS returnTravelClass,
    tb.onward_amount_paise AS onwardAmountPaise,
    tb.return_amount_paise AS returnAmountPaise,
    tb.trip_type AS tripType,
    tb.provider,
    tb.travel_class AS travelClass,
    tb.pickup_place_id AS pickupPlaceId,
    tb.pickup_address AS pickupAddress,
    tb.pickup_lat AS pickupLat,
    tb.pickup_lng AS pickupLng,
    tb.drop_place_id AS dropPlaceId,
    tb.drop_address AS dropAddress,
    tb.drop_lat AS dropLat,
    tb.drop_lng AS dropLng,
    tb.distance_km AS distanceKm,
    tb.duration_text AS durationText,
    tb.vehicle,
    tb.amount_paise AS amountPaise,
    tb.status,
    tb.payment_status AS paymentStatus,
    tb.razorpay_order_id AS razorpayOrderId,
    tb.razorpay_payment_id AS razorpayPaymentId,
    tb.razorpay_refund_id AS razorpayRefundId,
    tb.refund_status AS refundStatus,
    tb.refund_amount_paise AS refundAmountPaise,
    tb.refund_percentage AS refundPercentage,
    tb.refund_processed_at AS refundProcessedAt,
    tb.cancellation_status AS cancellationStatus,
    tb.cancelled_at AS cancelledAt,
    tb.paid_at AS paidAt,
    tb.created_at AS createdAt,
    tb.updated_at AS updatedAt
  FROM travel_bookings tb
`;

function formatTravelRow(row, passengers = []) {
  if (!row) return null;

  const formatted = {
    _id: row._id,
    user: row.user,
    kind: row.kind,
    itemId: row.itemId || undefined,
    reference: row.reference,
    fromCity: row.fromCity,
    toCity: row.toCity,
    travelDate: row.travelDate,
    travelTime: row.travelTime || undefined,
    returnDate: row.returnDate || undefined,
    returnItemId: row.returnItemId || undefined,
    returnFromCity: row.returnFromCity || undefined,
    returnToCity: row.returnToCity || undefined,
    returnProvider: row.returnProvider || undefined,
    returnTravelTime: row.returnTravelTime || undefined,
    returnTravelClass: row.returnTravelClass || undefined,
    onwardAmountPaise:
      row.onwardAmountPaise === null || row.onwardAmountPaise === undefined
        ? undefined
        : Number(row.onwardAmountPaise),
    returnAmountPaise:
      row.returnAmountPaise === null || row.returnAmountPaise === undefined
        ? undefined
        : Number(row.returnAmountPaise),
    tripType: row.tripType || "oneway",
    provider: row.provider,
    travelClass: row.travelClass || undefined,
    passengers,
    distanceKm:
      row.distanceKm === null || row.distanceKm === undefined
        ? undefined
        : Number(row.distanceKm),
    durationText: row.durationText || undefined,
    vehicle: row.vehicle || undefined,
    amountPaise: Number(row.amountPaise),
    status: row.status,
    paymentStatus: row.paymentStatus,
    razorpayOrderId: row.razorpayOrderId || undefined,
    razorpayPaymentId: row.razorpayPaymentId || undefined,
    razorpayRefundId: row.razorpayRefundId || undefined,
    refundStatus: row.refundStatus || "not_applicable",
    refundAmountPaise: Number(row.refundAmountPaise || 0),
    refundPercentage:
      row.refundPercentage === null || row.refundPercentage === undefined
        ? undefined
        : Number(row.refundPercentage),
    refundProcessedAt: row.refundProcessedAt || undefined,
    cancellationStatus: row.cancellationStatus || "none",
    cancelledAt: row.cancelledAt || undefined,
    paidAt: row.paidAt || undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };

  if (row.pickupAddress) {
    formatted.pickup = {
      placeId: row.pickupPlaceId || "",
      address: row.pickupAddress,
      lat: row.pickupLat === null ? undefined : Number(row.pickupLat),
      lng: row.pickupLng === null ? undefined : Number(row.pickupLng),
    };
  }

  if (row.dropAddress) {
    formatted.drop = {
      placeId: row.dropPlaceId || "",
      address: row.dropAddress,
      lat: row.dropLat === null ? undefined : Number(row.dropLat),
      lng: row.dropLng === null ? undefined : Number(row.dropLng),
    };
  }

  return formatted;
}

async function fetchPassengersByBookingIds(bookingIds, runner = pool) {
  if (!bookingIds.length) return new Map();

  const placeholders = bookingIds.map(() => "?").join(", ");
  const [rows] = await runner.execute(
    `SELECT
       CAST(passenger_id AS CHAR) AS _id,
       CAST(travel_booking_id AS CHAR) AS travelBookingId,
       passenger_name AS name,
       age,
       gender
     FROM travel_passengers
     WHERE travel_booking_id IN (${placeholders})
     ORDER BY passenger_id ASC`,
    bookingIds
  );

  const byBooking = new Map();
  for (const row of rows) {
    if (!byBooking.has(row.travelBookingId)) {
      byBooking.set(row.travelBookingId, []);
    }
    byBooking.get(row.travelBookingId).push({
      _id: row._id,
      name: row.name,
      age: row.age === null ? null : Number(row.age),
      gender: row.gender || "",
    });
  }

  return byBooking;
}

async function getOwnedTravelBooking(travelBookingId, userId, runner = pool) {
  const [rows] = await runner.execute(
    `${travelSelect}
     WHERE tb.travel_booking_id = ?
       AND tb.user_id = ?
     LIMIT 1`,
    [travelBookingId, userId]
  );

  if (!rows.length) return null;

  const passengersMap = await fetchPassengersByBookingIds(
    [rows[0]._id],
    runner
  );

  return formatTravelRow(rows[0], passengersMap.get(rows[0]._id) || []);
}

async function markTravelCancellationReview(
  travelBookingId,
  userId,
  refundId = null
) {
  await pool.execute(
    `UPDATE travel_bookings
     SET cancellation_status = 'review_required',
         refund_status = 'review_required',
         razorpay_refund_id = CASE
           WHEN ? IS NULL OR ? = '' THEN razorpay_refund_id
           ELSE ?
         END
     WHERE travel_booking_id = ?
       AND user_id = ?
       AND cancellation_status = 'processing'`,
    [refundId, refundId, refundId, travelBookingId, userId]
  );
}

async function releaseTravelCancellation(travelBookingId, userId) {
  await pool.execute(
    `UPDATE travel_bookings
     SET cancellation_status = 'none',
         refund_status = 'not_applicable'
     WHERE travel_booking_id = ?
       AND user_id = ?
       AND cancellation_status = 'processing'`,
    [travelBookingId, userId]
  );
}

// =======================================
// OPENSTREETMAP + OSRM
// =======================================

const locationCache = new Map();
const cabQuotes = new Map();

let nominatimQueue = Promise.resolve();
let lastNominatimRequest = 0;

const vehicleRates = {
  Mini: 14,
  Sedan: 19,
  SUV: 27,
  Premium: 40,
};

const cabSeats = {
  Mini: 3,
  Sedan: 4,
  SUV: 6,
  Premium: 4,
};

function validPlace(place) {
  if (
    !place ||
    typeof place.address !== "string" ||
    !place.address.trim()
  ) {
    return false;
  }

  const lat = Number(place.lat);
  const lon = Number(place.lon);

  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function placeKey(place) {
  return (
    `${Number(place.lat).toFixed(6)},` +
    `${Number(place.lon).toFixed(6)}`
  );
}

async function mapJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(url, {
      headers,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Map service HTTP ${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

// =======================================
// CAB LOCATION SEARCH
// =======================================

router.get("/cab/locations", auth, async (req, res) => {
  const q = safe(req.query.q);

  if (q.length < 3 || q.length > 150) {
    return fail(res, 400, "Enter 3 to 150 characters");
  }

  const email = safe(process.env.OSM_CONTACT_EMAIL);

  if (!email) {
    return fail(res, 503, "Set OSM_CONTACT_EMAIL in backend .env");
  }

  try {
    const key = q.toLowerCase();
    const cached = locationCache.get(key);

    if (cached && cached.expires > Date.now()) {
      return res.json({
        success: true,
        items: cached.items,
      });
    }

    const job = nominatimQueue.then(async () => {
      const existing = locationCache.get(key);

      if (existing && existing.expires > Date.now()) {
        return existing.items;
      }

      const wait = Math.max(0, 1100 - (Date.now() - lastNominatimRequest));

      if (wait) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }

      lastNominatimRequest = Date.now();

      const params = new URLSearchParams({
        q,
        format: "jsonv2",
        limit: "5",
      });

      const result = await mapJson(
        `https://nominatim.openstreetmap.org/search?${params}`,
        {
          "User-Agent": `WanderNestCollegeDemo/1.0 (${email})`,
          "Accept-Language": "en",
        }
      );

      const items = (Array.isArray(result) ? result : [])
        .filter(
          (place) =>
            place.display_name &&
            Number.isFinite(Number(place.lat)) &&
            Number.isFinite(Number(place.lon))
        )
        .map((place) => ({
          placeId: `osm:${place.osm_type}:${place.osm_id}`,
          address: place.display_name,
          lat: Number(place.lat),
          lon: Number(place.lon),
        }));

      if (locationCache.size >= 200) {
        locationCache.delete(locationCache.keys().next().value);
      }

      locationCache.set(key, {
        items,
        expires: Date.now() + 86400000,
      });

      return items;
    });

    nominatimQueue = job.catch(() => {});

    return res.json({
      success: true,
      items: await job,
    });
  } catch (error) {
    console.error("OSM location search:", error.message);

    return fail(res, 503, "Location search temporarily unavailable");
  }
});

// =======================================
// INVENTORY
// =======================================

router.get("/inventory", (req, res) => {
  const kind = safe(req.query.kind);
  const from = safe(req.query.from).toLowerCase();
  const to = safe(req.query.to).toLowerCase();
  const region = safe(req.query.region);

  const results = inventory.filter(
    (item) =>
      (!kind || item.kind === kind) &&
      (!from || item.fromCity.toLowerCase().includes(from)) &&
      (!to || item.toCity.toLowerCase().includes(to)) &&
      (!region || (region === "international") === item.international)
  );

  res.json({
    success: true,
    items: results,
  });
});

// =======================================
// MY BOOKINGS
// =======================================

router.get("/mine", auth, async (req, res, next) => {
  try {
    const userId = req.user?.id;

    if (!validId(userId)) {
      return fail(res, 401, "Invalid session");
    }

    const [rows] = await pool.execute(
      `${travelSelect}
       WHERE tb.user_id = ?
       ORDER BY tb.created_at DESC, tb.travel_booking_id DESC`,
      [userId]
    );

    const passengersMap = await fetchPassengersByBookingIds(
      rows.map((row) => row._id)
    );

    const bookings = rows.map((row) =>
      formatTravelRow(row, passengersMap.get(row._id) || [])
    );

    res.json({
      success: true,
      bookings,
    });
  } catch (error) {
    next(error);
  }
});

// =======================================
// CREATE BOOKING
// =======================================

router.post("/book", auth, async (req, res, next) => {
  let connection;

  try {
    const userId = req.user?.id;

    if (!validId(userId)) {
      return fail(res, 401, "Invalid session");
    }

    const {
      itemId,
      travelDate,
      travelClass,
      passengers,
      pickup,
      drop,
      vehicle,
      returnItemId,
      returnDate,
      returnTravelClass,
    } = req.body || {};

    const item = inventory.find((x) => x.id === itemId);

    const kind =
      item?.kind || (itemId === "CAB" ? "cab" : null);

    if (!kind) {
      return fail(res, 400, "Invalid service");
    }

    const date = new Date(travelDate);

    if (
      !Number.isFinite(date.getTime()) ||
      date.getTime() < Date.now() - 3600000
    ) {
      return fail(res, 400, "Invalid future departure");
    }

    if (item && !matchesIstSchedule(travelDate, item.departure)) {
      return fail(
        res,
        400,
        "Departure time must match selected journey schedule (IST)"
      );
    }

    if (
      !Array.isArray(passengers) ||
      passengers.length < 1 ||
      passengers.length > 8 ||
      passengers.some(
        (person) =>
          !safe(person?.name) ||
          !Number.isInteger(Number(person.age)) ||
          Number(person.age) < 1 ||
          Number(person.age) > 120
      )
    ) {
      return fail(res, 400, "Valid passenger details required");
    }

    let amountPaise;
    let details = {};

    if (kind === "cab") {
      const quote = req.body.quote;

      if (
        !validPlace(pickup) ||
        !validPlace(drop) ||
        !safe(vehicle) ||
        !quote?.quoteId
      ) {
        return fail(res, 400, "Valid cab route quote required");
      }

      if (
        !cabSeats[vehicle] ||
        passengers.length > cabSeats[vehicle]
      ) {
        return fail(
          res,
          400,
          "Passenger count exceeds selected cab capacity"
        );
      }

      const stored = cabQuotes.get(quote.quoteId);

      if (
        !stored ||
        stored.expires < Date.now() ||
        stored.pickup !== placeKey(pickup) ||
        stored.drop !== placeKey(drop) ||
        stored.vehicle !== vehicle ||
        stored.userId !== String(userId)
      ) {
        return fail(res, 409, "Fare quote expired. Search route again");
      }

      amountPaise = stored.amountPaise;

      const pickupAddress = safe(pickup.address).slice(0, 300);
      const dropAddress = safe(drop.address).slice(0, 300);

      details = {
        fromCity: pickupAddress.slice(0, 150),
        toCity: dropAddress.slice(0, 150),
        pickup: {
          ...stored.pickupLocation,
          address: pickupAddress,
        },
        drop: {
          ...stored.dropLocation,
          address: dropAddress,
        },
        distanceKm: stored.distanceKm,
        durationText: stored.durationText,
        vehicle,
        provider: "WanderNest Demo Cabs",
        tripType: "oneway",
      };
    } else {
      if (!item.classes.includes(travelClass)) {
        return fail(res, 400, "Invalid class");
      }

      const factor = item.classes.indexOf(travelClass) + 1;

      amountPaise =
        item.fare * factor * passengers.length * 100;

      details = {
        itemId: item.id,
        fromCity: item.fromCity,
        toCity: item.toCity,
        provider: item.provider,
        travelTime: item.departure,
        travelClass,
        onwardAmountPaise: amountPaise,
        tripType: "oneway",
      };

      if (returnItemId) {
        if (kind !== "flight") {
          return fail(
            res,
            400,
            "Round trip is available for flights only"
          );
        }

        const back = inventory.find(
          (x) => x.id === returnItemId && x.kind === "flight"
        );

        if (
          !back ||
          back.fromCity.trim().toLowerCase() !==
            item.toCity.trim().toLowerCase() ||
          back.toCity.trim().toLowerCase() !==
            item.fromCity.trim().toLowerCase()
        ) {
          return fail(
            res,
            400,
            "Return flight must reverse the onward route"
          );
        }

        if (!back.classes.includes(returnTravelClass)) {
          return fail(res, 400, "Invalid return travel class");
        }

        const retDate = new Date(returnDate);

        if (!matchesIstSchedule(returnDate, back.departure)) {
          return fail(
            res,
            400,
            "Return departure time must match selected flight schedule (IST)"
          );
        }

        if (
          !Number.isFinite(retDate.getTime()) ||
          retDate.getTime() <= date.getTime() ||
          retDate.getTime() < Date.now()
        ) {
          return fail(res, 400, "Return date must be after departure");
        }

        const retAmount =
          back.fare *
          (back.classes.indexOf(returnTravelClass) + 1) *
          passengers.length *
          100;

        if (!Number.isSafeInteger(retAmount) || retAmount < 100) {
          return fail(res, 400, "Invalid return fare");
        }

        amountPaise += retAmount;

        details = {
          ...details,
          tripType: "roundtrip",
          returnDate: retDate,
          returnItemId: back.id,
          returnFromCity: back.fromCity,
          returnToCity: back.toCity,
          returnProvider: back.provider,
          returnTravelTime: back.departure,
          returnTravelClass,
          returnAmountPaise: retAmount,
        };
      }
    }

    if (!Number.isSafeInteger(amountPaise) || amountPaise < 100) {
      return fail(res, 400, "Invalid price");
    }

    const reference =
      "WN" + crypto.randomBytes(7).toString("hex").toUpperCase();

    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [users] = await connection.execute(
      `SELECT user_id FROM users WHERE user_id = ? LIMIT 1`,
      [userId]
    );

    if (!users.length) {
      await connection.rollback();
      return fail(res, 401, "Invalid session");
    }

    const [insertResult] = await connection.execute(
      `INSERT INTO travel_bookings (
        user_id,
        kind,
        item_id,
        reference,
        from_city,
        to_city,
        travel_date,
        travel_time,
        return_date,
        return_item_id,
        return_from_city,
        return_to_city,
        return_provider,
        return_travel_time,
        return_travel_class,
        onward_amount_paise,
        return_amount_paise,
        trip_type,
        provider,
        travel_class,
        pickup_place_id,
        pickup_address,
        pickup_lat,
        pickup_lng,
        drop_place_id,
        drop_address,
        drop_lat,
        drop_lng,
        distance_km,
        duration_text,
        vehicle,
        amount_paise,
        status,
        payment_status
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'unpaid'
      )`,
      [
        userId,
        kind,
        details.itemId || null,
        reference,
        details.fromCity || null,
        details.toCity || null,
        toMySqlDateTime(date),
        details.travelTime || null,
        details.returnDate ? toMySqlDateTime(details.returnDate) : null,
        details.returnItemId || null,
        details.returnFromCity || null,
        details.returnToCity || null,
        details.returnProvider || null,
        details.returnTravelTime || null,
        details.returnTravelClass || null,
        details.onwardAmountPaise ?? null,
        details.returnAmountPaise ?? null,
        details.tripType || "oneway",
        details.provider || null,
        details.travelClass || null,
        details.pickup?.placeId || null,
        details.pickup?.address || null,
        details.pickup?.lat ?? null,
        details.pickup?.lon ?? details.pickup?.lng ?? null,
        details.drop?.placeId || null,
        details.drop?.address || null,
        details.drop?.lat ?? null,
        details.drop?.lon ?? details.drop?.lng ?? null,
        details.distanceKm ?? null,
        details.durationText || null,
        details.vehicle || null,
        amountPaise,
      ]
    );

    const travelBookingId = String(insertResult.insertId);

    for (const person of passengers) {
      await connection.execute(
        `INSERT INTO travel_passengers (
          travel_booking_id,
          passenger_name,
          age,
          gender
        ) VALUES (?, ?, ?, ?)`,
        [
          travelBookingId,
          safe(person.name).slice(0, 80),
          Number(person.age),
          safe(person.gender).slice(0, 20),
        ]
      );
    }

    const booking = await getOwnedTravelBooking(
      travelBookingId,
      userId,
      connection
    );

    await connection.commit();

    if (kind === "cab") {
      cabQuotes.delete(req.body.quote.quoteId);
    }

    return res.status(201).json({
      success: true,
      booking,
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (_) {
        // Preserve original error.
      }
    }
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

// =======================================
// RAZORPAY ORDER
// =======================================

router.post("/:id/order", auth, async (req, res, next) => {
  try {
    const travelBookingId = req.params.id;
    const userId = req.user?.id;

    if (!validId(travelBookingId) || !validId(userId)) {
      return fail(res, 400, "Invalid ID");
    }

    const booking = await getOwnedTravelBooking(travelBookingId, userId);

    if (!booking) {
      return fail(res, 404, "Not found");
    }

    if (
      booking.status === "cancelled" ||
      booking.cancellationStatus !== "none"
    ) {
      return fail(res, 409, "Cancellation in progress");
    }

    if (
      ["paid", "refunded", "partially_refunded"].includes(
        booking.paymentStatus
      )
    ) {
      return fail(res, 409, "Already paid");
    }

    if (
      !Number.isSafeInteger(booking.amountPaise) ||
      booking.amountPaise < 100
    ) {
      return fail(res, 400, "Invalid booking amount");
    }

    const razorpay = razorpayClient.client();

    if (booking.razorpayOrderId) {
      const order = await razorpay.orders.fetch(booking.razorpayOrderId);

      if (
        order.amount !== booking.amountPaise ||
        (order.currency && order.currency !== "INR")
      ) {
        return fail(res, 409, "Amount mismatch");
      }

      return res.json({
        success: true,
        order,
        keyId: process.env.RAZORPAY_KEY_ID,
      });
    }

    const [claim] = await pool.execute(
      `UPDATE travel_bookings
       SET payment_status = 'pending'
       WHERE travel_booking_id = ?
         AND user_id = ?
         AND payment_status = 'unpaid'
         AND status = 'pending'
         AND (razorpay_order_id IS NULL OR razorpay_order_id = '')
         AND cancellation_status = 'none'`,
      [travelBookingId, userId]
    );

    if (claim.affectedRows !== 1) {
      return fail(res, 409, "Booking changed");
    }

    const order = await razorpay.orders.create({
      amount: booking.amountPaise,
      currency: "INR",
      receipt: booking.reference,
    });

    if (
      !order?.id ||
      order.amount !== booking.amountPaise ||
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
        `UPDATE travel_bookings
         SET razorpay_order_id = ?
         WHERE travel_booking_id = ?
           AND user_id = ?
           AND payment_status = 'pending'
           AND cancellation_status = 'none'
           AND (razorpay_order_id IS NULL OR razorpay_order_id = '')`,
        [order.id, travelBookingId, userId]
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
        travelBookingId,
        providerOrderId: order.id,
        amountPaise: booking.amountPaise,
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
      order,
      keyId: process.env.RAZORPAY_KEY_ID,
    });
  } catch (error) {
    next(error);
  }
});

// =======================================
// VERIFY PAYMENT
// =======================================

router.post("/:id/verify", auth, async (req, res, next) => {
  try {
    const travelBookingId = req.params.id;
    const userId = req.user?.id;

    if (!validId(travelBookingId) || !validId(userId)) {
      return fail(res, 400, "Invalid ID");
    }

    const booking = await getOwnedTravelBooking(travelBookingId, userId);

    if (!booking) {
      return fail(res, 404, "Not found");
    }

    if (
      booking.status === "cancelled" ||
      booking.cancellationStatus !== "none"
    ) {
      return fail(res, 409, "Cancellation in progress");
    }

    const {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
    } = req.body || {};

    if (
      typeof orderId !== "string" ||
      !orderId.trim() ||
      typeof paymentId !== "string" ||
      !paymentId.trim() ||
      typeof signature !== "string" ||
      !/^[a-f0-9]{64}$/i.test(signature) ||
      booking.razorpayOrderId !== orderId.trim()
    ) {
      return fail(res, 400, "Invalid payment verification");
    }

    const cleanOrderId = orderId.trim();
    const cleanPaymentId = paymentId.trim();

    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!keySecret) {
      return fail(res, 503, "Payment verification is not configured");
    }

    const expected = crypto
      .createHmac("sha256", keySecret)
      .update(`${cleanOrderId}|${cleanPaymentId}`)
      .digest("hex");

    if (
      !crypto.timingSafeEqual(
        Buffer.from(signature, "hex"),
        Buffer.from(expected, "hex")
      )
    ) {
      return fail(res, 400, "Invalid signature");
    }

    const payment = await razorpayClient.client().payments.fetch(cleanPaymentId);

    if (
      !payment ||
      payment.id !== cleanPaymentId ||
      payment.order_id !== cleanOrderId ||
      payment.amount !== booking.amountPaise ||
      payment.currency !== "INR" ||
      payment.status !== "captured"
    ) {
      return fail(res, 409, "Payment mismatch");
    }

    if (booking.paymentStatus === "paid") {
      if (booking.razorpayPaymentId === cleanPaymentId) {
        return res.json({
          success: true,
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
        `UPDATE travel_bookings
         SET payment_status = 'paid',
             status = 'confirmed',
             razorpay_payment_id = ?,
             paid_at = COALESCE(paid_at, UTC_TIMESTAMP())
         WHERE travel_booking_id = ?
           AND user_id = ?
           AND status = 'pending'
           AND cancellation_status = 'none'
           AND razorpay_order_id = ?
           AND payment_status IN ('unpaid', 'pending')
           AND amount_paise = ?`,
        [
          cleanPaymentId,
          travelBookingId,
          userId,
          cleanOrderId,
          payment.amount,
        ]
      );

      if (updateResult.affectedRows !== 1) {
        const latest = await getOwnedTravelBooking(
          travelBookingId,
          userId,
          connection
        );
        await connection.rollback();

        if (latest?.razorpayPaymentId === cleanPaymentId) {
          return res.json({
            success: true,
            booking: latest,
          });
        }

        return fail(res, 409, "Booking changed");
      }

      await upsertPaymentRecord(connection, {
        travelBookingId,
        providerOrderId: cleanOrderId,
        providerPaymentId: cleanPaymentId,
        amountPaise: payment.amount,
        currency: "INR",
        paymentStatus: "captured",
      });

      const updated = await getOwnedTravelBooking(
        travelBookingId,
        userId,
        connection
      );

      await connection.commit();

      return res.json({
        success: true,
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

// =======================================
// CANCELLATION POLICY
// =======================================

function percent(booking) {
  const hours =
    (new Date(booking.travelDate).getTime() - Date.now()) / 3600000;

  if (hours < 0) return null;

  if (booking.kind === "cab") {
    return hours >= 24 ? 100 : hours >= 6 ? 50 : 0;
  }

  return hours >= 168 ? 100 : hours >= 72 ? 50 : 0;
}

router.get("/:id/quote", auth, async (req, res, next) => {
  try {
    const travelBookingId = req.params.id;
    const userId = req.user?.id;

    if (!validId(travelBookingId) || !validId(userId)) {
      return fail(res, 400, "Invalid ID");
    }

    const booking = await getOwnedTravelBooking(travelBookingId, userId);

    if (!booking) {
      return fail(res, 404, "Not found");
    }

    const pct = percent(booking);

    res.json({
      success: true,
      eligible:
        pct !== null &&
        booking.status !== "cancelled" &&
        booking.cancellationStatus === "none",
      percentage: pct,
      refundAmountPaise:
        booking.paymentStatus === "paid" && pct !== null
          ? Math.floor((booking.amountPaise * pct) / 100)
          : 0,
    });
  } catch (error) {
    next(error);
  }
});

// =======================================
// CANCEL BOOKING
// =======================================

router.patch("/:id/cancel", auth, async (req, res, next) => {
  const travelBookingId = req.params.id;
  const userId = req.user?.id;

  try {
    if (!validId(travelBookingId) || !validId(userId)) {
      return fail(res, 400, "Invalid ID");
    }

    const booking = await getOwnedTravelBooking(travelBookingId, userId);

    if (!booking) {
      return fail(res, 404, "Not found");
    }

    const pct = percent(booking);

    if (
      pct === null ||
      booking.status === "cancelled" ||
      booking.cancellationStatus !== "none"
    ) {
      return fail(res, 409, "Cancellation unavailable");
    }

    const [claim] = await pool.execute(
      `UPDATE travel_bookings
       SET cancellation_status = 'processing',
           refund_status = 'not_started'
       WHERE travel_booking_id = ?
         AND user_id = ?
         AND status IN ('pending', 'confirmed')
         AND cancellation_status = 'none'`,
      [travelBookingId, userId]
    );

    if (claim.affectedRows !== 1) {
      return fail(res, 409, "Cancellation already started");
    }

    const review = async (message, refundId = null) => {
      await markTravelCancellationReview(travelBookingId, userId, refundId);

      return fail(
        res,
        409,
        `${message} Check Razorpay manually; do not retry.`
      );
    };

    const release = async (message) => {
      await releaseTravelCancellation(travelBookingId, userId);
      return fail(res, 409, message);
    };

    try {
      const storedAmount = safePaise(booking.amountPaise);

      const reconciliation = await reconcileOrderForCancellation(
        () => razorpayClient.client(),
        {
          orderId: booking.razorpayOrderId || "",
          expectedAmountPaise: storedAmount,
          storedPaymentId: booking.razorpayPaymentId || "",
          storedPaymentStatus: booking.paymentStatus,
        }
      );

      if (reconciliation.outcome === "release") {
        return await release(reconciliation.message);
      }

      if (reconciliation.outcome === "review") {
        return await review(reconciliation.message);
      }

      const payment = reconciliation.payment;
      const actualPct = percent(booking);

      if (actualPct === null) {
        return await release("Departure already passed");
      }

      const amount = payment
        ? Math.floor((payment.amount * actualPct) / 100)
        : 0;

      if (!payment || amount === 0) {
        let connection;
        try {
          connection = await pool.getConnection();
          await connection.beginTransaction();

          const [updated] = await connection.execute(
            `UPDATE travel_bookings
             SET status = 'cancelled',
                 cancelled_at = UTC_TIMESTAMP(),
                 cancellation_status = 'completed',
                 refund_percentage = ?,
                 refund_amount_paise = 0,
                 refund_status = 'not_applicable',
                 razorpay_payment_id = ?,
                 payment_status = ?,
                 paid_at = CASE
                   WHEN ? = 'paid'
                   THEN COALESCE(paid_at, UTC_TIMESTAMP())
                   ELSE paid_at
                 END
             WHERE travel_booking_id = ?
               AND user_id = ?
               AND cancellation_status = 'processing'`,
            [
              actualPct,
              payment?.id || booking.razorpayPaymentId || null,
              payment ? "paid" : booking.paymentStatus,
              payment ? "paid" : booking.paymentStatus,
              travelBookingId,
              userId,
            ]
          );

          if (updated.affectedRows !== 1) {
            await connection.rollback();
            return await review("Cancellation update failed");
          }

          if (payment) {
            await upsertPaymentRecord(connection, {
              travelBookingId,
              providerOrderId: booking.razorpayOrderId,
              providerPaymentId: payment.id,
              amountPaise: payment.amount,
              paymentStatus: "captured",
            });
          }

          const updatedBooking = await getOwnedTravelBooking(
            travelBookingId,
            userId,
            connection
          );

          await connection.commit();

          return res.json({
            success: true,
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

      // Save refund intent before calling Razorpay.
      const [intent] = await pool.execute(
        `UPDATE travel_bookings
         SET refund_percentage = ?,
             refund_amount_paise = ?,
             razorpay_payment_id = ?,
             payment_status = 'paid',
             paid_at = COALESCE(paid_at, UTC_TIMESTAMP()),
             refund_status = 'review_required'
         WHERE travel_booking_id = ?
           AND user_id = ?
           AND cancellation_status = 'processing'`,
        [actualPct, amount, payment.id, travelBookingId, userId]
      );

      if (intent.affectedRows !== 1) {
        return await review("Unable to save refund intent");
      }

      let refund;

      try {
        refund = await razorpayClient.client().payments.refund(payment.id, {
          amount,
          speed: "normal",
          notes: {
            bookingId: String(travelBookingId),
            kind: booking.kind,
          },
        });
      } catch (_) {
        return await review("Refund result uncertain");
      }

      if (
        !refund ||
        !refund.id ||
        refund.payment_id !== payment.id ||
        refund.amount !== amount ||
        (refund.currency && refund.currency !== "INR")
      ) {
        return await review(
          "Refund response mismatch",
          refund?.id || null
        );
      }

      const refundStatus = mapRefundStatus(refund.status);

      if (!refundStatus) {
        return await review("Unexpected refund status", refund.id);
      }

      const processed = refundStatus === "processed";
      const processedAt = processed ? new Date() : null;

      let connection;
      try {
        connection = await pool.getConnection();
        await connection.beginTransaction();

        const [completed] = await connection.execute(
          `UPDATE travel_bookings
           SET status = 'cancelled',
               cancelled_at = UTC_TIMESTAMP(),
               cancellation_status = 'completed',
               razorpay_refund_id = ?,
               refund_status = ?,
               refund_processed_at = ?,
               payment_status = ?
           WHERE travel_booking_id = ?
             AND user_id = ?
             AND cancellation_status = 'processing'`,
          [
            refund.id,
            refundStatus,
            processedAt,
            processed
              ? amount === payment.amount
                ? "refunded"
                : "partially_refunded"
              : "paid",
            travelBookingId,
            userId,
          ]
        );

        if (completed.affectedRows !== 1) {
          await connection.rollback();
          return await review(
            "Refund created but booking update failed",
            refund.id
          );
        }

        await upsertRefundRecord(connection, {
          travelBookingId,
          providerOrderId: booking.razorpayOrderId,
          providerPaymentId: payment.id,
          amountPaise: payment.amount,
          providerRefundId: refund.id,
          refundAmountPaise: amount,
          refundStatus,
          reason: `Travel ${booking.kind} cancellation (${actualPct}%)`,
          processedAt,
        });

        const updatedBooking = await getOwnedTravelBooking(
          travelBookingId,
          userId,
          connection
        );

        await connection.commit();

        return res.json({
          success: true,
          booking: updatedBooking,
        });
      } catch (txError) {
        console.error("Travel cancellation DB sync error:", txError.message);
        if (connection) {
          try {
            await connection.rollback();
          } catch (_) {
            // Preserve review handling.
          }
        }
        return await review("Refund reconciliation save failed", refund.id);
      } finally {
        if (connection) connection.release();
      }
    } catch (_) {
      return await review("Cancellation reconciliation uncertain");
    }
  } catch (error) {
    next(error);
  }
});

// =======================================
// REFUND STATUS
// =======================================

router.get("/:id/refund-status", auth, async (req, res, next) => {
  const travelBookingId = req.params.id;
  const userId = req.user?.id;

  try {
    if (!validId(travelBookingId) || !validId(userId)) {
      return fail(res, 400, "Invalid ID");
    }

    const booking = await getOwnedTravelBooking(travelBookingId, userId);

    if (!booking) {
      return fail(res, 404, "Not found");
    }

    // A refund may need reconciliation after the cancellation transaction
    // failed. In that case the booking can still be pending or confirmed,
    // while cancellation_status is review_required.
    const recoverableCancellation =
      booking.status === "cancelled" ||
      booking.cancellationStatus === "review_required";

    if (
      !booking.razorpayRefundId ||
      !booking.razorpayPaymentId ||
      !recoverableCancellation
    ) {
      return fail(res, 409, "No refund reference");
    }

    if (booking.refundStatus === "processed") {
      return res.json({
        success: true,
        booking,
      });
    }

    let refund;

    try {
      refund = await razorpayClient
        .client()
        .refunds.fetch(booking.razorpayRefundId);
    } catch (_) {
      return fail(
        res,
        502,
        "Unable to fetch refund status from Razorpay. Try again later."
      );
    }

    const storedRefundAmount = safePaise(booking.refundAmountPaise);
    const verifiedAmount = safePaise(booking.amountPaise);

    if (
      !refund ||
      refund.payment_id !== booking.razorpayPaymentId ||
      storedRefundAmount === null ||
      refund.amount !== storedRefundAmount ||
      refund.id !== booking.razorpayRefundId ||
      (refund.currency && refund.currency !== "INR")
    ) {
      return fail(res, 409, "Refund mismatch");
    }

    if (verifiedAmount === null || storedRefundAmount > verifiedAmount) {
      return fail(
        res,
        409,
        "Stored refund amount is invalid. Manual review required."
      );
    }

    const status = mapRefundStatus(refund.status);

    if (!status) {
      return fail(res, 409, "Unsupported refund status");
    }

    let connection;

    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [updateResult] = await connection.execute(
        `UPDATE travel_bookings
         SET refund_status = CASE
               WHEN ? = 'processed' THEN 'processed'
               WHEN refund_status = 'processed' THEN 'processed'
               WHEN refund_status = 'failed' THEN 'failed'
               WHEN refund_status = 'review_required'
                    AND ? = 'pending' THEN 'review_required'
               ELSE ?
             END,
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
             status = CASE
               WHEN ? = 'processed' THEN 'cancelled'
               ELSE status
             END,
             cancellation_status = CASE
               WHEN ? = 'processed' THEN 'completed'
               ELSE cancellation_status
             END,
             cancelled_at = CASE
               WHEN ? = 'processed'
               THEN COALESCE(cancelled_at, UTC_TIMESTAMP())
               ELSE cancelled_at
             END
         WHERE travel_booking_id = ?
           AND user_id = ?
           AND (
             status = 'cancelled'
             OR cancellation_status = 'review_required'
           )
           AND razorpay_refund_id = ?
           AND refund_status <> 'processed'`,
        [
          status,
          status,
          status,
          status,
          status,
          storedRefundAmount,
          verifiedAmount,
          status,
          status,
          status,
          status,
          travelBookingId,
          userId,
          refund.id,
        ]
      );

      if (updateResult.affectedRows === 1) {
        await upsertRefundRecord(connection, {
          travelBookingId,
          providerOrderId: booking.razorpayOrderId,
          providerPaymentId: booking.razorpayPaymentId,
          amountPaise: verifiedAmount,
          providerRefundId: refund.id,
          refundAmountPaise: storedRefundAmount,
          refundStatus: status,
          processedAt: status === "processed" ? new Date() : null,
        });
      }

      const latest = await getOwnedTravelBooking(
        travelBookingId,
        userId,
        connection
      );

      if (!latest) {
        await connection.rollback();
        return fail(res, 404, "Not found");
      }

      await connection.commit();

      if (
        updateResult.affectedRows === 0 &&
        latest.refundStatus !== "processed"
      ) {
        return fail(
          res,
          409,
          "Refund status changed concurrently. Fetch the latest status again."
        );
      }

      return res.json({
        success: true,
        booking: latest,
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
// =======================================
// CAB QUOTE USING OSRM
// =======================================

router.post("/cab/quote", auth, async (req, res) => {
  try {
    const { pickup, drop, vehicle } = req.body || {};

    if (
      !validPlace(pickup) ||
      !validPlace(drop) ||
      !Object.prototype.hasOwnProperty.call(vehicleRates, vehicle)
    ) {
      return fail(res, 400, "Select valid pickup, drop and vehicle");
    }

    if (placeKey(pickup) === placeKey(drop)) {
      return fail(res, 400, "Pickup and drop must be different");
    }

    const coordinates =
      `${Number(pickup.lon)},${Number(pickup.lat)};` +
      `${Number(drop.lon)},${Number(drop.lat)}`;

    const url =
      "https://router.project-osrm.org/route/v1/driving/" +
      coordinates +
      "?overview=false&alternatives=false&steps=false";

    const data = await mapJson(url);
    const route = data.routes?.[0];

    if (
      data.code !== "Ok" ||
      !route ||
      !Number.isFinite(route.distance) ||
      !Number.isFinite(route.duration) ||
      route.distance <= 0
    ) {
      return fail(res, 422, "Driving route unavailable for selected locations");
    }

    const distanceKm = route.distance / 1000;

    const totalMinutes = Math.max(1, Math.round(route.duration / 60));

    const hours = Math.floor(totalMinutes / 60);

    const minutes = totalMinutes % 60;

    const durationText = hours
      ? `${hours} hr${minutes ? ` ${minutes} min` : ""}`
      : `${minutes} min`;

    const amountPaise = Math.round(
      (150 + distanceKm * vehicleRates[vehicle]) * 100
    );

    if (!Number.isSafeInteger(amountPaise) || amountPaise < 100) {
      return fail(res, 422, "Invalid route fare");
    }

    for (const [id, stored] of cabQuotes) {
      if (stored.expires < Date.now()) {
        cabQuotes.delete(id);
      }
    }

    const quoteId = crypto.randomBytes(18).toString("hex");

    const cleanPlace = (place) => ({
      placeId: safe(place.placeId),
      address: safe(place.address).slice(0, 300),
      lat: Number(place.lat),
      lon: Number(place.lon),
    });

    cabQuotes.set(quoteId, {
      userId: String(req.user.id),
      pickup: placeKey(pickup),
      drop: placeKey(drop),
      pickupAddress: safe(pickup.address).slice(0, 300),
      dropAddress: safe(drop.address).slice(0, 300),
      pickupLocation: cleanPlace(pickup),
      dropLocation: cleanPlace(drop),
      vehicle,
      amountPaise,
      distanceKm,
      durationText,
      expires: Date.now() + 600000,
    });

    return res.json({
      success: true,
      quote: {
        quoteId,
        amountPaise,
        distanceKm,
        durationText,
        vehicle,
        expiresInSeconds: 600,
      },
    });
  } catch (error) {
    console.error("OSRM cab quote:", error.message);

    return fail(res, 503, "Driving route service unavailable. Try again");
  }
});

module.exports = router;
module.exports.getOwnedTravelBooking = getOwnedTravelBooking;
module.exports.formatTravelRow = formatTravelRow;
