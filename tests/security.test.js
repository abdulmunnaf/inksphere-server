const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { Duplex } = require("node:stream");
const jwt = require("jsonwebtoken");
const Stripe = require("stripe");
const { ObjectId } = require("mongodb");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test_jwt_secret_at_least_32_characters_long";
process.env.BETTER_AUTH_SECRET = "test_better_auth_secret_at_least_32_chars";
process.env.STRIPE_SECRET_KEY = "sk_test_dummy_for_unit_tests";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_webhook_signing_secret";
process.env.ALLOWED_ORIGINS = "http://localhost:3000";
process.env.CLIENT_URL = "http://localhost:3000";

const { createApp } = require("../index");
const { getBetterAuth, resetAuthInstanceForTests } = require("../middleware/auth");

// ── Lightweight In-Memory MongoDB Collection & Cursor Mock ───────────────────

function getFieldValue(doc, path) {
  return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), doc);
}

function matchesCondition(doc, cond) {
  if (!cond || Object.keys(cond).length === 0) return true;

  for (const [key, expected] of Object.entries(cond)) {
    if (key === "$and") {
      if (!expected.every((sub) => matchesCondition(doc, sub))) return false;
      continue;
    }
    if (key === "$or") {
      if (!expected.some((sub) => matchesCondition(doc, sub))) return false;
      continue;
    }

    const actual = getFieldValue(doc, key);

    if (expected && typeof expected === "object" && !(expected instanceof ObjectId) && !(expected instanceof Date) && !Array.isArray(expected)) {
      if ("$eq" in expected) {
        const eqVal = expected.$eq;
        if (eqVal instanceof ObjectId) {
          if (!(actual instanceof ObjectId) || !actual.equals(eqVal)) return false;
        } else if (actual !== eqVal) {
          return false;
        }
        continue;
      }
      if ("$regex" in expected) {
        const re = new RegExp(expected.$regex, expected.$options || "");
        if (typeof actual !== "string" || !re.test(actual)) return false;
        continue;
      }
      if ("$in" in expected) {
        const match = expected.$in.some((v) =>
          v instanceof ObjectId && actual instanceof ObjectId ? v.equals(actual) : v === actual
        );
        if (!match) return false;
        continue;
      }
      if ("$ne" in expected) {
        if (actual === expected.$ne) return false;
        continue;
      }
      if ("$exists" in expected) {
        const exists = actual !== undefined;
        if (exists !== expected.$exists) return false;
        continue;
      }
      if ("$gte" in expected || "$lte" in expected) {
        if (typeof actual !== "number") return false;
        if ("$gte" in expected && actual < expected.$gte) return false;
        if ("$lte" in expected && actual > expected.$lte) return false;
        continue;
      }
    }

    if (expected instanceof ObjectId) {
      if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc, update) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      doc[k] = v;
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      doc[k] = Number(doc[k] || 0) + v;
    }
  }
  return doc;
}

class MemoryCollection {
  constructor(name, uniqueKeys = [], allCollections = null) {
    this.collectionName = name;
    this.docs = [];
    this.uniqueKeys = uniqueKeys;
    this.allCollections = allCollections;
  }

  async createIndex() {
    return `${this.collectionName}_idx`;
  }

  _checkUnique(doc, ignoreId = null) {
    for (const keySet of this.uniqueKeys) {
      const hasAll = keySet.every((k) => doc[k] !== undefined && doc[k] !== null);
      if (!hasAll) continue;
      const dup = this.docs.find(
        (d) =>
          (!ignoreId || String(d._id) !== String(ignoreId)) &&
          keySet.every((k) => String(d[k]) === String(doc[k]))
      );
      if (dup) {
        const err = new Error(`E11000 duplicate key error collection: ${this.collectionName}`);
        err.code = 11000;
        throw err;
      }
    }
  }

  async insertOne(doc) {
    const clone = { ...doc, _id: doc._id || new ObjectId() };
    this._checkUnique(clone);
    this.docs.push(clone);
    return { acknowledged: true, insertedId: clone._id };
  }

  async findOne(query = {}) {
    const found = this.docs.find((d) => matchesCondition(d, query));
    return found ? { ...found } : null;
  }

  async countDocuments(query = {}) {
    return this.docs.filter((d) => matchesCondition(d, query)).length;
  }

  async updateOne(query, update, options = {}) {
    const idx = this.docs.findIndex((d) => matchesCondition(d, query));
    if (idx === -1) {
      if (options.upsert) {
        const base = { ...query };
        delete base.$or;
        const created = { ...base, ...(update.$setOnInsert || {}), ...(update.$set || {}), _id: new ObjectId() };
        this._checkUnique(created);
        this.docs.push(created);
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
    }
    const copy = { ...this.docs[idx] };
    applyUpdate(copy, update);
    this._checkUnique(copy, copy._id);
    this.docs[idx] = copy;
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
  }

  async findOneAndUpdate(query, update, options = {}) {
    const idx = this.docs.findIndex((d) => matchesCondition(d, query));
    if (idx === -1) return null;
    const copy = { ...this.docs[idx] };
    applyUpdate(copy, update);
    this._checkUnique(copy, copy._id);
    this.docs[idx] = copy;
    return { ...copy };
  }

  async deleteOne(query) {
    const idx = this.docs.findIndex((d) => matchesCondition(d, query));
    if (idx === -1) return { acknowledged: true, deletedCount: 0 };
    this.docs.splice(idx, 1);
    return { acknowledged: true, deletedCount: 1 };
  }

  async deleteMany(query) {
    const before = this.docs.length;
    this.docs = this.docs.filter((d) => !matchesCondition(d, query));
    return { acknowledged: true, deletedCount: before - this.docs.length };
  }

  find(query = {}) {
    let results = this.docs.filter((d) => matchesCondition(d, query)).map((d) => ({ ...d }));
    let projection = null;
    let sortSpec = null;
    let skipCount = 0;
    let limitCount = Infinity;

    const cursor = {
      project(proj) {
        projection = proj;
        return cursor;
      },
      sort(spec) {
        sortSpec = spec;
        return cursor;
      },
      skip(n) {
        skipCount = n;
        return cursor;
      },
      limit(n) {
        limitCount = n;
        return cursor;
      },
      async toArray() {
        let arr = [...results];
        if (sortSpec) {
          const entries = Object.entries(sortSpec);
          arr.sort((a, b) => {
            for (const [field, dir] of entries) {
              const av = a[field];
              const bv = b[field];
              if (av === bv) continue;
              if (av === undefined) return 1;
              if (bv === undefined) return -1;
              const avComp = av instanceof ObjectId ? av.toString() : av instanceof Date ? av.getTime() : av;
              const bvComp = bv instanceof ObjectId ? bv.toString() : bv instanceof Date ? bv.getTime() : bv;
              if (avComp < bvComp) return -1 * dir;
              if (avComp > bvComp) return 1 * dir;
            }
            return 0;
          });
        }
        arr = arr.slice(skipCount, limitCount === Infinity ? undefined : skipCount + limitCount);
        if (projection) {
          arr = arr.map((item) => {
            const out = {};
            for (const [k, v] of Object.entries(projection)) {
              if (v === 1 && item[k] !== undefined) out[k] = item[k];
            }
            return out;
          });
        }
        return arr;
      },
    };
    return cursor;
  }

  aggregate(pipeline = []) {
    return {
      toArray: async () => {
        let rows = this.docs.map((d) => ({ ...d }));
        for (const stage of pipeline) {
          if (stage.$match) {
            rows = rows.filter((d) => matchesCondition(d, stage.$match));
          } else if (stage.$lookup) {
            const { from, localField, foreignField, as } = stage.$lookup;
            const foreignDocs = this.allCollections?.[from]?.docs || [];
            rows = rows.map((row) => {
              const localVal = row[localField];
              const joined = foreignDocs
                .filter((fd) => {
                  const fVal = fd[foreignField];
                  if (localVal instanceof ObjectId && fVal instanceof ObjectId) {
                    return localVal.equals(fVal);
                  }
                  return String(localVal) === String(fVal);
                })
                .map((fd) => ({ ...fd }));
              return { ...row, [as]: joined };
            });
          } else if (stage.$unwind) {
            const pathKey = (typeof stage.$unwind === "string" ? stage.$unwind : stage.$unwind.path).replace(/^\$/, "");
            const preserve = Boolean(typeof stage.$unwind === "object" && stage.$unwind.preserveNullAndEmptyArrays);
            const nextRows = [];
            for (const row of rows) {
              const arr = row[pathKey];
              if (Array.isArray(arr) && arr.length > 0) {
                for (const item of arr) nextRows.push({ ...row, [pathKey]: item });
              } else if (preserve) {
                nextRows.push({ ...row, [pathKey]: null });
              }
            }
            rows = nextRows;
          } else if (stage.$project) {
            rows = rows.map((row) => {
              const out = {};
              for (const [k, v] of Object.entries(stage.$project)) {
                if (v === 1 && row[k] !== undefined) out[k] = row[k];
              }
              return out;
            });
          } else if (stage.$group) {
            const groups = new Map();
            for (const doc of rows) {
              const key = doc.category || doc.genre || "General";
              groups.set(key, (groups.get(key) || 0) + 1);
            }
            rows = Array.from(groups.entries()).map(([_id, count]) => ({ _id, count }));
          } else if (stage.$sort) {
            const entries = Object.entries(stage.$sort);
            rows.sort((a, b) => {
              for (const [field, dir] of entries) {
                if (a[field] === b[field]) continue;
                return (a[field] < b[field] ? -1 : 1) * dir;
              }
              return 0;
            });
          } else if (stage.$skip) {
            rows = rows.slice(stage.$skip);
          } else if (stage.$limit) {
            rows = rows.slice(0, stage.$limit);
          }
        }
        return rows;
      },
    };
  }
}

function createTestHarness() {
  const collections = {};
  collections.user = new MemoryCollection("user", [["email"]], collections);
  collections.book = new MemoryCollection("book", [], collections);
  collections.delivery = new MemoryCollection("delivery", [["stripeSessionId"], ["paymentIntentId"], ["transactionId"]], collections);
  collections.payment = new MemoryCollection("payment", [["stripeSessionId"], ["paymentIntentId"]], collections);
  collections.stripe_event = new MemoryCollection("stripe_event", [["eventId"]], collections);
  collections.review = new MemoryCollection("review", [["bookId", "userId"]], collections);
  collections.wishlist = new MemoryCollection("wishlist", [["userId", "bookId"]], collections);
  collections.session = new MemoryCollection("session", [], collections);
  collections.account = new MemoryCollection("account", [], collections);
  collections.verification = new MemoryCollection("verification", [], collections);

  const mockDb = {
    collection(name) {
      if (!collections[name]) collections[name] = new MemoryCollection(name, [], collections);
      return collections[name];
    },
  };

  // Simulate standalone MongoDB (transactions unsupported -> tests fallback path!)
  const mockClient = {
    startSession() {
      return {
        async withTransaction() {
          const err = new Error("Transaction numbers are only allowed on a replica set member or mongos");
          err.code = 20;
          throw err;
        },
        async endSession() {},
      };
    },
  };

  const stripeSessions = new Map();
  const refundsCreated = [];
  const realStripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  const mockStripe = {
    webhooks: realStripe.webhooks,
    checkout: {
      sessions: {
        async create(params) {
          const id = `cs_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const session = {
            id,
            url: `https://checkout.stripe.com/pay/${id}`,
            mode: params.mode,
            customer_email: params.customer_email,
            client_reference_id: params.client_reference_id,
            metadata: params.metadata,
            amount_total: params.line_items[0].price_data.unit_amount,
            currency: params.line_items[0].price_data.currency,
            payment_status: "unpaid",
            status: "open",
            payment_intent: `pi_test_${Math.random().toString(36).slice(2, 10)}`,
          };
          stripeSessions.set(id, session);
          return session;
        },
        async retrieve(id) {
          return stripeSessions.get(id) || null;
        },
      },
    },
    refunds: {
      async create(params) {
        refundsCreated.push(params);
        return { id: `re_test_${refundsCreated.length}`, ...params };
      },
    },
  };

  const validBetterAuthSessions = new Map();
  const mockBetterAuth = {
    api: {
      async getSession({ headers }) {
        const authHeader = headers.get("authorization") || "";
        const cookieHeader = headers.get("cookie") || "";
        if (authHeader.toLowerCase().startsWith("bearer ")) {
          const token = authHeader.slice(7).trim();
          return validBetterAuthSessions.get(token) || null;
        }
        const match = cookieHeader.match(/better-auth\.session_token=([^;]+)/);
        if (match) {
          return validBetterAuthSessions.get(decodeURIComponent(match[1])) || null;
        }
        return null;
      },
    },
  };

  const app = createApp({
    db: mockDb,
    client: mockClient,
    stripe: mockStripe,
    customAuth: mockBetterAuth,
  });

  return {
    app,
    collections,
    stripeSessions,
    refundsCreated,
    realStripe,
    validBetterAuthSessions,
  };
}

async function request(app, method, path, { body, rawBody, headers = {} } = {}) {
  const normalizedHeaders = { host: "localhost:8000" };
  for (const [k, v] of Object.entries(headers)) {
    normalizedHeaders[k.toLowerCase()] = v;
  }

  let payloadBuffer = null;
  if (rawBody !== undefined) {
    payloadBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody));
  } else if (body !== undefined) {
    payloadBuffer = Buffer.from(JSON.stringify(body), "utf8");
    if (!normalizedHeaders["content-type"]) {
      normalizedHeaders["content-type"] = "application/json";
    }
  }

  if (payloadBuffer) {
    normalizedHeaders["content-length"] = String(payloadBuffer.length);
  }

  const socket = new Duplex({
    read() {},
    write(chunk, encoding, cb) {
      cb();
    },
  });
  socket.remoteAddress = "127.0.0.1";

  const req = new http.IncomingMessage(socket);
  req.method = method.toUpperCase();
  req.url = path;
  req.headers = normalizedHeaders;

  const res = new http.ServerResponse(req);
  const rawChunks = [];
  let finished = false;

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  return await new Promise((resolve, reject) => {
    res.write = (chunk, encoding, cb) => {
      if (chunk) rawChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return origWrite(chunk, encoding, cb);
    };

    res.end = (chunk, encoding, cb) => {
      if (chunk) rawChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const ret = origEnd(chunk, encoding, cb);
      if (!finished) {
        finished = true;
        const fullBuf = Buffer.concat(rawChunks);
        const fullStr = fullBuf.toString("utf8");
        const headerEndIdx = fullStr.indexOf("\r\n\r\n");
        const bodyStr = headerEndIdx !== -1 ? fullStr.slice(headerEndIdx + 4) : fullStr;
        let parsed = bodyStr;
        try {
          parsed = bodyStr ? JSON.parse(bodyStr) : null;
        } catch {
          parsed = bodyStr;
        }
        resolve({ status: res.statusCode, headers: res.getHeaders(), body: parsed });
      }
      return ret;
    };

    app.handle(req, res, (err) => {
      if (err && !finished) {
        finished = true;
        reject(err);
      }
    });

    if (payloadBuffer) {
      req.push(payloadBuffer);
    }
    req.push(null);
  });
}

function makeJwt(user) {
  return jwt.sign(
    { userId: user._id.toString(), email: user.email },
    process.env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: "1h" }
  );
}

// ── Tests ────────────────────────────────────────────────────────────────────

test("1 & 2. User registration defaults to 'user', blocks role escalation, and verifies Better Auth / JWT strictly", async () => {
  const { app, collections, validBetterAuthSessions } = createTestHarness();

  // Attempt to self-assign admin via POST /api/users
  const regRes = await request(app, "POST", "/api/users", {
    body: {
      name: "Mallory",
      email: "Mallory@Example.com",
      role: "admin",
      banned: true,
    },
  });
  assert.equal(regRes.status, 201);
  assert.equal(regRes.body.user.role, "user");
  assert.equal(regRes.body.user.email, "mallory@example.com");
  assert.equal(regRes.body.user.banned, false);

  // Unauthenticated re-POST to existing user must not overwrite role or profile
  const hijackRes = await request(app, "POST", "/api/users", {
    body: { email: "mallory@example.com", name: "Hacked", role: "admin" },
  });
  assert.equal(hijackRes.status, 409);

  // Seed admin & normal user
  const adminRes = await collections.user.insertOne({
    name: "Admin",
    email: "admin@bibliodrop.com",
    role: "admin",
    banned: false,
    createdAt: new Date(),
  });
  const adminUser = await collections.user.findOne({ _id: adminRes.insertedId });
  const mallory = await collections.user.findOne({ email: "mallory@example.com" });

  // Old hardcoded fallback JWT secret must be rejected
  const forgedJwt = jwt.sign(
    { email: "admin@bibliodrop.com" },
    "bibliodrop_jwt_secret_token_key_2026"
  );
  const forgedRes = await request(app, "GET", "/api/users", {
    headers: { Authorization: `Bearer ${forgedJwt}` },
  });
  assert.equal(forgedRes.status, 401);

  // Manually stripped Better Auth cookie without signature must be rejected
  await collections.session.insertOne({
    token: "raw_unsigned_session_token",
    userId: adminUser._id.toString(),
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const strippedRes = await request(app, "GET", "/api/users", {
    headers: { Cookie: "better-auth.session_token=raw_unsigned_session_token" },
  });
  assert.equal(strippedRes.status, 401);

  // Official Better Auth signed session succeeds
  validBetterAuthSessions.set("signed_cookie_val", {
    session: { id: "s1", userId: adminUser._id.toString(), token: "tok1" },
    user: { id: adminUser._id.toString(), email: adminUser.email },
  });
  const adminUsersRes = await request(app, "GET", "/api/users", {
    headers: { Cookie: "better-auth.session_token=signed_cookie_val" },
  });
  assert.equal(adminUsersRes.status, 200);
  assert.equal(adminUsersRes.body.length, 2);

  // Non-admin user cannot escalate their own role
  const malloryJwt = makeJwt(mallory);
  const escalateRes = await request(app, "PATCH", `/api/users/role/${mallory._id}`, {
    headers: { Authorization: `Bearer ${malloryJwt}` },
    body: { role: "admin" },
  });
  assert.equal(escalateRes.status, 403);

  // Admin can promote user to librarian, then ban them
  const promoteRes = await request(app, "PATCH", `/api/users/role/${mallory._id}`, {
    headers: { Cookie: "better-auth.session_token=signed_cookie_val" },
    body: { role: "librarian" },
  });
  assert.equal(promoteRes.status, 200);
  assert.equal(promoteRes.body.role, "librarian");

  const banRes = await request(app, "PATCH", `/api/users/${mallory._id}/ban`, {
    headers: { Cookie: "better-auth.session_token=signed_cookie_val" },
    body: { banned: true },
  });
  assert.equal(banRes.status, 200);

  // Banned user is blocked with 403
  const bannedAccess = await request(app, "GET", "/api/deliveries/user", {
    headers: { Authorization: `Bearer ${malloryJwt}` },
  });
  assert.equal(bannedAccess.status, 403);
});

test("3 & 4. Stripe Checkout, raw-body Webhook signature, idempotency, and verified-only delivery creation", async () => {
  const { app, collections, stripeSessions, realStripe } = createTestHarness();

  const libInsert = await collections.user.insertOne({
    name: "Eleanor",
    email: "eleanor@library.com",
    role: "librarian",
    banned: false,
    completedDeliveries: 0,
  });
  const readerInsert = await collections.user.insertOne({
    name: "Alice",
    email: "alice@reader.com",
    role: "user",
    banned: false,
  });
  const otherInsert = await collections.user.insertOne({
    name: "Bob",
    email: "bob@reader.com",
    role: "user",
    banned: false,
  });

  const lib = await collections.user.findOne({ _id: libInsert.insertedId });
  const alice = await collections.user.findOne({ _id: readerInsert.insertedId });
  const bob = await collections.user.findOne({ _id: otherInsert.insertedId });

  const bookInsert = await collections.book.insertOne({
    title: "Dune",
    author: "Frank Herbert",
    description: "Classic science fiction masterpiece set on Arrakis.",
    deliveryFee: 5.25,
    price: 5.25,
    category: "Sci-Fi",
    status: "Published",
    availability: "Available",
    librarianId: lib._id.toString(),
    librarianEmail: lib.email,
    requestCount: 0,
    rating: 0,
  });
  const book = await collections.book.findOne({ _id: bookInsert.insertedId });

  const aliceJwt = makeJwt(alice);
  const bobJwt = makeJwt(bob);

  // Rejects fake/demo transaction IDs on POST /api/deliveries
  const fakeRes = await request(app, "POST", "/api/deliveries", {
    headers: { Authorization: `Bearer ${aliceJwt}` },
    body: { bookId: book._id.toString(), transactionId: "demo_delivery_12345" },
  });
  assert.equal(fakeRes.status, 400);

  // Create Checkout Session: ignores client-tampered deliveryFee/userId
  const checkoutRes = await request(app, "POST", "/api/payments/create-checkout-session", {
    headers: { Authorization: `Bearer ${aliceJwt}` },
    body: {
      bookId: book._id.toString(),
      deliveryFee: 0.01,
      amount: 0.01,
      userId: bob._id.toString(),
      deliveryAddress: "123 Maple St",
      deliveryPhone: "555-0100",
    },
  });
  assert.equal(checkoutRes.status, 201);
  const { sessionId } = checkoutRes.body;
  assert.ok(sessionId.startsWith("cs_test_"));

  const createdSession = stripeSessions.get(sessionId);
  assert.equal(createdSession.amount_total, 525); // Server DB price $5.25, NOT $0.01!

  // Unpaid session cannot create delivery
  const unpaidDelivery = await request(app, "POST", "/api/deliveries", {
    headers: { Authorization: `Bearer ${aliceJwt}` },
    body: { sessionId },
  });
  assert.equal(unpaidDelivery.status, 402);

  // Webhook with invalid signature is rejected
  const badWebhookRes = await request(app, "POST", "/api/payments/webhook", {
    headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=bad" },
    rawBody: Buffer.from(JSON.stringify({ id: "evt_bad", type: "checkout.session.completed" })),
  });
  assert.equal(badWebhookRes.status, 400);

  // Mark Stripe session paid & send valid signed webhook
  createdSession.payment_status = "paid";
  createdSession.status = "complete";

  const webhookEvent = {
    id: "evt_paid_1001",
    object: "event",
    type: "checkout.session.completed",
    data: { object: createdSession },
  };
  const payloadStr = JSON.stringify(webhookEvent);
  const sigHeader = realStripe.webhooks.generateTestHeaderString({
    payload: payloadStr,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });

  const webhookRes1 = await request(app, "POST", "/api/payments/webhook", {
    headers: { "Content-Type": "application/json", "stripe-signature": sigHeader },
    rawBody: Buffer.from(payloadStr),
  });
  assert.equal(webhookRes1.status, 200);
  assert.equal(webhookRes1.body.received, true);

  // Verify delivery created, book checked out, requestCount = 1, payment paid
  assert.equal(await collections.delivery.countDocuments({}), 1);
  const updatedBook = await collections.book.findOne({ _id: book._id });
  assert.equal(updatedBook.availability, "Checked Out");
  assert.equal(updatedBook.requestCount, 1);
  const paymentDoc = await collections.payment.findOne({ stripeSessionId: sessionId });
  assert.equal(paymentDoc.status, "paid");

  // Duplicate webhook event must be idempotent
  const webhookRes2 = await request(app, "POST", "/api/payments/webhook", {
    headers: { "Content-Type": "application/json", "stripe-signature": sigHeader },
    rawBody: Buffer.from(payloadStr),
  });
  assert.equal(webhookRes2.status, 200);
  assert.equal(webhookRes2.body.duplicate, true);
  assert.equal(await collections.delivery.countDocuments({}), 1);

  // Different user trying to claim Alice's paid session gets 403
  const stealRes = await request(app, "POST", "/api/deliveries", {
    headers: { Authorization: `Bearer ${bobJwt}` },
    body: { sessionId },
  });
  assert.equal(stealRes.status, 403);

  // Alice calling POST /api/deliveries after webhook returns existing delivery idempotently
  const confirmRes = await request(app, "POST", "/api/deliveries", {
    headers: { Authorization: `Bearer ${aliceJwt}` },
    body: { sessionId },
  });
  assert.equal(confirmRes.status, 200);
  assert.equal(confirmRes.body.alreadyExists, true);
  assert.equal(await collections.delivery.countDocuments({}), 1);

  // Failed/cancelled checkout session does not create delivery or count as revenue
  const book2Insert = await collections.book.insertOne({
    title: "Clean Code",
    author: "Robert Martin",
    description: "Software engineering best practices and craftsmanship.",
    deliveryFee: 4.0,
    price: 4.0,
    category: "Academic",
    status: "Published",
    availability: "Available",
    librarianId: lib._id.toString(),
    librarianEmail: lib.email,
    requestCount: 0,
    rating: 0,
  });
  const bobCheckout = await request(app, "POST", "/api/payments/create-checkout-session", {
    headers: { Authorization: `Bearer ${bobJwt}` },
    body: { bookId: book2Insert.insertedId.toString() },
  });
  const expiredSession = stripeSessions.get(bobCheckout.body.sessionId);
  const expirePayload = JSON.stringify({
    id: "evt_expired_2002",
    object: "event",
    type: "checkout.session.expired",
    data: { object: expiredSession },
  });
  const expireSig = realStripe.webhooks.generateTestHeaderString({
    payload: expirePayload,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });
  const expRes = await request(app, "POST", "/api/payments/webhook", {
    headers: { "Content-Type": "application/json", "stripe-signature": expireSig },
    rawBody: Buffer.from(expirePayload),
  });
  assert.equal(expRes.status, 200);
  const cancelledPay = await collections.payment.findOne({ stripeSessionId: expiredSession.id });
  assert.equal(cancelledPay.status, "cancelled");
  assert.equal(await collections.delivery.countDocuments({}), 1);
});

test("5. Book filtering combines search, category, price range, availability, and librarianId without overwriting $or", async () => {
  const { app, collections } = createTestHarness();

  await collections.book.insertOne({
    title: "Dune Messiah",
    author: "Frank Herbert",
    category: "Sci-Fi",
    deliveryFee: 5.0,
    status: "Published",
    availability: "Available",
    librarianId: "lib_1",
    librarianEmail: "secret@lib.com",
  });
  await collections.book.insertOne({
    title: "Dune Graphic Novel",
    author: "Frank Herbert",
    category: "Fantasy", // Different category!
    deliveryFee: 5.0,
    status: "Published",
    availability: "Available",
    librarianId: "lib_1",
    librarianEmail: "secret@lib.com",
  });
  await collections.book.insertOne({
    title: "Foundation",
    author: "Isaac Asimov",
    category: "Sci-Fi", // Matches category, not search!
    deliveryFee: 5.0,
    status: "Published",
    availability: "Available",
    librarianId: "lib_1",
    librarianEmail: "secret@lib.com",
  });
  await collections.book.insertOne({
    title: "Secret Draft",
    author: "Frank Herbert",
    category: "Sci-Fi",
    deliveryFee: 5.0,
    status: "Pending Approval",
    availability: "Available",
    librarianId: "lib_1",
    librarianEmail: "secret@lib.com",
  });

  // Combined search + category + librarianId + fee range
  const res = await request(
    app,
    "GET",
    "/api/books?search=Dune&category=Sci-Fi&librarianId=lib_1&minFee=4&maxFee=6&availability=Available"
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.totalCount, 1);
  assert.equal(res.body.books[0].title, "Dune Messiah");
  // Public endpoint must NOT leak librarianEmail
  assert.equal(res.body.books[0].librarianEmail, undefined);

  // Unauthenticated caller requesting Pending Approval still only gets Published books
  const pendingProbe = await request(app, "GET", "/api/books?status=Pending%20Approval");
  assert.equal(pendingProbe.status, 200);
  assert.ok(pendingProbe.body.books.every((b) => b.status === "Published"));
});

test("6 & 7 & 8 & 9. Delivery transitions, return workflow, verified reviews, unique indexes, and dashboard revenue", async () => {
  const { app, collections } = createTestHarness();

  const lib1 = (await collections.user.insertOne({ name: "Lib1", email: "lib1@x.com", role: "librarian", completedDeliveries: 0 })).insertedId;
  const lib2 = (await collections.user.insertOne({ name: "Lib2", email: "lib2@x.com", role: "librarian", completedDeliveries: 0 })).insertedId;
  const reader = (await collections.user.insertOne({ name: "Reader", email: "reader@x.com", role: "user" })).insertedId;
  const admin = (await collections.user.insertOne({ name: "Admin", email: "admin@x.com", role: "admin" })).insertedId;

  const lib1User = await collections.user.findOne({ _id: lib1 });
  const lib2User = await collections.user.findOne({ _id: lib2 });
  const readerUser = await collections.user.findOne({ _id: reader });
  const adminUser = await collections.user.findOne({ _id: admin });

  const bookId = (
    await collections.book.insertOne({
      title: "Sapiens",
      author: "Yuval Harari",
      description: "A brief history of humankind.",
      category: "History",
      deliveryFee: 4.99,
      status: "Published",
      availability: "Checked Out",
      librarianId: lib1.toString(),
      librarianEmail: "lib1@x.com",
      rating: 0,
      requestCount: 1,
    })
  ).insertedId;

  const now = new Date();
  const deliveryId = (
    await collections.delivery.insertOne({
      transactionId: "pi_verified_1",
      stripeSessionId: "cs_verified_1",
      bookId: bookId.toString(),
      bookTitle: "Sapiens",
      userId: reader.toString(),
      userEmail: "reader@x.com",
      librarianId: lib1.toString(),
      librarianEmail: "lib1@x.com",
      deliveryFee: 4.99,
      status: "Pending",
      requestDate: now,
      createdAt: now,
    })
  ).insertedId;

  // Insert verified paid payment + unpaid + failed + duplicate payments to test dashboard filtering
  await collections.payment.insertOne({
    stripeSessionId: "cs_verified_1",
    paymentIntentId: "pi_verified_1",
    userId: reader.toString(),
    userEmail: "reader@x.com",
    userName: "Reader",
    librarianId: lib1.toString(),
    librarianEmail: "lib1@x.com",
    bookId: bookId.toString(),
    bookTitle: "Sapiens",
    amount: 4.99,
    currency: "usd",
    status: "paid",
    paidAt: now,
    createdAt: now,
  });
  await collections.payment.insertOne({
    stripeSessionId: "cs_unpaid_1",
    userId: reader.toString(),
    userEmail: "reader@x.com",
    librarianId: lib1.toString(),
    librarianEmail: "lib1@x.com",
    amount: 99.0,
    status: "pending",
    createdAt: now,
  });
  await collections.payment.insertOne({
    stripeSessionId: "cs_failed_1",
    userId: reader.toString(),
    userEmail: "reader@x.com",
    librarianId: lib1.toString(),
    librarianEmail: "lib1@x.com",
    amount: 50.0,
    status: "failed",
    createdAt: now,
  });

  const lib1Jwt = makeJwt(lib1User);
  const lib2Jwt = makeJwt(lib2User);
  const readerJwt = makeJwt(readerUser);
  const adminJwt = makeJwt(adminUser);

  // Other librarian cannot change lib1's delivery
  const unauthDel = await request(app, "PATCH", `/api/deliveries/${deliveryId}/status`, {
    headers: { Authorization: `Bearer ${lib2Jwt}` },
    body: { status: "Dispatched" },
  });
  assert.equal(unauthDel.status, 403);

  // Cannot skip Pending -> Delivered
  const skipRes = await request(app, "PATCH", `/api/deliveries/${deliveryId}/status`, {
    headers: { Authorization: `Bearer ${lib1Jwt}` },
    body: { status: "Delivered" },
  });
  assert.equal(skipRes.status, 400);

  // Cannot review before Delivered
  const earlyReview = await request(app, "POST", "/api/reviews", {
    headers: { Authorization: `Bearer ${readerJwt}` },
    body: { bookId: bookId.toString(), rating: 5, comment: "Trying to review early" },
  });
  assert.equal(earlyReview.status, 403);

  // Valid Pending -> Dispatched -> Delivered
  const dispRes = await request(app, "PATCH", `/api/deliveries/${deliveryId}/status`, {
    headers: { Authorization: `Bearer ${lib1Jwt}` },
    body: { status: "Dispatched" },
  });
  assert.equal(dispRes.status, 200);

  const delivRes = await request(app, "PATCH", `/api/deliveries/${deliveryId}/status`, {
    headers: { Authorization: `Bearer ${lib1Jwt}` },
    body: { status: "Delivered" },
  });
  assert.equal(delivRes.status, 200);

  // Repeated Delivered update must fail and NOT double-increment completedDeliveries
  const repeatDeliv = await request(app, "PATCH", `/api/deliveries/${deliveryId}/status`, {
    headers: { Authorization: `Bearer ${lib1Jwt}` },
    body: { status: "Delivered" },
  });
  assert.equal(repeatDeliv.status, 400);

  const lib1After = await collections.user.findOne({ _id: lib1 });
  assert.equal(lib1After.completedDeliveries, 1);

  // Delivered does NOT mark book Available until Returned
  const bookAfterDeliver = await collections.book.findOne({ _id: bookId });
  assert.equal(bookAfterDeliver.availability, "Checked Out");

  // Book return workflow restores availability to Available
  const returnRes = await request(app, "PATCH", `/api/deliveries/${deliveryId}/return`, {
    headers: { Authorization: `Bearer ${lib1Jwt}` },
  });
  assert.equal(returnRes.status, 200);
  assert.equal(returnRes.body.status, "Returned");
  const bookAfterReturn = await collections.book.findOne({ _id: bookId });
  assert.equal(bookAfterReturn.availability, "Available");

  // Review validation: rejects non-integer rating & short comment
  const badRating = await request(app, "POST", "/api/reviews", {
    headers: { Authorization: `Bearer ${readerJwt}` },
    body: { bookId: bookId.toString(), rating: 4.5, comment: "Great book!" },
  });
  assert.equal(badRating.status, 400);

  // Valid review succeeds & updates book rating
  const goodRev = await request(app, "POST", "/api/reviews", {
    headers: { Authorization: `Bearer ${readerJwt}` },
    body: { bookId: bookId.toString(), rating: 4, comment: "Insightful history!" },
  });
  assert.equal(goodRev.status, 201);
  assert.equal((await collections.book.findOne({ _id: bookId })).rating, 4);

  // Duplicate review rejected with 409
  const dupRev = await request(app, "POST", "/api/reviews", {
    headers: { Authorization: `Bearer ${readerJwt}` },
    body: { bookId: bookId.toString(), rating: 5, comment: "Second attempt" },
  });
  assert.equal(dupRev.status, 409);

  // Edit review recalculates average rating
  const editRev = await request(app, "PUT", `/api/reviews/${goodRev.body.insertedId}`, {
    headers: { Authorization: `Bearer ${readerJwt}` },
    body: { rating: 5, comment: "Updated: brilliant read!" },
  });
  assert.equal(editRev.status, 200);
  assert.equal((await collections.book.findOne({ _id: bookId })).rating, 5);

  // Public reviews endpoint must not expose userEmail
  const pubReviews = await request(app, "GET", `/api/reviews/book/${bookId}`);
  assert.equal(pubReviews.status, 200);
  assert.equal(pubReviews.body[0].userEmail, undefined);

  // Delete review resets rating to 0
  const delRev = await request(app, "DELETE", `/api/reviews/${goodRev.body.insertedId}`, {
    headers: { Authorization: `Bearer ${readerJwt}` },
  });
  assert.equal(delRev.status, 200);
  assert.equal((await collections.book.findOne({ _id: bookId })).rating, 0);

  // Public user & top librarians do not expose emails
  const pubUser = await request(app, "GET", "/api/users/reader@x.com");
  assert.equal(pubUser.status, 200);
  assert.equal(pubUser.body.email, undefined);

  const topLibs = await request(app, "GET", "/api/librarians/top");
  assert.equal(topLibs.status, 200);
  assert.equal(topLibs.body[0].email, undefined);

  // CORS rejects untrusted origin
  const corsBlocked = await request(app, "GET", "/", {
    headers: { Origin: "https://evil-attacker.example" },
  });
  assert.equal(corsBlocked.status, 403);

  // Dashboard overviews & Admin transactions count ONLY verified paid payments ($4.99, NOT $99/$50)
  const adminOverview = await request(app, "GET", "/api/dashboard/admin-overview", {
    headers: { Authorization: `Bearer ${adminJwt}` },
  });
  assert.equal(adminOverview.status, 200);
  assert.equal(adminOverview.body.totalRevenue, 4.99);
  assert.equal(adminOverview.body.monthlyData.length, 12);
  const currentMonthBucket = adminOverview.body.monthlyData[11];
  assert.equal(currentMonthBucket.revenue, 4.99);
  assert.equal(currentMonthBucket.deliveries, 1);

  const adminTx = await request(app, "GET", "/api/admin/transactions", {
    headers: { Authorization: `Bearer ${adminJwt}` },
  });
  assert.equal(adminTx.status, 200);
  assert.equal(adminTx.body.length, 1);
  assert.equal(adminTx.body[0].amount, 4.99);
  assert.equal(adminTx.body[0].status, "paid");

  const libOverview = await request(app, "GET", "/api/dashboard/librarian-overview", {
    headers: { Authorization: `Bearer ${lib1Jwt}` },
  });
  assert.equal(libOverview.status, 200);
  assert.equal(libOverview.body.totalEarnings, 4.99);
  assert.equal(libOverview.body.completedDeliveries, 1);

  const userOverview = await request(app, "GET", "/api/dashboard/user-overview", {
    headers: { Authorization: `Bearer ${readerJwt}` },
  });
  assert.equal(userOverview.status, 200);
  assert.equal(userOverview.body.totalSpent, 4.99);
  assert.equal(userOverview.body.totalRead, 1);
});

test("10. Official Better Auth integration verifies signed session cookies and Bearer tokens without hardcoded secrets", async () => {
  resetAuthInstanceForTests();
  const { collections } = createTestHarness();

  const mockDb = {
    collection(name) {
      if (!collections[name]) collections[name] = new MemoryCollection(name);
      return collections[name];
    },
  };
  const mockClient = {
    startSession() {
      return {
        async withTransaction(fn) {
          return await fn();
        },
        async endSession() {},
      };
    },
  };

  // Missing BETTER_AUTH_SECRET disables Better Auth cleanly (fail-closed)
  const prevSecret = process.env.BETTER_AUTH_SECRET;
  delete process.env.BETTER_AUTH_SECRET;
  const disabledRes = await getBetterAuth({ db: mockDb, client: mockClient });
  assert.equal(disabledRes.auth, null);

  // Restore secret and initialize real Better Auth instance
  process.env.BETTER_AUTH_SECRET = prevSecret;
  resetAuthInstanceForTests();
  const { auth } = await getBetterAuth({ db: mockDb, client: mockClient });
  assert.ok(auth);

  // Sign up a real user through Better Auth's API
  const signUpRes = await auth.api.signUpEmail({
    body: {
      name: "Better Auth Reader",
      email: "ba.reader@example.com",
      password: "StrongPassword123!",
    },
    asResponse: true,
  });
  assert.equal(signUpRes.status, 200);
  const setCookieHeader = signUpRes.headers.get("set-cookie") || "";
  const signUpBody = await signUpRes.json();
  const bearerToken = signUpBody?.token;
  assert.ok(bearerToken);

  // Create app using the REAL Better Auth verification (no customAuth override!)
  const realAuthApp = createApp({
    db: mockDb,
    client: mockClient,
    stripe: {
      checkout: { sessions: { create: async () => ({}), retrieve: async () => ({}) } },
      webhooks: new Stripe(process.env.STRIPE_SECRET_KEY).webhooks,
    },
  });

  // 1) Stripped/unsigned session token cookie must be rejected
  const strippedCookieRes = await request(realAuthApp, "GET", "/api/deliveries/user", {
    headers: { Cookie: `better-auth.session_token=${bearerToken}` },
  });
  assert.equal(strippedCookieRes.status, 401);

  // 2) Authentic signed Better Auth cookie from set-cookie succeeds
  const signedCookieMatch = setCookieHeader.match(/better-auth\.session_token=([^;]+)/);
  if (signedCookieMatch) {
    const cookieRes = await request(realAuthApp, "GET", "/api/deliveries/user", {
      headers: { Cookie: `better-auth.session_token=${signedCookieMatch[1]}` },
    });
    assert.equal(cookieRes.status, 200);
  }

  // 3) Authentic Better Auth Bearer session token (as sent by Next.js server.js) succeeds
  const bearerRes = await request(realAuthApp, "GET", "/api/deliveries/user", {
    headers: { Authorization: `Bearer ${bearerToken}` },
  });
  assert.equal(bearerRes.status, 200);

  resetAuthInstanceForTests();
});
