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

  CREATE TABLE IF NOT EXISTS conversation_summaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT UNIQUE,
    customer_id INTEGER REFERENCES customers(id),
    phone TEXT NOT NULL,
    passenger_id TEXT,
    intent TEXT NOT NULL,
    subject TEXT NOT NULL,
    summary TEXT NOT NULL,
    outcome TEXT NOT NULL,
    language TEXT NOT NULL DEFAULT 'fr-CA',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// Create fictional passengers and two sample rides when the database is empty.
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

// Update the original DEMO-001 number if an older database still has it.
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

  if (!numberInUse) {
    db.prepare(`
      UPDATE customers
      SET phone = ?
      WHERE id = ?
    `).run("15142933641", existingDemoOne.id);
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
const botAuth = auth([BOT_KEY]);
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

function optionalPassengerId(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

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

function summaryResponse(row) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    customerId: row.customer_id,
    phone: row.phone,
    passengerId: row.passenger_id,
    intent: row.intent,
    subject: row.subject,
    summary: row.summary,
    outcome: row.outcome,
    language: row.language,
    createdAt: row.created_at,
    updatedAt: row.updated_at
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

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// Public demo lookup by phone. No API key required.
app.get("/api/users/:phone", (req, res) => {
  try {
    const normalizedPhone = phone(req.params.phone);

    const customer = db.prepare(
      "SELECT * FROM customers WHERE phone = ?"
    ).get(normalizedPhone);

    return sendCustomerAndTrips(res, customer);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

// Public demo lookup by passenger ID or phone. No API key required.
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
    return res.status(400).json({ error: error.message });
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
    if (error.code && error.code.startsWith("SQLITE_CONSTRAINT")) {
      return res.status(409).json({
        error: "Passenger ID or phone number already exists"
      });
    }

    return res.status(400).json({ error: error.message });
  }
});

// Agent: update passenger details.
app.put("/api/customers/:id", agentAuth, (req, res) => {
  try {
    if (!findCustomerById(req.params.id)) {
      return res.status(404).json({ error: "Customer not found" });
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
    if (error.code && error.code.startsWith("SQLITE_CONSTRAINT")) {
      return res.status(409).json({
        error: "Passenger ID or phone number already exists"
      });
    }

    return res.status(400).json({ error: error.message });
  }
});

// Infinity/agent bot workflow: create a ride request.
// Reusing eventId returns the existing request instead of duplicating it.
app.post("/api/webhooks/trips", botOrAgentAuth, (req, res) => {
  try {
    const eventId = text(req.body.eventId, "eventId", true, 120);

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
    return res.status(400).json({ error: error.message });
  }
});

// ElevenLabs: save a final conversation intent, subject and summary.
// BOT_API_KEY is required in the Authorization Bearer header.
app.post(
  "/api/webhooks/conversation-summary",
  botAuth,
  (req, res) => {
    try {
      const intent = text(req.body.intent, "intent", true, 40);
      const subject = text(req.body.subject, "subject", true, 200);
      const summary = text(req.body.summary, "summary", true, 4000);
      const outcome = text(req.body.outcome, "outcome", true, 40);
      const language = text(
        req.body.language,
        "language",
        true,
        20
      );

      const allowedIntents = [
        "book_ride",
        "change_ride",
        "cancel_ride",
        "trip_information",
        "other"
      ];

      const allowedOutcomes = [
        "request_saved",
        "caller_needs_agent",
        "information_provided",
        "not_completed"
      ];

      if (!allowedIntents.includes(intent)) {
        throw new Error(
          "intent must be one of: " + allowedIntents.join(", ")
        );
      }

      if (!allowedOutcomes.includes(outcome)) {
        throw new Error(
          "outcome must be one of: " + allowedOutcomes.join(", ")
        );
      }

      const conversationId = text(
        req.body.conversationId,
        "conversationId",
        false,
        160
      ) || null;

      const suppliedPhone = req.body.phone
        ? phone(req.body.phone)
        : null;

      const suppliedPassengerId = optionalPassengerId(
        req.body.passengerId
      );

      if (!suppliedPhone && !suppliedPassengerId) {
        throw new Error(
          "Provide phone or passengerId so the summary can be associated with a caller"
        );
      }

      let customerByPhone = null;
      let customerByPassengerId = null;

      if (suppliedPhone) {
        customerByPhone = db.prepare(
          "SELECT * FROM customers WHERE phone = ?"
        ).get(suppliedPhone);
      }

      if (suppliedPassengerId) {
        customerByPassengerId = db.prepare(
          "SELECT * FROM customers WHERE passenger_id = ?"
        ).get(suppliedPassengerId);
      }

      if (
        customerByPhone &&
        customerByPassengerId &&
        customerByPhone.id !== customerByPassengerId.id
      ) {
        throw new Error(
          "The supplied phone and passengerId belong to different customers"
        );
      }

      const customer = customerByPhone || customerByPassengerId || null;
      const normalizedPhone =
        suppliedPhone || (customer ? customer.phone : null);

      if (!normalizedPhone) {
        throw new Error(
          "A phone number is required when passengerId does not match an existing customer"
        );
      }

      const normalizedPassengerId =
        suppliedPassengerId || (customer ? customer.passenger_id : null);

      const existing = conversationId
        ? db.prepare(`
            SELECT * FROM conversation_summaries
            WHERE conversation_id = ?
          `).get(conversationId)
        : null;

      if (existing) {
        db.prepare(`
          UPDATE conversation_summaries
          SET
            customer_id = ?,
            phone = ?,
            passenger_id = ?,
            intent = ?,
            subject = ?,
            summary = ?,
            outcome = ?,
            language = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE conversation_id = ?
        `).run(
          customer ? customer.id : null,
          normalizedPhone,
          normalizedPassengerId,
          intent,
          subject,
          summary,
          outcome,
          language,
          conversationId
        );

        const updated = db.prepare(`
          SELECT * FROM conversation_summaries
          WHERE conversation_id = ?
        `).get(conversationId);

        return res.json({
          updated: true,
          conversationSummary: summaryResponse(updated)
        });
      }

      const result = db.prepare(`
        INSERT INTO conversation_summaries (
          conversation_id,
          customer_id,
          phone,
          passenger_id,
          intent,
          subject,
          summary,
          outcome,
          language
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        conversationId,
        customer ? customer.id : null,
        normalizedPhone,
        normalizedPassengerId,
        intent,
        subject,
        summary,
        outcome,
        language
      );

      const created = db.prepare(`
        SELECT * FROM conversation_summaries
        WHERE id = ?
      `).get(result.lastInsertRowid);

      return res.status(201).json({
        updated: false,
        conversationSummary: summaryResponse(created)
      });
    } catch (error) {
      if (error.code && error.code.startsWith("SQLITE_CONSTRAINT")) {
        return res.status(409).json({
          error: "A conversation summary with that ID already exists"
        });
      }

      return res.status(400).json({ error: error.message });
    }
  }
);

// Retrieve summaries by phone or passenger ID.
// Requires BOT_API_KEY or AGENT_API_KEY.
app.get(
  "/api/conversation-summaries",
  botOrAgentAuth,
  (req, res) => {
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

      let rows;

      if (rawId) {
        const id = passengerId(rawId);

        rows = db.prepare(`
          SELECT * FROM conversation_summaries
          WHERE passenger_id = ?
          ORDER BY id DESC
          LIMIT 50
        `).all(id);
      } else {
        const normalizedPhone = phone(rawPhone);

        rows = db.prepare(`
          SELECT * FROM conversation_summaries
          WHERE phone = ?
          ORDER BY id DESC
          LIMIT 50
        `).all(normalizedPhone);
      }

      return res.json({
        conversationSummaries: rows.map(summaryResponse)
      });
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  }
);

// Agent: update a ride request.
app.put("/api/trips/:id", agentAuth, (req, res) => {
  try {
    const existing = db.prepare(
      "SELECT * FROM trips WHERE id = ?"
    ).get(req.params.id);

    if (!existing) {
      return res.status(404).json({ error: "Trip not found" });
    }

    const trip = tripValues(req.body);
    const status = text(req.body.status, "status", true, 20);

    if (!["new", "in_review", "closed"].includes(status)) {
      throw new Error("status must be new, in_review, or closed");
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

    return res.json({ trip: tripResponse(updated) });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.use(express.static(path.join(__dirname, "public")));

app.use((error, req, res, next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON" });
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
