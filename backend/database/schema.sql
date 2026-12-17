-- WanderNest relational database foundation (MySQL 8.0+)
-- Run this file in MySQL Workbench. It is safe to re-run on an empty/new database.

CREATE DATABASE IF NOT EXISTS wandernest_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;
USE wandernest_db;

CREATE TABLE IF NOT EXISTS users (
  user_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(80) NOT NULL,
  email VARCHAR(254) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id),
  UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS destinations (
  destination_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_id INT NULL,
  name VARCHAR(150) NOT NULL,
  country VARCHAR(100) NOT NULL,
  price_label VARCHAR(80) NOT NULL DEFAULT '',
  price_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  image_url TEXT NULL,
  description TEXT NULL,
  duration VARCHAR(80) NOT NULL DEFAULT '',
  package_name VARCHAR(150) NOT NULL DEFAULT '',
  package_price_label VARCHAR(80) NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (destination_id),
  UNIQUE KEY uq_destinations_source_id (source_id),
  KEY idx_destinations_name (name),
  KEY idx_destinations_country (country)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS destination_places (
  place_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  destination_id BIGINT UNSIGNED NOT NULL,
  place_name VARCHAR(180) NOT NULL,
  display_order INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (place_id),
  UNIQUE KEY uq_destination_place (destination_id, place_name),
  CONSTRAINT fk_destination_places_destination
    FOREIGN KEY (destination_id) REFERENCES destinations(destination_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS packages (
  package_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_id INT NULL,
  destination_id BIGINT UNSIGNED NOT NULL,
  package_name VARCHAR(150) NOT NULL,
  price_label VARCHAR(80) NOT NULL DEFAULT '',
  price_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  duration VARCHAR(80) NOT NULL DEFAULT '',
  description TEXT NULL,
  PRIMARY KEY (package_id),
  UNIQUE KEY uq_packages_source_id (source_id),
  KEY idx_packages_destination (destination_id),
  CONSTRAINT fk_packages_destination
    FOREIGN KEY (destination_id) REFERENCES destinations(destination_id)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS package_hotels (
  package_hotel_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  package_id BIGINT UNSIGNED NOT NULL,
  hotel_name VARCHAR(180) NOT NULL,
  display_order INT NOT NULL DEFAULT 0,
  PRIMARY KEY (package_hotel_id),
  UNIQUE KEY uq_package_hotel (package_id, hotel_name),
  CONSTRAINT fk_package_hotels_package
    FOREIGN KEY (package_id) REFERENCES packages(package_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS package_places (
  package_place_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  package_id BIGINT UNSIGNED NOT NULL,
  place_name VARCHAR(180) NOT NULL,
  display_order INT NOT NULL DEFAULT 0,
  PRIMARY KEY (package_place_id),
  UNIQUE KEY uq_package_place (package_id, place_name),
  CONSTRAINT fk_package_places_package
    FOREIGN KEY (package_id) REFERENCES packages(package_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS package_inclusions (
  inclusion_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  package_id BIGINT UNSIGNED NOT NULL,
  inclusion_text VARCHAR(255) NOT NULL,
  display_order INT NOT NULL DEFAULT 0,
  PRIMARY KEY (inclusion_id),
  UNIQUE KEY uq_package_inclusion (package_id, inclusion_text),
  CONSTRAINT fk_package_inclusions_package
    FOREIGN KEY (package_id) REFERENCES packages(package_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hotels (
  hotel_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_id INT NULL,
  destination_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(180) NOT NULL,
  location VARCHAR(255) NOT NULL,
  rating DECIMAL(2,1) NOT NULL DEFAULT 0.0,
  rating_is_sample BOOLEAN NOT NULL DEFAULT TRUE,
  price DECIMAL(12,2) NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  room VARCHAR(120) NOT NULL DEFAULT 'Standard Room',
  nights VARCHAR(50) NOT NULL DEFAULT '3 Nights',
  check_in_time VARCHAR(30) NOT NULL DEFAULT '2:00 PM',
  check_out_time VARCHAR(30) NOT NULL DEFAULT '12:00 PM',
  image_url TEXT NULL,
  room_image_url TEXT NULL,
  second_room_image_url TEXT NULL,
  pool_image_url TEXT NULL,
  description TEXT NULL,
  data_type VARCHAR(30) NOT NULL DEFAULT 'sample',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (hotel_id),
  UNIQUE KEY uq_hotels_source_id (source_id),
  KEY idx_hotels_destination_price (destination_id, price),
  KEY idx_hotels_destination_rating (destination_id, rating),
  CONSTRAINT chk_hotels_rating CHECK (rating >= 0 AND rating <= 5),
  CONSTRAINT chk_hotels_price CHECK (price >= 0),
  CONSTRAINT fk_hotels_destination
    FOREIGN KEY (destination_id) REFERENCES destinations(destination_id)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hotel_amenities (
  amenity_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  hotel_id BIGINT UNSIGNED NOT NULL,
  amenity_name VARCHAR(120) NOT NULL,
  PRIMARY KEY (amenity_id),
  UNIQUE KEY uq_hotel_amenity (hotel_id, amenity_name),
  CONSTRAINT fk_hotel_amenities_hotel
    FOREIGN KEY (hotel_id) REFERENCES hotels(hotel_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hotel_highlights (
  highlight_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  hotel_id BIGINT UNSIGNED NOT NULL,
  highlight_text VARCHAR(180) NOT NULL,
  PRIMARY KEY (highlight_id),
  UNIQUE KEY uq_hotel_highlight (hotel_id, highlight_text),
  CONSTRAINT fk_hotel_highlights_hotel
    FOREIGN KEY (hotel_id) REFERENCES hotels(hotel_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bookings (
  booking_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  destination_id BIGINT UNSIGNED NULL,
  hotel_id BIGINT UNSIGNED NULL,
  package_id BIGINT UNSIGNED NULL,
  customer_name VARCHAR(80) NOT NULL,
  customer_email VARCHAR(254) NOT NULL,
  phone VARCHAR(30) NOT NULL,
  destination_label VARCHAR(180) NOT NULL,
  booking_type ENUM('trip','package','hotel') NOT NULL,
  package_name VARCHAR(150) NOT NULL DEFAULT '',
  hotel_name VARCHAR(180) NOT NULL DEFAULT '',
  duration VARCHAR(80) NOT NULL DEFAULT '',
  check_in DATE NOT NULL,
  check_out DATE NOT NULL,
  rooms TINYINT UNSIGNED NOT NULL,
  adults TINYINT UNSIGNED NOT NULL,
  children TINYINT UNSIGNED NOT NULL DEFAULT 0,
  payment_method ENUM('UPI','Credit/Debit Card','Net Banking','Cash on Arrival') NOT NULL,
  coupon VARCHAR(80) NOT NULL DEFAULT '',
  reference VARCHAR(80) NOT NULL,
  nights SMALLINT UNSIGNED NOT NULL,
  subtotal DECIMAL(12,2) NOT NULL,
  discount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  taxes DECIMAL(12,2) NOT NULL,
  total DECIMAL(12,2) NOT NULL,
  status ENUM('pending','confirmed','cancelled') NOT NULL DEFAULT 'pending',
  payment_status ENUM('unpaid','pending','paid','failed','refunded','partially_refunded') NOT NULL DEFAULT 'unpaid',
  razorpay_order_id VARCHAR(100) NOT NULL DEFAULT '',
  razorpay_payment_id VARCHAR(100) NOT NULL DEFAULT '',
  paid_at DATETIME NULL,
  cancelled_at DATETIME NULL,
  pricing_verified BOOLEAN NOT NULL DEFAULT FALSE,
  verified_amount_paise BIGINT NULL,
  cancellation_status ENUM('none','processing','completed','review_required') NOT NULL DEFAULT 'none',
  cancellation_started_at DATETIME NULL,
  cancellation_policy_version VARCHAR(50) NOT NULL DEFAULT '',
  refund_percentage DECIMAL(5,2) NULL,
  refund_amount_paise BIGINT NOT NULL DEFAULT 0,
  refund_status ENUM('not_applicable','not_started','pending','processed','failed','review_required') NOT NULL DEFAULT 'not_applicable',
  razorpay_refund_id VARCHAR(100) NOT NULL DEFAULT '',
  refund_processed_at DATETIME NULL,
  refund_error TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (booking_id),
  UNIQUE KEY uq_bookings_reference (reference),
  KEY idx_bookings_user_created (user_id, created_at),
  KEY idx_bookings_status (status),
  KEY idx_bookings_payment_status (payment_status),
  KEY idx_bookings_razorpay_order (razorpay_order_id),
  KEY idx_bookings_razorpay_payment (razorpay_payment_id),
  KEY idx_bookings_razorpay_refund (razorpay_refund_id),
  CONSTRAINT chk_booking_dates CHECK (check_out > check_in),
  CONSTRAINT chk_booking_rooms CHECK (rooms BETWEEN 1 AND 5),
  CONSTRAINT chk_booking_adults CHECK (adults BETWEEN 1 AND 8),
  CONSTRAINT chk_booking_children CHECK (children <= 6),
  CONSTRAINT fk_bookings_user FOREIGN KEY (user_id) REFERENCES users(user_id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_bookings_destination FOREIGN KEY (destination_id) REFERENCES destinations(destination_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_bookings_hotel FOREIGN KEY (hotel_id) REFERENCES hotels(hotel_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_bookings_package FOREIGN KEY (package_id) REFERENCES packages(package_id)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS booking_guests (
  guest_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  booking_id BIGINT UNSIGNED NOT NULL,
  guest_name VARCHAR(100) NOT NULL,
  age TINYINT UNSIGNED NULL,
  PRIMARY KEY (guest_id),
  KEY idx_booking_guests_booking (booking_id),
  CONSTRAINT fk_booking_guests_booking FOREIGN KEY (booking_id) REFERENCES bookings(booking_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS travel_bookings (
  travel_booking_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('flight','train','cab') NOT NULL,
  item_id VARCHAR(100) NULL,
  reference VARCHAR(80) NOT NULL,
  from_city VARCHAR(150) NULL,
  to_city VARCHAR(150) NULL,
  travel_date DATETIME NOT NULL,
  travel_time VARCHAR(40) NULL,
  return_date DATETIME NULL,
  return_item_id VARCHAR(100) NULL,
  return_from_city VARCHAR(150) NULL,
  return_to_city VARCHAR(150) NULL,
  return_provider VARCHAR(150) NULL,
  return_travel_time VARCHAR(40) NULL,
  return_travel_class VARCHAR(80) NULL,
  onward_amount_paise BIGINT NULL,
  return_amount_paise BIGINT NULL,
  trip_type ENUM('oneway','roundtrip') NOT NULL DEFAULT 'oneway',
  provider VARCHAR(150) NULL,
  travel_class VARCHAR(80) NULL,
  pickup_place_id VARCHAR(120) NULL,
  pickup_address VARCHAR(500) NULL,
  pickup_lat DECIMAL(10,7) NULL,
  pickup_lng DECIMAL(10,7) NULL,
  drop_place_id VARCHAR(120) NULL,
  drop_address VARCHAR(500) NULL,
  drop_lat DECIMAL(10,7) NULL,
  drop_lng DECIMAL(10,7) NULL,
  distance_km DECIMAL(10,2) NULL,
  duration_text VARCHAR(80) NULL,
  vehicle VARCHAR(80) NULL,
  amount_paise BIGINT UNSIGNED NOT NULL,
  status ENUM('pending','confirmed','cancelled') NOT NULL DEFAULT 'pending',
  payment_status ENUM('unpaid','pending','paid','refunded','partially_refunded') NOT NULL DEFAULT 'unpaid',
  razorpay_order_id VARCHAR(100) NULL,
  razorpay_payment_id VARCHAR(100) NULL,
  razorpay_refund_id VARCHAR(100) NULL,
  refund_status VARCHAR(40) NOT NULL DEFAULT 'not_applicable',
  refund_amount_paise BIGINT NOT NULL DEFAULT 0,
  refund_percentage DECIMAL(5,2) NULL,
  refund_processed_at DATETIME NULL,
  cancellation_status VARCHAR(40) NOT NULL DEFAULT 'none',
  cancelled_at DATETIME NULL,
  paid_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (travel_booking_id),
  UNIQUE KEY uq_travel_bookings_reference (reference),
  KEY idx_travel_user_created (user_id, created_at),
  KEY idx_travel_status (status),
  KEY idx_travel_payment_status (payment_status),
  KEY idx_travel_razorpay_order (razorpay_order_id),
  KEY idx_travel_razorpay_payment (razorpay_payment_id),
  KEY idx_travel_razorpay_refund (razorpay_refund_id),
  CONSTRAINT fk_travel_bookings_user FOREIGN KEY (user_id) REFERENCES users(user_id)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS travel_passengers (
  passenger_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  travel_booking_id BIGINT UNSIGNED NOT NULL,
  passenger_name VARCHAR(100) NOT NULL,
  age TINYINT UNSIGNED NULL,
  gender VARCHAR(20) NULL,
  PRIMARY KEY (passenger_id),
  KEY idx_travel_passengers_booking (travel_booking_id),
  CONSTRAINT fk_travel_passengers_booking FOREIGN KEY (travel_booking_id) REFERENCES travel_bookings(travel_booking_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS payments (
  payment_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  booking_id BIGINT UNSIGNED NULL,
  travel_booking_id BIGINT UNSIGNED NULL,
  provider VARCHAR(40) NOT NULL DEFAULT 'razorpay',
  provider_order_id VARCHAR(100) NULL,
  provider_payment_id VARCHAR(100) NULL,
  amount_paise BIGINT UNSIGNED NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  payment_status ENUM('created','authorized','captured','failed','refunded','partially_refunded') NOT NULL DEFAULT 'created',
  paid_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (payment_id),
  UNIQUE KEY uq_payments_provider_payment (provider, provider_payment_id),
  KEY idx_payments_provider_order (provider, provider_order_id),
  KEY idx_payments_booking (booking_id),
  KEY idx_payments_travel_booking (travel_booking_id),
  -- Note: MySQL 8 forbids CHECK constraints on FK columns with ON UPDATE CASCADE;
  -- exclusivity between booking_id and travel_booking_id is enforced in application transactions.
  CONSTRAINT fk_payments_booking FOREIGN KEY (booking_id) REFERENCES bookings(booking_id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_payments_travel_booking FOREIGN KEY (travel_booking_id) REFERENCES travel_bookings(travel_booking_id)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS refunds (
  refund_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  payment_id BIGINT UNSIGNED NOT NULL,
  provider_refund_id VARCHAR(100) NULL,
  refund_amount_paise BIGINT UNSIGNED NOT NULL,
  refund_status ENUM('pending','processed','failed','review_required') NOT NULL DEFAULT 'pending',
  reason VARCHAR(255) NULL,
  processed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (refund_id),
  UNIQUE KEY uq_refunds_provider_id (provider_refund_id),
  KEY idx_refunds_payment (payment_id),
  CONSTRAINT fk_refunds_payment FOREIGN KEY (payment_id) REFERENCES payments(payment_id)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB;

-- Verify the created tables
SHOW TABLES;
