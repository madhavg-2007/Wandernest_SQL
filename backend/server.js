require("dotenv").config();

const express = require("express");
const cors = require("cors");

const { pool, testDatabaseConnection } = require("./config/database");

const authRoutes = require("./routes/auth");
const bookingRoutes = require("./routes/bookings");
const paymentRoutes = require("./routes/payments");
const refundWebhookRoutes = require("./routes/refundWebhook");
const travelRoutes = require("./routes/travel");
const travelPdfRoutes = require("./routes/travelPdf");

const app = express();

const PORT = Number(process.env.PORT) || 5000;

// ======================================
// CORS - ALLOW FRONTEND
// ======================================

const allowedOrigins = new Set(
  [
    "http://localhost:5173",
    "http://localhost:5174",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:5174",
    process.env.FRONTEND_ORIGIN,
  ].filter(Boolean)
);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) {
        return callback(null, true);
      }

      return callback(new Error("Origin is not allowed by CORS"));
    },

    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],

    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

// ======================================
// RAZORPAY REFUND WEBHOOK
// IMPORTANT: BEFORE express.json()
// ======================================

app.use(
  "/api/webhooks/razorpay",
  express.raw({
    type: "application/json",
    limit: "1mb",
  }),
  refundWebhookRoutes
);

// ======================================
// JSON MIDDLEWARE
// ======================================

app.use(express.json({ limit: "1mb" }));

app.all("/api/chat", async (req, res, next) => {
  try {
    const { default: chat } = await import("../api/chat.js");
    await chat(req, res);
  } catch (error) {
    next(error);
  }
});

app.use("/api/travel", travelRoutes);
app.use("/api/documents", travelPdfRoutes);

// ======================================
// HOME
// ======================================

app.get("/", (req, res) => {
  res.send("WanderNest Backend Running");
});

// ======================================
// HEALTH CHECK
// ======================================

app.get("/api/health", async (req, res) => {
  try {
    const info = await testDatabaseConnection();
    return res.json({
      success: true,
      message: "WanderNest Backend Running",
      database: "connected",
      databaseName: info?.databaseName,
    });
  } catch (_) {
    return res.status(503).json({
      success: false,
      message: "WanderNest Backend Running",
      database: "disconnected",
    });
  }
});

// ======================================
// AUTHENTICATION, BOOKINGS & PAYMENTS
// ======================================

app.use("/api/auth", authRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/payments", paymentRoutes);

// ======================================
// SQL CATALOG HELPERS
// ======================================

function escapeLike(value) {
  return String(value).replace(/[!%_]/g, "!$&");
}

function formatDestination(row, places = []) {
  return {
    id: Number(row.source_id),
    name: row.name,
    country: row.country,
    price: row.price_label,
    priceAmount: Number(row.price_amount),
    image: row.image_url || "",
    description: row.description || "",
    duration: row.duration || "",
    places,
    packageName: row.package_name || "",
    packagePrice: row.package_price_label || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatHotel(row, amenities = [], highlights = []) {
  return {
    id: Number(row.source_id),
    destinationId: Number(row.destination_source_id),
    destinationName: row.destination_name,
    destinationCountry: row.destination_country || "",
    name: row.name,
    location: row.location,
    rating: Number(row.rating),
    ratingIsSample: Boolean(row.rating_is_sample),
    price: Number(row.price),
    currency: row.currency || "INR",
    room: row.room,
    nights: row.nights,
    checkIn: row.check_in_time,
    checkOut: row.check_out_time,
    image: row.image_url || "",
    roomImage: row.room_image_url || "",
    secondRoomImage: row.second_room_image_url || "",
    poolImage: row.pool_image_url || "",
    description: row.description || "",
    amenities,
    highlights,
    dataType: row.data_type || "sample",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function fetchDestinationPlacesMap(destinationDbIds) {
  const map = new Map();
  if (!destinationDbIds.length) return map;

  const placeholders = destinationDbIds.map(() => "?").join(", ");
  const [rows] = await pool.execute(
    `SELECT destination_id, place_name
     FROM destination_places
     WHERE destination_id IN (${placeholders})
     ORDER BY display_order ASC, place_id ASC`,
    destinationDbIds
  );

  for (const row of rows) {
    const key = String(row.destination_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row.place_name);
  }

  return map;
}

async function fetchHotelAttributesMap(hotelDbIds) {
  const amenitiesMap = new Map();
  const highlightsMap = new Map();
  if (!hotelDbIds.length) return { amenitiesMap, highlightsMap };

  const placeholders = hotelDbIds.map(() => "?").join(", ");

  const [amenityRows] = await pool.execute(
    `SELECT hotel_id, amenity_name
     FROM hotel_amenities
     WHERE hotel_id IN (${placeholders})
     ORDER BY amenity_id ASC`,
    hotelDbIds
  );

  for (const row of amenityRows) {
    const key = String(row.hotel_id);
    if (!amenitiesMap.has(key)) amenitiesMap.set(key, []);
    amenitiesMap.get(key).push(row.amenity_name);
  }

  const [highlightRows] = await pool.execute(
    `SELECT hotel_id, highlight_text
     FROM hotel_highlights
     WHERE hotel_id IN (${placeholders})
     ORDER BY highlight_id ASC`,
    hotelDbIds
  );

  for (const row of highlightRows) {
    const key = String(row.hotel_id);
    if (!highlightsMap.has(key)) highlightsMap.set(key, []);
    highlightsMap.get(key).push(row.highlight_text);
  }

  return { amenitiesMap, highlightsMap };
}

// ======================================
// DESTINATIONS
// ======================================

app.get("/api/destinations", async (req, res, next) => {
  try {
    const query = String(req.query.q || "").trim();

    const conditions = ["d.source_id > 0"];
    const params = [];

    if (query) {
      const pattern = `%${escapeLike(query)}%`;
      conditions.push("(d.name LIKE ? ESCAPE '!' OR d.country LIKE ? ESCAPE '!')");
      params.push(pattern, pattern);
    }

    const [rows] = await pool.execute(
      `SELECT
         d.destination_id,
         d.source_id,
         d.name,
         d.country,
         d.price_label,
         d.price_amount,
         d.image_url,
         d.description,
         d.duration,
         d.package_name,
         d.package_price_label,
         d.created_at,
         d.updated_at
       FROM destinations d
       WHERE ${conditions.join(" AND ")}
       ORDER BY d.name ASC`,
      params
    );

    const placesMap = await fetchDestinationPlacesMap(
      rows.map((row) => row.destination_id)
    );

    const destinations = rows.map((row) =>
      formatDestination(row, placesMap.get(String(row.destination_id)) || [])
    );

    return res.json({
      success: true,
      count: destinations.length,
      data: destinations,
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/destinations/:id", async (req, res, next) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid destination ID.",
      });
    }

    const [rows] = await pool.execute(
      `SELECT
         d.destination_id,
         d.source_id,
         d.name,
         d.country,
         d.price_label,
         d.price_amount,
         d.image_url,
         d.description,
         d.duration,
         d.package_name,
         d.package_price_label,
         d.created_at,
         d.updated_at
       FROM destinations d
       WHERE d.source_id = ?
       LIMIT 1`,
      [id]
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Destination not found.",
      });
    }

    const row = rows[0];
    const placesMap = await fetchDestinationPlacesMap([row.destination_id]);

    const [countRows] = await pool.execute(
      `SELECT COUNT(*) AS hotelCount
       FROM hotels
       WHERE destination_id = ?`,
      [row.destination_id]
    );

    return res.json({
      success: true,
      data: {
        ...formatDestination(
          row,
          placesMap.get(String(row.destination_id)) || []
        ),
        hotelCount: Number(countRows[0]?.hotelCount || 0),
      },
    });
  } catch (error) {
    next(error);
  }
});

// ======================================
// HOTELS
// ======================================

const HOTEL_SORT_SQL = {
  recommended: "h.rating DESC, h.price ASC, h.source_id ASC",
  rating: "h.rating DESC, h.price ASC, h.source_id ASC",
  priceAsc: "h.price ASC, h.source_id ASC",
  priceDesc: "h.price DESC, h.source_id ASC",
  name: "h.name ASC, h.source_id ASC",
};

app.get("/api/hotels", async (req, res, next) => {
  try {
    const conditions = ["h.source_id IS NOT NULL"];
    const params = [];

    const {
      destinationId,
      minPrice,
      maxPrice,
      minRating,
      q,
      sort,
      limit,
    } = req.query;

    if (destinationId !== undefined && destinationId !== "") {
      const parsedId = Number(destinationId);

      if (!Number.isInteger(parsedId)) {
        return res.status(400).json({
          success: false,
          message: "destinationId must be a number.",
        });
      }

      conditions.push("d.source_id = ?");
      params.push(parsedId);
    }

    if (minPrice !== undefined && minPrice !== "") {
      const price = Number(minPrice);

      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid minimum price.",
        });
      }

      conditions.push("h.price >= ?");
      params.push(price);
    }

    if (maxPrice !== undefined && maxPrice !== "") {
      const price = Number(maxPrice);

      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid maximum price.",
        });
      }

      conditions.push("h.price <= ?");
      params.push(price);
    }

    if (minRating !== undefined && minRating !== "") {
      const rating = Number(minRating);

      if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
        return res.status(400).json({
          success: false,
          message: "Invalid minimum rating.",
        });
      }

      conditions.push("h.rating >= ?");
      params.push(rating);
    }

    const search = String(q || "").trim();

    if (search) {
      const pattern = `%${escapeLike(search)}%`;
      conditions.push(
        `(
          h.name LIKE ? ESCAPE '!' OR
          h.location LIKE ? ESCAPE '!' OR
          d.name LIKE ? ESCAPE '!' OR
          d.country LIKE ? ESCAPE '!' OR
          h.room LIKE ? ESCAPE '!' OR
          EXISTS (
            SELECT 1
            FROM hotel_amenities ha
            WHERE ha.hotel_id = h.hotel_id
              AND ha.amenity_name LIKE ? ESCAPE '!'
          )
        )`
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const orderBy =
      HOTEL_SORT_SQL[String(sort || "recommended")] ||
      HOTEL_SORT_SQL.recommended;

    const requestedLimit = Number(limit || 300);

    const selectedLimit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 500)
      : 300;

    const [rows] = await pool.execute(
      `SELECT
         h.hotel_id,
         h.source_id,
         d.source_id AS destination_source_id,
         d.name AS destination_name,
         d.country AS destination_country,
         h.name,
         h.location,
         h.rating,
         h.rating_is_sample,
         h.price,
         h.currency,
         h.room,
         h.nights,
         h.check_in_time,
         h.check_out_time,
         h.image_url,
         h.room_image_url,
         h.second_room_image_url,
         h.pool_image_url,
         h.description,
         h.data_type,
         h.created_at,
         h.updated_at
       FROM hotels h
       INNER JOIN destinations d
         ON d.destination_id = h.destination_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY ${orderBy}
       LIMIT ${selectedLimit}`,
      params
    );

    const { amenitiesMap, highlightsMap } = await fetchHotelAttributesMap(
      rows.map((row) => row.hotel_id)
    );

    const hotels = rows.map((row) =>
      formatHotel(
        row,
        amenitiesMap.get(String(row.hotel_id)) || [],
        highlightsMap.get(String(row.hotel_id)) || []
      )
    );

    return res.json({
      success: true,
      count: hotels.length,
      data: hotels,
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/hotels/:id", async (req, res, next) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid hotel ID.",
      });
    }

    const [rows] = await pool.execute(
      `SELECT
         h.hotel_id,
         h.source_id,
         d.source_id AS destination_source_id,
         d.name AS destination_name,
         d.country AS destination_country,
         h.name,
         h.location,
         h.rating,
         h.rating_is_sample,
         h.price,
         h.currency,
         h.room,
         h.nights,
         h.check_in_time,
         h.check_out_time,
         h.image_url,
         h.room_image_url,
         h.second_room_image_url,
         h.pool_image_url,
         h.description,
         h.data_type,
         h.created_at,
         h.updated_at
       FROM hotels h
       INNER JOIN destinations d
         ON d.destination_id = h.destination_id
       WHERE h.source_id = ?
       LIMIT 1`,
      [id]
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Hotel not found.",
      });
    }

    const row = rows[0];
    const { amenitiesMap, highlightsMap } = await fetchHotelAttributesMap([
      row.hotel_id,
    ]);

    return res.json({
      success: true,
      data: formatHotel(
        row,
        amenitiesMap.get(String(row.hotel_id)) || [],
        highlightsMap.get(String(row.hotel_id)) || []
      ),
    });
  } catch (error) {
    next(error);
  }
});

// ======================================
// API 404
// ======================================

app.use("/api", (req, res) => {
  return res.status(404).json({
    success: false,
    message: "API route not found.",
  });
});

// ======================================
// ERROR HANDLER
// ======================================

app.use((error, req, res, next) => {
  console.error("API Error:", error.message);

  if (error.message === "Origin is not allowed by CORS") {
    return res.status(403).json({
      success: false,
      message: error.message,
    });
  }

  return res.status(500).json({
    success: false,
    message: "Internal server error.",
  });
});

// ======================================
// START BACKEND
// ======================================

async function startServer() {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is missing from backend/.env");
  }

  const dbInfo = await testDatabaseConnection();
  console.log(
    `MySQL Connected Successfully (${dbInfo?.databaseName || "wandernest_db"})`
  );

  return app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error("Backend startup failed:", error.message);
    process.exit(1);
  });
}

module.exports = app;
module.exports.startServer = startServer;
