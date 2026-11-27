"use strict";

const express = require("express");
const Database = require("better-sqlite3");
const crypto = require("crypto");
const path = require("path");

const app = express();
const db = new Database(process.env.DB_PATH || "./demo.db");

const AGENT_KEY = process.env.AGENT_API_KEY;
const BOT_KEY = process.env.BOT_API_KEY;

if (!AGENT_KEY || !BOT_KEY) {
  throw new Error(
    "Set both AGENT_API_KEY and BOT_API_KEY before starting the app."
  );
}

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    passenger_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS trips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    pickup_address TEXT NOT NULL,
    destination_address TEXT NOT NULL,
    pickup_date TEXT NOT NULL,
    pickup_time TEXT NOT NULL,
    return_details TEXT NOT NULL DEFAULT '',
    accessibility_notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// Create fictional passengers and rides when the customer table is empty.
const customerCount = db.prepare(
  "SELECT COUNT(*) AS count FROM customers"
).get().count;

if (customerCount === 0) {
  const insertCustomer = db.prepare(`
    INSERT INTO customers (passenger_id, name, phone)
    VALUES (?, ?, ?)
  `);

  const insertTrip = db.prepare(`
    INSERT INTO trips (
      event_id,
      customer_id,
      pickup_address,
      destination_address,
      pickup_date,
      pickup_time,
      return_details,
      accessibility_notes,
      status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.transaction(() => {
    const alex = insertCustomer.run(
      "DEMO-001",
      "Alex Tremblay",
      "15142933641"
    );

    const sam = insertCustomer.run(
      "DEMO-002",
      "Sam Martin",
      "2025550102"
    );

    insertCustomer.run(
      "DEMO-003",
      "Camille Roy",
      "2025550103"
    );

    insertTrip.run(
      "seed-trip-001",
      alex.lastInsertRowid,
      "100 Demo Street, Gatineau, QC",
      "200 Example Avenue, Gatineau, QC",
      "2027-03-15",
      "09:30",
      "Return pickup requested at 11:30",
      "Demo: wheelchair user",
      "new"
    );

    insertTrip.run(
      "seed-trip-002",
      sam.lastInsertRowid,
      "300 Fictional Road, Gatineau, QC",
      "400 Sample Boulevard, Gatineau, QC",
      "2027-03-16",
      "14:00",
      "",
      "Demo: passenger travels with a companion",
      "in_review"
    );
  })();

  console.log("Created three demo passengers and two sample rides.");
}

// Update an existing DEMO-001 record only if it still has the original
// sample number. This does not overwrite a number changed by an agent.
const existingDemoOne = db.prepare(`
  SELECT id, phone
  FROM customers
  WHERE passenger_id = ?
`).get("DEMO-001");

if (existingDemoOne && existingDemoOne.phone === "2025550101") {
  const numberInUse = db.prepare(`
    SELECT id
    FROM customers
    WHERE phone = ? AND id != ?
  `).get("15142933641", existingDemoOne.id);

  if (numberInUse) {
    console.warn(
      "Could not update DEMO-001: the requested phone number is already in use."
    );
  } else {
    db.prepare(`
      UPDATE customers
      SET phone = ?
      WHERE id = ?
    `).run("15142933641", existingDemoOne.id);

    console.log("Updated the original DEMO-001 phone number.");
  }
}

app.disable("x-powered-by");

app.use(express.json({ limit: "64kb" }));

app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

function keyMatches(provided, expected) {
  const providedBuffer = Buffer.from(provided || "");
  const expectedBuffer = Buffer.from(expected);

  return (
    providedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(providedBuffer, expectedBuffer)
  );
}

function auth(allowedKeys) {
  return (req, res, next) => {
    const header = req.get("Authorization") || "";
    const match = header.match(/^Bearer (.+)$/);

    if (
      !match ||
      !allowedKeys.some(key => keyMatches(match[1], key))
    ) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    next();
  };
}

const agentAuth = auth([AGENT_KEY]);
const botOrAgentAuth = auth([BOT_KEY, AGENT_KEY]);

function text(value, field, required = true, max = 500) {
  if (value === undefined || value === null || value === "") {
    if (required) {
      throw new Error(`${field} is required`);
    }

    return "";
  }

  if (typeof value !== "string") {
    throw new Error(`${field} must be a string`);
  }

  const result = value.trim();

  if (required && !result) {
    throw new Error(`${field} is required`);
  }

  if (result.length > max) {
    throw new Error(`${field} is too long`);
  }

  return result;
}

function passengerId(value) {
  return text(value, "passengerId", true, 60).toUpperCase();
}

function phone(value) {
  const raw = text(value, "phone", true, 40);

  if (!/^[+\d\s().-]+$/.test(raw)) {
    throw new Error("phone contains invalid characters");
  }

  const digits = raw.replace(/\D/g, "");

  if (digits.length < 7 || digits.length > 15) {
    throw new Error("phone must contain 7–15 digits");
  }

  return digits;
}

function customerValues(data) {
  return {
    passengerId: passengerId(data.passengerId),
    name: text(data.name, "name", true, 120),
    phone: phone(data.phone)
  };
}

function tripValues(data) {
  const result = {
    pickupAddress: text(data.pickupAddress, "pickupAddress"),
    destinationAddress: text(
      data.destinationAddress,
      "destinationAddress"
    ),
    pickupDate: text(data.pickupDate, "pickupDate", true, 10),
    pickupTime: text(data.pickupTime, "pickupTime", true, 5),
    returnDetails: text(data.returnDetails, "returnDetails", false),
    accessibilityNotes: text(
      data.accessibilityNotes,
      "accessibilityNotes",
      false
    )
  };

  if (!/^\d{4}-\d{2}-\d{2}$/.test(result.pickupDate)) {
    throw new Error("pickupDate must use YYYY-MM-DD");
  }

  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(result.pickupTime)) {
    throw new Error("pickupTime must use HH:MM");
  }

  return result;
}

function findCustomerById(id) {
  return db.prepare(
    "SELECT * FROM customers WHERE id = ?"
  ).get(id);
}

function customerResponse(customer) {
  if (!customer) {
    return null;
  }

  return {
    id: customer.id,
    passengerId: customer.passenger_id,
    name: customer.name,
    phone: customer.phone,
    createdAt: customer.created_at
  };
}

function tripResponse(trip) {
  return {
    id: trip.id,
    eventId: trip.event_id,
    customerId: trip.customer_id,
    pickupAddress: trip.pickup_address,
    destinationAddress: trip.destination_address,
    pickupDate: trip.pickup_date,
    pickupTime: trip.pickup_time,
    returnDetails: trip.return_details,
    accessibilityNotes: trip.accessibility_notes,
    status: trip.status,
    createdAt: trip.created_at
  };
}

function tripsForCustomer(customerId) {
  return db.prepare(`
    SELECT * FROM trips
    WHERE customer_id = ?
    ORDER BY id DESC
  `).all(customerId).map(tripResponse);
}

function sendCustomerAndTrips(res, customer) {
  if (!customer) {
    return res.status(404).json({
      error: "Customer not found"
    });
  }

  return res.json({
    customer: customerResponse(customer),
    trips: tripsForCustomer(customer.id)
  });
}

// Render health check.
app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// Public GET: find a passenger by phone number.
// Example: GET /api/users/15142933641
app.get("/api/users/:phone", (req, res) => {
  try {
    const normalizedPhone = phone(req.params.phone);

    const customer = db.prepare(
      "SELECT * FROM customers WHERE phone = ?"
    ).get(normalizedPhone);

    return sendCustomerAndTrips(res, customer);
  } catch (error) {
    return res.status(400).json({
      error: error.message
    });
  }
});

// Public GET: find a passenger by passenger ID OR phone.
app.get("/api/customers", (req, res) => {
  try {
    const {
      passengerId: rawId,
      phone: rawPhone
    } = req.query;

    if ((!rawId && !rawPhone) || (rawId && rawPhone)) {
      return res.status(400).json({
        error: "Provide exactly one query parameter: passengerId or phone"
      });
    }

    const customer = rawId
      ? db.prepare(
          "SELECT * FROM customers WHERE passenger_id = ?"
        ).get(passengerId(rawId))
      : db.prepare(
          "SELECT * FROM customers WHERE phone = ?"
        ).get(phone(rawPhone));

    return sendCustomerAndTrips(res, customer);
  } catch (error) {
    return res.status(400).json({
      error: error.message
    });
  }
});

// Agent: create a passenger.
app.post("/api/customers", agentAuth, (req, res) => {
  try {
    const customer = customerValues(req.body);

    const result = db.prepare(`
      INSERT INTO customers (passenger_id, name, phone)
      VALUES (?, ?, ?)
    `).run(
      customer.passengerId,
      customer.name,
      customer.phone
    );

    return res.status(201).json({
      customer: customerResponse(
        findCustomerById(result.lastInsertRowid)
      )
    });
  } catch (error) {
    if (
      error.code &&
      error.code.startsWith("SQLITE_CONSTRAINT")
    ) {
      return res.status(409).json({
        error: "Passenger ID or phone number already exists"
      });
    }

    return res.status(400).json({
      error: error.message
    });
  }
});

// Agent: update passenger details.
app.put("/api/customers/:id", agentAuth, (req, res) => {
  try {
    if (!findCustomerById(req.params.id)) {
      return res.status(404).json({
        error: "Customer not found"
      });
    }

    const customer = customerValues(req.body);

    db.prepare(`
      UPDATE customers
      SET passenger_id = ?, name = ?, phone = ?
      WHERE id = ?
    `).run(
      customer.passengerId,
      customer.name,
      customer.phone,
      req.params.id
    );

    return res.json({
      customer: customerResponse(
        findCustomerById(req.params.id)
      )
    });
  } catch (error) {
    if (
      error.code &&
      error.code.startsWith("SQLITE_CONSTRAINT")
    ) {
      return res.status(409).json({
        error: "Passenger ID or phone number already exists"
      });
    }

    return res.status(400).json({
      error: error.message
    });
  }
});

// Infinity or agent: create a ride request.
// Reusing an eventId returns the existing request.
app.post("/api/webhooks/trips", botOrAgentAuth, (req, res) => {
  try {
    const eventId = text(
      req.body.eventId,
      "eventId",
      true,
      120
    );

    const existing = db.prepare(
      "SELECT * FROM trips WHERE event_id = ?"
    ).get(eventId);

    if (existing) {
      return res.json({
        duplicate: true,
        trip: tripResponse(existing)
      });
    }

    const id = passengerId(req.body.passengerId);

    const customer = db.prepare(
      "SELECT * FROM customers WHERE passenger_id = ?"
    ).get(id);

    if (!customer) {
      return res.status(404).json({
        error: "Passenger not found. Create the passenger first."
      });
    }

    const trip = tripValues(req.body.trip || {});

    const result = db.prepare(`
      INSERT INTO trips (
        event_id,
        customer_id,
        pickup_address,
        destination_address,
        pickup_date,
        pickup_time,
        return_details,
        accessibility_notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventId,
      customer.id,
      trip.pickupAddress,
      trip.destinationAddress,
      trip.pickupDate,
      trip.pickupTime,
      trip.returnDetails,
      trip.accessibilityNotes
    );

    const createdTrip = db.prepare(
      "SELECT * FROM trips WHERE id = ?"
    ).get(result.lastInsertRowid);

    return res.status(201).json({
      duplicate: false,
      trip: tripResponse(createdTrip)
    });
  } catch (error) {
    return res.status(400).json({
      error: error.message
    });
  }
});

// Agent: update a ride request.
app.put("/api/trips/:id", agentAuth, (req, res) => {
  try {
    const existing = db.prepare(
      "SELECT * FROM trips WHERE id = ?"
    ).get(req.params.id);

    if (!existing) {
      return res.status(404).json({
        error: "Trip not found"
      });
    }

    const trip = tripValues(req.body);
    const status = text(req.body.status, "status", true, 20);

    if (!["new", "in_review", "closed"].includes(status)) {
      throw new Error(
        "status must be new, in_review, or closed"
      );
    }

    db.prepare(`
      UPDATE trips SET
        pickup_address = ?,
        destination_address = ?,
        pickup_date = ?,
        pickup_time = ?,
        return_details = ?,
        accessibility_notes = ?,
        status = ?
      WHERE id = ?
    `).run(
      trip.pickupAddress,
      trip.destinationAddress,
      trip.pickupDate,
      trip.pickupTime,
      trip.returnDetails,
      trip.accessibilityNotes,
      status,
      req.params.id
    );

    const updated = db.prepare(
      "SELECT * FROM trips WHERE id = ?"
    ).get(req.params.id);

    return res.json({
      trip: tripResponse(updated)
    });
  } catch (error) {
    return res.status(400).json({
      error: error.message
    });
  }
});

app.use(express.static(path.join(__dirname, "public")));

app.use((error, req, res, next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({
      error: "Invalid JSON"
    });
  }

  if (error.type === "entity.too.large") {
    return res.status(413).json({
      error: "Request body is too large"
    });
  }

  console.error("Unexpected server error:", error.message);

  return res.status(500).json({
    error: "Internal server error"
  });
});

const port = process.env.PORT || 3000;

app.listen(port, () => {
  console.log(`Listening on port ${port}`);
});
