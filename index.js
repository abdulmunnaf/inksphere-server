const dns = require("dns");
if (process.env.NODE_ENV !== "test") {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
}

const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
require("dotenv").config();

const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const { createAuthMiddlewares, sanitizeUser } = require("./middleware/auth");
const {
  VALID_USER_ROLES,
  VALID_DELIVERY_STATUSES,
  isValidObjectId,
  escapeRegex,
  isValidEmail,
  isValidHttpUrl,
  canTransitionDelivery,
  validateBookPayload,
  validateReviewPayload,
  validateDeliveryAddressInput,
} = require("./utils/validators");
const {
  getStripeClient,
  fulfillPaidDelivery,
  summarizeVerifiedPayments,
  buildRollingMonthlyBuckets,
  getUtcMonthKey,
} = require("./utils/payments");

const DEFAULT_AVATAR =
  "https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=250&q=80";
const DEFAULT_COVER =
  "https://images.unsplash.com/photo-1544947950-fa07a98d237f?auto=format&fit=crop&w=600&q=80";

function parseAllowedOrigins() {
  const raw = [
    process.env.ALLOWED_ORIGINS,
    process.env.CLIENT_URL,
    process.env.BETTER_AUTH_URL,
  ]
    .filter(Boolean)
    .join(",");

  const origins = raw
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  if (origins.length === 0) {
    return ["http://localhost:3000"];
  }
  return Array.from(new Set(origins));
}

function isBookOwner(book, user) {
  if (!book || !user) return false;
  const userId = user._id?.toString();
  const userEmail = (user.email || "").toLowerCase();
  return (
    (userId && (book.librarianId === userId || book.writerId === userId)) ||
    (userEmail && book.librarianEmail && book.librarianEmail.toLowerCase() === userEmail)
  );
}

function isDeliveryOwner(delivery, user) {
  if (!delivery || !user) return false;
  const userId = user._id?.toString();
  const userEmail = (user.email || "").toLowerCase();
  return (
    (userId && delivery.librarianId === userId) ||
    (userEmail && delivery.librarianEmail && delivery.librarianEmail.toLowerCase() === userEmail)
  );
}

function sanitizeBook(book, { includeInternal = false } = {}) {
  if (!book) return null;
  if (includeInternal) return book;
  const { librarianEmail, ...safeBook } = book;
  return safeBook;
}

function sanitizeReview(review, { includeEmail = false } = {}) {
  if (!review) return null;
  if (includeEmail) return review;
  const { userEmail, ...safeReview } = review;
  return safeReview;
}

function sendSafeError(res, status, message, err = null) {
  if (err && status >= 500) {
    console.error(`[API Error ${status}]`, err);
  }
  return res.status(status).send({ message });
}

async function ensureIndexes(collections) {
  const safeCreateIndex = async (col, keys, options = {}) => {
    try {
      await col.createIndex(keys, options);
    } catch (err) {
      console.warn(`Index creation skipped on ${col.collectionName}:`, err.message);
    }
  };

  await Promise.all([
    safeCreateIndex(collections.userCollection, { email: 1 }, { unique: true }),
    safeCreateIndex(collections.bookCollection, { status: 1, availability: 1, _id: -1 }),
    safeCreateIndex(collections.bookCollection, { librarianId: 1 }),
    safeCreateIndex(collections.bookCollection, { category: 1 }),
    safeCreateIndex(collections.deliveryCollection, { stripeSessionId: 1 }, { unique: true, sparse: true }),
    safeCreateIndex(collections.deliveryCollection, { paymentIntentId: 1 }, { unique: true, sparse: true }),
    safeCreateIndex(collections.deliveryCollection, { transactionId: 1 }, { unique: true, sparse: true }),
    safeCreateIndex(collections.deliveryCollection, { userId: 1, bookId: 1, status: 1 }),
    safeCreateIndex(collections.deliveryCollection, { librarianId: 1, requestDate: -1 }),
    safeCreateIndex(collections.paymentCollection, { stripeSessionId: 1 }, { unique: true, sparse: true }),
    safeCreateIndex(collections.paymentCollection, { paymentIntentId: 1 }, { unique: true, sparse: true }),
    safeCreateIndex(collections.paymentCollection, { userId: 1, status: 1, paidAt: -1 }),
    safeCreateIndex(collections.paymentCollection, { librarianId: 1, status: 1, paidAt: -1 }),
    safeCreateIndex(collections.stripeEventCollection, { eventId: 1 }, { unique: true }),
    safeCreateIndex(collections.reviewCollection, { bookId: 1, userId: 1 }, { unique: true }),
    safeCreateIndex(collections.reviewCollection, { bookId: 1, createdAt: -1 }),
    safeCreateIndex(collections.wishlistCollection, { userId: 1, bookId: 1 }, { unique: true }),
  ]);
}

function createApp(overrides = {}) {
  const app = express();

  let mongoClient = overrides.client || null;
  let db = overrides.db || null;
  let collections = db
    ? {
      userCollection: db.collection("user"),
      bookCollection: db.collection("book"),
      deliveryCollection: db.collection("delivery"),
      paymentCollection: db.collection("payment"),
      stripeEventCollection: db.collection("stripe_event"),
      reviewCollection: db.collection("review"),
      wishlistCollection: db.collection("wishlist"),
      sessionCollection: db.collection("session"),
    }
    : {};
  let initPromise = null;

  async function initDB() {
    if (db && collections.userCollection) {
      return;
    }
    if (!initPromise) {
      initPromise = (async () => {
        const uri = process.env.MONGODB_URI;
        if (!uri) {
          throw new Error("MONGODB_URI environment variable is not configured");
        }
        if (!mongoClient) {
          mongoClient = new MongoClient(uri, {
            serverApi: {
              version: ServerApiVersion.v1,
              strict: true,
              deprecationErrors: true,
            },
          });
        }
        await mongoClient.connect();
        db = mongoClient.db(process.env.AUTH_DB_NAME || "bibliodrop");
        collections = {
          userCollection: db.collection("user"),
          bookCollection: db.collection("book"),
          deliveryCollection: db.collection("delivery"),
          paymentCollection: db.collection("payment"),
          stripeEventCollection: db.collection("stripe_event"),
          reviewCollection: db.collection("review"),
          wishlistCollection: db.collection("wishlist"),
          sessionCollection: db.collection("session"),
        };
        await ensureIndexes(collections);
        if (process.env.NODE_ENV !== "test") {
          console.log("Connected to MongoDB for BiblioDrop API Server");
        }
      })();
    }
    try {
      await initPromise;
    } catch (err) {
      initPromise = null;
      throw err;
    }
  }

  const ensureDB = async (req, res, next) => {
    try {
      await initDB();
      next();
    } catch (err) {
      return sendSafeError(res, 500, "Database connection failed", err);
    }
  };

  async function recalculateBookRating(bookId) {
    if (!isValidObjectId(bookId)) return;
    const bookReviews = await collections.reviewCollection
      .find({ bookId: bookId.toString() })
      .project({ rating: 1 })
      .toArray();

    const avgRating =
      bookReviews.length > 0
        ? parseFloat(
          (
            bookReviews.reduce((sum, r) => sum + Number(r.rating || 0), 0) /
            bookReviews.length
          ).toFixed(1)
        )
        : 0;

    await collections.bookCollection.updateOne(
      { _id: new ObjectId(bookId) },
      { $set: { rating: avgRating, updatedAt: new Date() } }
    );
  }

  // CORS restricted to configured frontend origins
  const allowedOrigins = parseAllowedOrigins();
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        const normalized = origin.replace(/\/+$/, "");
        if (allowedOrigins.includes(normalized)) {
          return callback(null, true);
        }
        const err = new Error("CORS policy: origin not allowed");
        err.statusCode = 403;
        return callback(err);
      },
      credentials: true,
    })
  );

  // Stripe Webhook MUST receive raw body BEFORE express.json()
  app.post(
    "/api/payments/webhook",
    express.raw({ type: "application/json" }),
    ensureDB,
    async (req, res) => {
      const stripe = getStripeClient(overrides.stripe);
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

      if (!stripe || !webhookSecret) {
        return sendSafeError(res, 500, "Stripe webhook verification is not configured");
      }

      const signature = req.headers["stripe-signature"];
      if (!signature || !Buffer.isBuffer(req.body)) {
        return res.status(400).send({ message: "Missing Stripe signature or raw request body" });
      }

      let event;
      try {
        event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
      } catch (err) {
        return res.status(400).send({ message: "Invalid Stripe webhook signature" });
      }

      // Idempotency lock on Stripe event ID
      try {
        await collections.stripeEventCollection.insertOne({
          eventId: event.id,
          type: event.type,
          status: "processing",
          receivedAt: new Date(),
        });
      } catch (err) {
        if (err?.code === 11000) {
          const existingEvt = await collections.stripeEventCollection.findOne({ eventId: event.id });
          if (existingEvt?.status === "processed" || existingEvt?.status === "processing") {
            return res.status(200).send({ received: true, duplicate: true });
          }
          // If previously failed, allow re-processing
          await collections.stripeEventCollection.updateOne(
            { eventId: event.id },
            { $set: { status: "processing", retriedAt: new Date() } }
          );
        } else {
          return sendSafeError(res, 500, "Failed to record webhook event", err);
        }
      }

      try {
        if (
          event.type === "checkout.session.completed" ||
          event.type === "checkout.session.async_payment_succeeded"
        ) {
          const session = event.data.object;
          if (session.payment_status === "paid") {
            const paymentId = session.metadata?.paymentId;
            let paymentRecord = await collections.paymentCollection.findOne({
              $or: [
                { stripeSessionId: session.id },
                ...(isValidObjectId(paymentId) ? [{ _id: new ObjectId(paymentId) }] : []),
              ],
            });

            const targetUserId = paymentRecord?.userId || session.metadata?.userId || "";
            const targetBookId = paymentRecord?.bookId || session.metadata?.bookId || "";

            if (!isValidObjectId(targetBookId) || !isValidObjectId(targetUserId)) {
              await collections.stripeEventCollection.updateOne(
                { eventId: event.id },
                { $set: { status: "processed", note: "missing_valid_metadata", processedAt: new Date() } }
              );
              return res.status(200).send({ received: true });
            }

            const user = await collections.userCollection.findOne({ _id: new ObjectId(targetUserId) });
            const book = await collections.bookCollection.findOne({ _id: new ObjectId(targetBookId) });

            if (!user || user.banned || !book) {
              await collections.stripeEventCollection.updateOne(
                { eventId: event.id },
                { $set: { status: "processed", note: "user_or_book_ineligible", processedAt: new Date() } }
              );
              return res.status(200).send({ received: true });
            }

            // Ownership & amount integrity verification
            const expectedCents =
              paymentRecord?.amountCents ??
              Math.round(Number(book.deliveryFee ?? book.price) * 100);
            const ownershipMatch =
              (!paymentRecord || paymentRecord.userId === user._id.toString()) &&
              (!session.metadata?.userId || session.metadata.userId === user._id.toString());
            const amountMatch =
              Number(session.amount_total) === Number(expectedCents) &&
              (session.currency || "usd").toLowerCase() === "usd";

            if (!ownershipMatch || !amountMatch) {
              if (paymentRecord?._id) {
                await collections.paymentCollection.updateOne(
                  { _id: paymentRecord._id, status: "pending" },
                  { $set: { status: "failed", failureReason: "amount_or_owner_mismatch", updatedAt: new Date() } }
                );
              }
              await collections.stripeEventCollection.updateOne(
                { eventId: event.id },
                { $set: { status: "processed", note: "integrity_mismatch", processedAt: new Date() } }
              );
              return res.status(200).send({ received: true });
            }

            try {
              await fulfillPaidDelivery({
                client: mongoClient,
                bookCollection: collections.bookCollection,
                deliveryCollection: collections.deliveryCollection,
                paymentCollection: collections.paymentCollection,
                stripeSession: session,
                paymentRecord,
                user,
              });
            } catch (fulfillErr) {
              // Book became unavailable or duplicate active delivery after payment: attempt refund so revenue is not kept
              if (fulfillErr.statusCode === 409 || fulfillErr.statusCode === 400 || fulfillErr.statusCode === 404) {
                const paymentIntentId =
                  typeof session.payment_intent === "string"
                    ? session.payment_intent
                    : session.payment_intent?.id || null;
                let finalStatus = "paid_conflict";
                if (paymentIntentId && typeof stripe.refunds?.create === "function") {
                  try {
                    await stripe.refunds.create({ payment_intent: paymentIntentId });
                    finalStatus = "refunded";
                  } catch (refundErr) {
                    console.error("Automatic refund failed for unavailable book:", refundErr.message);
                  }
                }
                if (paymentRecord?._id) {
                  await collections.paymentCollection.updateOne(
                    { _id: paymentRecord._id },
                    {
                      $set: {
                        status: finalStatus,
                        paymentIntentId,
                        failureReason: fulfillErr.message,
                        updatedAt: new Date(),
                      },
                    }
                  );
                }
              } else {
                throw fulfillErr;
              }
            }
          }
        } else if (
          event.type === "checkout.session.expired" ||
          event.type === "checkout.session.async_payment_failed" ||
          event.type === "payment_intent.payment_failed" ||
          event.type === "payment_intent.canceled"
        ) {
          const obj = event.data.object;
          const isCanceled =
            event.type === "checkout.session.expired" || event.type === "payment_intent.canceled";
          const nextStatus = isCanceled ? "cancelled" : "failed";

          const query =
            event.type.startsWith("checkout.session.")
              ? { stripeSessionId: obj.id, status: "pending" }
              : {
                $or: [{ paymentIntentId: obj.id }, { stripeSessionId: obj.metadata?.stripeSessionId }],
                status: "pending",
              };

          await collections.paymentCollection.updateOne(query, {
            $set: { status: nextStatus, updatedAt: new Date() },
          });
        }

        await collections.stripeEventCollection.updateOne(
          { eventId: event.id },
          { $set: { status: "processed", processedAt: new Date() } }
        );

        return res.status(200).send({ received: true });
      } catch (err) {
        await collections.stripeEventCollection.updateOne(
          { eventId: event.id },
          { $set: { status: "failed", errorMessage: err.message, updatedAt: new Date() } }
        );
        return sendSafeError(res, 500, "Webhook processing failed", err);
      }
    }
  );

  // Standard Body / Cookie Middlewares
  app.use(cookieParser());
  app.use(express.json({ limit: "1mb" }));
  app.use(ensureDB);

  // Authentication Middlewares
  const { verifyToken, optionalAuth, verifyAdmin, verifyLibrarian } = createAuthMiddlewares(() => ({
    db,
    client: mongoClient,
    userCollection: collections.userCollection,
    customAuth: overrides.customAuth,
  }));

  // Root Healthcheck
  app.get("/", (req, res) => {
    res.send({
      platform: "BiblioDrop – Online Book Delivery Management System",
      version: "2.0.0",
      status: "healthy",
      timestamp: new Date(),
    });
  });

  // ─── Users Endpoints ──────────────────────────────────────────────────────

  // Register or sync authenticated user profile (NEVER accepts privileged roles)
  app.post("/api/users", optionalAuth, async (req, res) => {
    try {
      const userData = req.body || {};
      if (!isValidEmail(userData.email)) {
        return res.status(400).send({ message: "A valid email address is required" });
      }

      const normalizedEmail = userData.email.toLowerCase().trim();
      const safeName =
        typeof userData.name === "string" && userData.name.trim()
          ? userData.name.trim().slice(0, 100)
          : undefined;
      const safeImage =
        typeof userData.image === "string" && isValidHttpUrl(userData.image)
          ? userData.image.trim()
          : undefined;

      const existing = await collections.userCollection.findOne({ email: normalizedEmail });

      if (existing) {
        if (!req.user) {
          return res.status(409).send({
            message: "Account already exists. Authentication is required to update profile.",
          });
        }

        const isSelf = req.user.email?.toLowerCase() === normalizedEmail;
        const isAdmin = req.user.role === "admin";
        if (!isSelf && !isAdmin) {
          return res.status(403).send({ message: "Forbidden: cannot modify another user's profile" });
        }

        const updateDoc = {};
        if (safeName) updateDoc.name = safeName;
        if (safeImage) updateDoc.image = safeImage;
        if (!existing.role) updateDoc.role = "user";

        if (Object.keys(updateDoc).length > 0) {
          updateDoc.updatedAt = new Date();
          await collections.userCollection.updateOne(
            { _id: existing._id },
            { $set: updateDoc }
          );
        }

        const updatedUser = await collections.userCollection.findOne({ _id: existing._id });
        return res.send({
          acknowledged: true,
          alreadyExists: true,
          user: sanitizeUser(updatedUser, { includePrivate: true }),
        });
      }

      // Strictly default new users to "user" role regardless of req.body.role
      const newUser = {
        name: safeName || "Reader",
        email: normalizedEmail,
        role: "user",
        image: safeImage || DEFAULT_AVATAR,
        banned: false,
        completedDeliveries: 0,
        rating: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const result = await collections.userCollection.insertOne(newUser);
      const created = { ...newUser, _id: result.insertedId };
      return res.status(201).send({
        acknowledged: true,
        insertedId: result.insertedId,
        user: sanitizeUser(created, { includePrivate: true }),
      });
    } catch (error) {
      if (error?.code === 11000) {
        return res.status(409).send({ message: "An account with this email already exists" });
      }
      return sendSafeError(res, 500, "Failed to save user", error);
    }
  });

  // Authenticated user: update own non-privileged profile fields
  app.patch("/api/users/profile", verifyToken, async (req, res) => {
    try {
      const { name, image, libraryName } = req.body || {};
      const updateDoc = {};

      if (name !== undefined) {
        if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
          return res.status(400).send({ message: "Name must be between 1 and 100 characters" });
        }
        updateDoc.name = name.trim();
      }

      if (image !== undefined) {
        if (image !== "" && !isValidHttpUrl(image)) {
          return res.status(400).send({ message: "Image must be a valid http or https URL" });
        }
        updateDoc.image = image ? image.trim() : DEFAULT_AVATAR;
      }

      if (libraryName !== undefined) {
        if (typeof libraryName !== "string" || libraryName.trim().length > 150) {
          return res.status(400).send({ message: "Library name must be at most 150 characters" });
        }
        updateDoc.libraryName = libraryName.trim();
      }

      if (Object.keys(updateDoc).length === 0) {
        return res.status(400).send({ message: "No valid profile fields provided" });
      }

      updateDoc.updatedAt = new Date();
      await collections.userCollection.updateOne(
        { _id: req.user._id },
        { $set: updateDoc }
      );

      const updated = await collections.userCollection.findOne({ _id: req.user._id });
      return res.send({
        acknowledged: true,
        user: sanitizeUser(updated, { includePrivate: true }),
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to update profile", error);
    }
  });

  // Admin: Get user by ID
  app.get("/api/users/by-id/:id", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid user ID" });
      }
      const user = await collections.userCollection.findOne({ _id: new ObjectId(id) });
      if (!user) return res.status(404).send({ message: "User not found" });
      return res.send(sanitizeUser(user, { includePrivate: true }));
    } catch (error) {
      return sendSafeError(res, 500, "Failed to retrieve user", error);
    }
  });

  // Get user by email: full safe profile only for self/admin; minimal role info for public auth checks
  app.get("/api/users/:email", optionalAuth, async (req, res) => {
    try {
      const email = decodeURIComponent(req.params.email || "").toLowerCase().trim();
      if (!isValidEmail(email)) {
        return res.status(400).send({ message: "Invalid email parameter" });
      }

      const user = await collections.userCollection.findOne({ email });
      if (!user) return res.status(404).send({ message: "User not found" });

      const isSelfOrAdmin =
        req.user &&
        (req.user.email?.toLowerCase() === email || req.user.role === "admin");

      if (isSelfOrAdmin) {
        return res.send(sanitizeUser(user, { includePrivate: true }));
      }

      return res.send({
        _id: user._id,
        role: user.role || "user",
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to fetch user", error);
    }
  });

  // Admin: Get all users
  app.get("/api/users", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const users = await collections.userCollection
        .find()
        .sort({ createdAt: -1 })
        .toArray();
      return res.send(users.map((u) => sanitizeUser(u, { includePrivate: true })));
    } catch (error) {
      return sendSafeError(res, 500, "Failed to list users", error);
    }
  });

  // Admin: Update user role
  app.patch("/api/users/role/:id", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid user ID" });
      }

      const { role } = req.body || {};
      if (!VALID_USER_ROLES.includes(role)) {
        return res.status(400).send({ message: "Invalid role specified" });
      }

      if (req.user._id.toString() === id && role !== "admin") {
        return res.status(400).send({ message: "Admins cannot demote their own account" });
      }

      const result = await collections.userCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { role, updatedAt: new Date() } }
      );
      if (result.matchedCount === 0) {
        return res.status(404).send({ message: "User not found" });
      }
      return res.send({ acknowledged: true, modifiedCount: result.modifiedCount, role });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to update user role", error);
    }
  });

  // Admin: Ban / Unban user
  app.patch("/api/users/:id/ban", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid user ID" });
      }

      const { banned } = req.body || {};
      if (typeof banned !== "boolean") {
        return res.status(400).send({ message: "banned must be a boolean" });
      }

      if (req.user._id.toString() === id && banned) {
        return res.status(400).send({ message: "Admins cannot ban their own account" });
      }

      const result = await collections.userCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { banned, updatedAt: new Date() } }
      );
      if (result.matchedCount === 0) {
        return res.status(404).send({ message: "User not found" });
      }

      if (banned) {
        await collections.sessionCollection.deleteMany({
          $or: [{ userId: id }, { userId: new ObjectId(id) }],
        });
      }

      return res.send({ acknowledged: true, modifiedCount: result.modifiedCount, banned });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to update ban status", error);
    }
  });

  // Admin: Delete user
  app.delete("/api/users/:id", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid user ID" });
      }

      if (req.user._id.toString() === id) {
        return res.status(400).send({ message: "Admins cannot delete their own account" });
      }

      const result = await collections.userCollection.deleteOne({ _id: new ObjectId(id) });
      if (result.deletedCount === 0) {
        return res.status(404).send({ message: "User not found" });
      }

      await collections.sessionCollection.deleteMany({
        $or: [{ userId: id }, { userId: new ObjectId(id) }],
      });

      return res.send({ acknowledged: true, deletedCount: result.deletedCount });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to delete user", error);
    }
  });

  // ─── Books Endpoints ──────────────────────────────────────────────────────

  // Browse Books with Server-Side Pagination, Filtering & Search (fixed $and/$or logic)
  app.get("/api/books", optionalAuth, async (req, res) => {
    try {
      const {
        search,
        category,
        genre,
        minFee,
        maxFee,
        minPrice,
        maxPrice,
        availability,
        status,
        librarianId,
        writerId,
        sort,
        page = 1,
        limit = 8,
      } = req.query;

      const andConditions = [];
      const userRole = (req.user?.role || "").toLowerCase();
      const isAdmin = userRole === "admin";
      const targetLibrarian = librarianId || writerId;
      const isSelfLibrarian =
        Boolean(req.user) &&
        (userRole === "librarian" || userRole === "writer") &&
        Boolean(targetLibrarian) &&
        (targetLibrarian === req.user._id.toString() ||
          targetLibrarian.toLowerCase() === req.user.email?.toLowerCase());

      // Status scoping: non-admin / non-owning-librarian can ONLY browse Published books
      if (isAdmin) {
        if (status && status !== "All") {
          andConditions.push({ status });
        }
      } else if (isSelfLibrarian) {
        if (status && status !== "All") {
          andConditions.push({ status });
        }
      } else {
        andConditions.push({ status: "Published" });
      }

      // Librarian / Writer filter
      if (targetLibrarian) {
        andConditions.push({
          $or: [
            { librarianId: String(targetLibrarian) },
            { writerId: String(targetLibrarian) },
            { librarianEmail: String(targetLibrarian) },
          ],
        });
      }

      // Category / Genre filter (escaped regex, preserved in $and)
      const cat = category || genre;
      if (cat && cat !== "All" && cat !== "All Categories") {
        const safeCat = escapeRegex(String(cat).trim());
        andConditions.push({
          $or: [
            { category: { $regex: `^${safeCat}$`, $options: "i" } },
            { genre: { $regex: `^${safeCat}$`, $options: "i" } },
          ],
        });
      }

      // Availability filter
      if (availability && availability !== "All") {
        andConditions.push({ availability: String(availability) });
      }

      // Search by title, author, or writerName
      if (search && String(search).trim()) {
        const safeSearch = escapeRegex(String(search).trim().slice(0, 100));
        andConditions.push({
          $or: [
            { title: { $regex: safeSearch, $options: "i" } },
            { author: { $regex: safeSearch, $options: "i" } },
            { writerName: { $regex: safeSearch, $options: "i" } },
          ],
        });
      }

      // Delivery Fee / Price range
      const minF = minFee !== undefined && minFee !== "" ? minFee : minPrice;
      const maxF = maxFee !== undefined && maxFee !== "" ? maxFee : maxPrice;
      const feeRange = {};
      if (minF !== undefined && minF !== "") {
        const parsedMin = Number(minF);
        if (!Number.isFinite(parsedMin) || parsedMin < 0) {
          return res.status(400).send({ message: "Invalid minimum fee filter" });
        }
        feeRange.$gte = parsedMin;
      }
      if (maxF !== undefined && maxF !== "") {
        const parsedMax = Number(maxF);
        if (!Number.isFinite(parsedMax) || parsedMax < 0) {
          return res.status(400).send({ message: "Invalid maximum fee filter" });
        }
        feeRange.$lte = parsedMax;
      }
      if (Object.keys(feeRange).length > 0) {
        andConditions.push({
          $or: [
            { deliveryFee: feeRange },
            { deliveryFee: { $exists: false }, price: feeRange },
          ],
        });
      }

      const query = andConditions.length > 0 ? { $and: andConditions } : {};

      let sortOption = { _id: -1 };
      if (sort === "fee-asc" || sort === "price-asc") sortOption = { deliveryFee: 1, _id: -1 };
      else if (sort === "fee-desc" || sort === "price-desc") sortOption = { deliveryFee: -1, _id: -1 };
      else if (sort === "rating") sortOption = { rating: -1, _id: -1 };
      else if (sort === "popular") sortOption = { requestCount: -1, _id: -1 };
      else if (sort === "title") sortOption = { title: 1, _id: -1 };

      const maxLimit = isAdmin || isSelfLibrarian ? 1000 : 24;
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(maxLimit, Math.max(1, parseInt(limit, 10) || 8));
      const skip = (pageNum - 1) * limitNum;

      const totalCount = await collections.bookCollection.countDocuments(query);
      const rawBooks = await collections.bookCollection
        .find(query)
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum)
        .toArray();

      const books = rawBooks.map((b) =>
        sanitizeBook(b, { includeInternal: isAdmin || isBookOwner(b, req.user) })
      );

      return res.send({
        books,
        totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / limitNum)),
        currentPage: pageNum,
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to fetch books", error);
    }
  });

  // Fetch multiple books by IDs
  app.post("/api/books/by-ids", optionalAuth, async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 50) : [];
      const objectIds = ids.filter((id) => isValidObjectId(String(id))).map((id) => new ObjectId(String(id)));
      if (objectIds.length === 0) {
        return res.send([]);
      }

      const isAdmin = req.user?.role === "admin";
      const query = isAdmin
        ? { _id: { $in: objectIds } }
        : { _id: { $in: objectIds }, status: "Published" };

      const books = await collections.bookCollection.find(query).toArray();
      return res.send(
        books.map((b) => sanitizeBook(b, { includeInternal: isAdmin || isBookOwner(b, req.user) }))
      );
    } catch (error) {
      return sendSafeError(res, 500, "Failed to fetch books by IDs", error);
    }
  });

  // Featured Books (Latest 6 Published Books)
  app.get("/api/books/featured", optionalAuth, async (req, res) => {
    try {
      const isAdmin = req.user?.role === "admin";
      const books = await collections.bookCollection
        .find({ status: "Published" })
        .sort({ _id: -1 })
        .limit(6)
        .toArray();
      return res.send(
        books.map((b) => sanitizeBook(b, { includeInternal: isAdmin || isBookOwner(b, req.user) }))
      );
    } catch (error) {
      return sendSafeError(res, 500, "Failed to fetch featured books", error);
    }
  });

  // Single Book Details
  app.get("/api/books/:id", optionalAuth, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid book ID" });
      }
      const book = await collections.bookCollection.findOne({ _id: new ObjectId(id) });
      if (!book) {
        return res.status(404).send({ message: "Book not found" });
      }

      const isAdmin = req.user?.role === "admin";
      const owner = isBookOwner(book, req.user);

      if (book.status !== "Published" && !isAdmin && !owner) {
        return res.status(404).send({ message: "Book not found" });
      }

      return res.send(sanitizeBook(book, { includeInternal: isAdmin || owner }));
    } catch (error) {
      return sendSafeError(res, 500, "Failed to fetch book details", error);
    }
  });

  // Add New Book (Librarian or Admin; initial status strictly Pending Approval)
  app.post("/api/books", verifyToken, verifyLibrarian, async (req, res) => {
    try {
      const { errors, data } = validateBookPayload(req.body, { isUpdate: false });
      if (errors.length > 0) {
        return res.status(400).send({ message: errors[0], errors });
      }

      const newBook = {
        title: data.title,
        author: data.author || req.user.name || "Unknown Author",
        description: data.description,
        shortDescription: data.shortDescription,
        deliveryFee: data.deliveryFee,
        price: data.price,
        category: data.category,
        genre: data.genre,
        coverImage: data.coverImage || DEFAULT_COVER,
        status: "Pending Approval",
        availability: "Available",
        librarianId: req.user._id.toString(),
        writerId: req.user._id.toString(),
        librarianName: req.user.name || "Librarian",
        librarianEmail: req.user.email,
        libraryName: data.libraryName || req.user.libraryName || "Community Library",
        requestCount: 0,
        rating: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const result = await collections.bookCollection.insertOne(newBook);
      return res.status(201).send({
        acknowledged: true,
        insertedId: result.insertedId,
        book: { ...newBook, _id: result.insertedId },
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to create book", error);
    }
  });

  // Edit Book (Owning Librarian or Admin)
  app.put("/api/books/:id", verifyToken, verifyLibrarian, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) return res.status(400).send({ message: "Invalid book ID" });

      const existing = await collections.bookCollection.findOne({ _id: new ObjectId(id) });
      if (!existing) return res.status(404).send({ message: "Book not found" });

      if (!isBookOwner(existing, req.user) && req.user.role !== "admin") {
        return res.status(403).send({ message: "Forbidden access: cannot edit this book" });
      }

      const { errors, data } = validateBookPayload(req.body, { isUpdate: true });
      if (errors.length > 0) {
        return res.status(400).send({ message: errors[0], errors });
      }

      if (Object.keys(data).length === 0) {
        return res.status(400).send({ message: "No valid update fields provided" });
      }

      const updateDoc = { ...data, updatedAt: new Date() };
      const result = await collections.bookCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updateDoc }
      );
      return res.send({ acknowledged: true, modifiedCount: result.modifiedCount });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to update book", error);
    }
  });

  // Toggle Publish / Unpublish (Librarian cannot publish Pending Approval)
  app.patch("/api/books/:id/toggle-publish", verifyToken, verifyLibrarian, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) return res.status(400).send({ message: "Invalid book ID" });

      const book = await collections.bookCollection.findOne({ _id: new ObjectId(id) });
      if (!book) return res.status(404).send({ message: "Book not found" });

      const owner = isBookOwner(book, req.user);
      const isAdmin = req.user.role === "admin";
      if (!owner && !isAdmin) {
        return res.status(403).send({ message: "Forbidden access" });
      }

      if (!isAdmin && book.status === "Pending Approval") {
        return res.status(400).send({
          message: "Librarian cannot publish a Pending Approval book. Admin approval is required.",
        });
      }

      const newStatus = book.status === "Published" ? "Unpublished" : "Published";

      await collections.bookCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status: newStatus, updatedAt: new Date() } }
      );

      return res.send({ acknowledged: true, newStatus });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to toggle book publish status", error);
    }
  });

  // Delete Book (Owning Librarian or Admin)
  app.delete("/api/books/:id", verifyToken, verifyLibrarian, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) return res.status(400).send({ message: "Invalid book ID" });

      const book = await collections.bookCollection.findOne({ _id: new ObjectId(id) });
      if (!book) return res.status(404).send({ message: "Book not found" });

      if (!isBookOwner(book, req.user) && req.user.role !== "admin") {
        return res.status(403).send({ message: "Forbidden access" });
      }

      const result = await collections.bookCollection.deleteOne({ _id: new ObjectId(id) });
      return res.send({ acknowledged: true, deletedCount: result.deletedCount });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to delete book", error);
    }
  });

  // ─── Admin Book Approval Queue ────────────────────────────────────────────

  app.get("/api/admin/pending-books", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const pendingBooks = await collections.bookCollection
        .find({ status: "Pending Approval" })
        .sort({ createdAt: -1 })
        .toArray();
      return res.send(pendingBooks);
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load pending books", error);
    }
  });

  app.patch("/api/admin/books/:id/approve", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) return res.status(400).send({ message: "Invalid book ID" });

      const result = await collections.bookCollection.updateOne(
        { _id: new ObjectId(id) },
        {
          $set: { status: "Published", updatedAt: new Date() },
          $unset: { rejectionReason: "" },
        }
      );
      if (result.matchedCount === 0) {
        return res.status(404).send({ message: "Book not found" });
      }
      return res.send({ acknowledged: true, status: "Published" });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to approve book", error);
    }
  });

  app.patch("/api/admin/books/:id/reject", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) return res.status(400).send({ message: "Invalid book ID" });

      const rawReason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
      const rejectionReason = rawReason.slice(0, 500) || "Does not meet catalog guidelines";

      const result = await collections.bookCollection.updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            status: "Rejected",
            rejectionReason,
            updatedAt: new Date(),
          },
        }
      );
      if (result.matchedCount === 0) {
        return res.status(404).send({ message: "Book not found" });
      }
      return res.send({ acknowledged: true, status: "Rejected", rejectionReason });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to reject book", error);
    }
  });

  // ─── Top Librarians / Providers (Public, strictly projected) ──────────────

  app.get("/api/librarians/top", async (req, res) => {
    try {
      const topLibrarians = await collections.userCollection
        .find({ role: "librarian", banned: { $ne: true } })
        .project({
          _id: 1,
          name: 1,
          image: 1,
          libraryName: 1,
          completedDeliveries: 1,
          rating: 1,
        })
        .sort({ completedDeliveries: -1, rating: -1 })
        .limit(3)
        .toArray();

      return res.send(topLibrarians);
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load top librarians", error);
    }
  });

  // ─── Stripe Checkout Session Endpoints ────────────────────────────────────

  async function handleCreateCheckoutSession(req, res) {
    try {
      const stripe = getStripeClient(overrides.stripe);
      if (!stripe) {
        return sendSafeError(res, 503, "Payment processing is not configured on the server");
      }

      const { bookId } = req.body || {};
      if (!isValidObjectId(String(bookId || ""))) {
        return res.status(400).send({ message: "A valid Book ID is required" });
      }

      const addrCheck = validateDeliveryAddressInput(req.body);
      if (addrCheck.errors.length > 0) {
        return res.status(400).send({ message: addrCheck.errors[0], errors: addrCheck.errors });
      }

      const book = await collections.bookCollection.findOne({ _id: new ObjectId(String(bookId)) });
      if (!book) {
        return res.status(404).send({ message: "Book not found" });
      }

      if (book.status !== "Published") {
        return res.status(400).send({ message: "This book is not published for delivery" });
      }

      if (book.availability !== "Available") {
        return res.status(409).send({ message: "This book is currently checked out or unavailable" });
      }

      if (isBookOwner(book, req.user)) {
        return res.status(400).send({ message: "Librarians cannot request delivery for their own books" });
      }

      const userIdStr = req.user._id.toString();
      const userEmail = req.user.email.toLowerCase();

      const existingActiveDelivery = await collections.deliveryCollection.findOne({
        bookId: book._id.toString(),
        status: { $in: ["Pending", "Dispatched", "Delivered"] },
        $or: [{ userId: userIdStr }, { userEmail }],
      });
      if (existingActiveDelivery) {
        return res.status(409).send({
          message: "You already have an active or unreturned delivery for this book",
        });
      }

      // Calculate delivery fee strictly from database record
      const serverFee = Number(book.deliveryFee ?? book.price);
      if (!Number.isFinite(serverFee) || serverFee <= 0) {
        return res.status(400).send({ message: "Book has an invalid delivery fee configured" });
      }
      const amountCents = Math.round(serverFee * 100);
      const normalizedFee = amountCents / 100;

      const now = new Date();
      const paymentDoc = {
        userId: userIdStr,
        userEmail,
        userName: req.user.name || "Reader",
        bookId: book._id.toString(),
        bookTitle: book.title,
        librarianId: book.librarianId || "",
        librarianEmail: book.librarianEmail || "",
        amount: normalizedFee,
        amountCents,
        currency: "usd",
        deliveryAddress: addrCheck.deliveryAddress,
        deliveryPhone: addrCheck.deliveryPhone,
        deliveryNotes: addrCheck.deliveryNotes,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };

      const paymentInsert = await collections.paymentCollection.insertOne(paymentDoc);
      const paymentId = paymentInsert.insertedId.toString();

      const clientOrigin =
        (process.env.CLIENT_URL || allowedOrigins[0] || "http://localhost:3000").replace(/\/+$/, "");

      let checkoutSession;
      try {
        checkoutSession = await stripe.checkout.sessions.create({
          mode: "payment",
          customer_email: userEmail,
          client_reference_id: paymentId,
          metadata: {
            paymentId,
            bookId: book._id.toString(),
            userId: userIdStr,
          },
          line_items: [
            {
              price_data: {
                currency: "usd",
                product_data: {
                  name: `BiblioDrop Delivery: ${book.title}`,
                  description: `Doorstep book delivery fee from ${book.libraryName || "Local Library"}`,
                  ...(isValidHttpUrl(book.coverImage) ? { images: [book.coverImage] } : {}),
                },
                unit_amount: amountCents,
              },
              quantity: 1,
            },
          ],
          success_url: `${clientOrigin}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${clientOrigin}/books/${book._id.toString()}?payment=cancelled`,
        });
      } catch (stripeErr) {
        await collections.paymentCollection.updateOne(
          { _id: paymentInsert.insertedId },
          { $set: { status: "failed", failureReason: "checkout_creation_failed", updatedAt: new Date() } }
        );
        return sendSafeError(res, 502, "Failed to create Stripe Checkout session", stripeErr);
      }

      await collections.paymentCollection.updateOne(
        { _id: paymentInsert.insertedId },
        { $set: { stripeSessionId: checkoutSession.id, updatedAt: new Date() } }
      );

      return res.status(201).send({
        acknowledged: true,
        paymentId,
        sessionId: checkoutSession.id,
        url: checkoutSession.url,
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to initiate checkout", error);
    }
  }

  app.post("/api/payments/create-checkout-session", verifyToken, handleCreateCheckoutSession);
  app.post("/api/checkout-sessions", verifyToken, handleCreateCheckoutSession);

  // Check Stripe Checkout session / payment status (with strict ownership verification)
  app.get("/api/payments/session/:sessionId", verifyToken, async (req, res) => {
    try {
      const { sessionId } = req.params;
      if (typeof sessionId !== "string" || !sessionId.startsWith("cs_")) {
        return res.status(400).send({ message: "Invalid Stripe Checkout session ID" });
      }

      const paymentRecord = await collections.paymentCollection.findOne({ stripeSessionId: sessionId });
      const delivery = await collections.deliveryCollection.findOne({ stripeSessionId: sessionId });

      const userIdStr = req.user._id.toString();
      const isAdmin = req.user.role === "admin";

      if (paymentRecord && paymentRecord.userId !== userIdStr && !isAdmin) {
        return res.status(403).send({ message: "Forbidden: payment does not belong to this user" });
      }

      if (delivery) {
        if (delivery.userId !== userIdStr && !isAdmin) {
          return res.status(403).send({ message: "Forbidden: delivery does not belong to this user" });
        }
        return res.send({ payment: paymentRecord, delivery });
      }

      return res.send({ payment: paymentRecord || null, delivery: null });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to retrieve payment session", error);
    }
  });

  // ─── Deliveries & Delivery Requests ───────────────────────────────────────

  // Create Delivery ONLY after verified successful Stripe Checkout payment
  app.post("/api/deliveries", verifyToken, async (req, res) => {
    try {
      const stripe = getStripeClient(overrides.stripe);
      if (!stripe) {
        return sendSafeError(res, 503, "Payment verification is not configured on the server");
      }

      const rawSessionId = req.body?.sessionId || req.body?.stripeSessionId;
      const rawTxId = req.body?.transactionId;

      if (
        rawTxId &&
        typeof rawTxId === "string" &&
        (rawTxId.startsWith("demo_") || rawTxId.startsWith("pi_stripe_"))
      ) {
        return res.status(400).send({
          message: "Unverified or simulated transaction IDs are not accepted. Complete Stripe Checkout first.",
        });
      }

      let stripeSessionId =
        typeof rawSessionId === "string" && rawSessionId.startsWith("cs_") ? rawSessionId.trim() : null;

      if (!stripeSessionId && typeof rawTxId === "string" && rawTxId.startsWith("cs_")) {
        stripeSessionId = rawTxId.trim();
      }

      // If client passed a real PaymentIntent ID (pi_...), map via our server-side payment record
      if (!stripeSessionId && typeof rawTxId === "string" && rawTxId.startsWith("pi_")) {
        const paymentByPi = await collections.paymentCollection.findOne({ paymentIntentId: rawTxId.trim() });
        if (paymentByPi?.stripeSessionId) {
          stripeSessionId = paymentByPi.stripeSessionId;
        }
      }

      if (!stripeSessionId) {
        return res.status(400).send({
          message: "A verified Stripe Checkout sessionId (cs_...) is required to create a delivery",
        });
      }

      const addrCheck = validateDeliveryAddressInput(req.body);
      if (addrCheck.errors.length > 0) {
        return res.status(400).send({ message: addrCheck.errors[0], errors: addrCheck.errors });
      }

      // Retrieve live Checkout Session from Stripe API
      let stripeSession;
      try {
        stripeSession = await stripe.checkout.sessions.retrieve(stripeSessionId, {
          expand: ["payment_intent"],
        });
      } catch (stripeErr) {
        return res.status(400).send({ message: "Unable to verify Stripe Checkout session" });
      }

      if (!stripeSession) {
        return res.status(404).send({ message: "Stripe Checkout session not found" });
      }

      // Verify ownership before associating payment with user or delivery
      const paymentRecord = await collections.paymentCollection.findOne({
        $or: [
          { stripeSessionId: stripeSession.id },
          ...(isValidObjectId(stripeSession.metadata?.paymentId)
            ? [{ _id: new ObjectId(stripeSession.metadata.paymentId) }]
            : []),
        ],
      });

      const userIdStr = req.user._id.toString();
      const userEmail = req.user.email.toLowerCase();
      const sessionOwnerId = paymentRecord?.userId || stripeSession.metadata?.userId;
      const sessionEmail = (
        paymentRecord?.userEmail ||
        stripeSession.customer_details?.email ||
        stripeSession.customer_email ||
        ""
      ).toLowerCase();

      if (sessionOwnerId !== userIdStr && sessionEmail !== userEmail) {
        return res.status(403).send({
          message: "Forbidden: this payment session does not belong to the authenticated user",
        });
      }
      if (sessionOwnerId && sessionOwnerId !== userIdStr) {
        return res.status(403).send({
          message: "Forbidden: payment ownership mismatch",
        });
      }

      // Ensure Stripe confirms the session is paid and complete
      if (stripeSession.payment_status !== "paid" || stripeSession.status !== "complete") {
        return res.status(402).send({
          message: "Payment is not completed. Delivery cannot be created before verified payment.",
        });
      }

      // Verify requested bookId (if supplied) matches payment record/metadata
      const targetBookId = paymentRecord?.bookId || stripeSession.metadata?.bookId;
      if (req.body?.bookId && String(req.body.bookId) !== String(targetBookId)) {
        return res.status(400).send({ message: "Book ID does not match the paid checkout session" });
      }

      if (!isValidObjectId(String(targetBookId || ""))) {
        return res.status(400).send({ message: "Invalid book reference on payment session" });
      }

      const book = await collections.bookCollection.findOne({ _id: new ObjectId(String(targetBookId)) });
      if (!book) {
        return res.status(404).send({ message: "Book not found" });
      }

      const expectedCents =
        paymentRecord?.amountCents ?? Math.round(Number(book.deliveryFee ?? book.price) * 100);
      if (
        Number(stripeSession.amount_total) !== Number(expectedCents) ||
        (stripeSession.currency || "usd").toLowerCase() !== "usd"
      ) {
        return res.status(400).send({ message: "Payment amount verification failed" });
      }

      const fulfillment = await fulfillPaidDelivery({
        client: mongoClient,
        bookCollection: collections.bookCollection,
        deliveryCollection: collections.deliveryCollection,
        paymentCollection: collections.paymentCollection,
        stripeSession,
        paymentRecord,
        user: req.user,
        deliveryDetails: {
          deliveryAddress: req.body?.deliveryAddress ? addrCheck.deliveryAddress : undefined,
          deliveryPhone: req.body?.deliveryPhone ? addrCheck.deliveryPhone : undefined,
          deliveryNotes: req.body?.deliveryNotes !== undefined ? addrCheck.deliveryNotes : undefined,
        },
      });

      return res.status(fulfillment.alreadyExists ? 200 : 201).send({
        acknowledged: true,
        alreadyExists: fulfillment.alreadyExists,
        insertedId: fulfillment.delivery._id,
        delivery: fulfillment.delivery,
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).send({ message: error.message });
      }
      return sendSafeError(res, 500, "Failed to create delivery", error);
    }
  });

  // Reader: Get Delivery History
  app.get("/api/deliveries/user", verifyToken, async (req, res) => {
    try {
      const deliveries = await collections.deliveryCollection
        .find({
          $or: [
            { userId: req.user._id.toString() },
            { userEmail: req.user.email.toLowerCase() },
          ],
        })
        .sort({ requestDate: -1 })
        .toArray();

      return res.send(deliveries);
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load user deliveries", error);
    }
  });

  // Librarian: Get Deliveries for their own books (Admin can pass ?all=true)
  app.get("/api/deliveries/librarian", verifyToken, verifyLibrarian, async (req, res) => {
    try {
      const query = {
        $or: [
          { librarianId: req.user._id.toString() },
          { librarianEmail: req.user.email.toLowerCase() },
        ],
      };

      const filter = req.user.role === "admin" && req.query.all === "true" ? {} : query;

      const deliveries = await collections.deliveryCollection
        .find(filter)
        .sort({ requestDate: -1 })
        .toArray();

      return res.send(deliveries);
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load librarian deliveries", error);
    }
  });

  // Shared helper for secure atomic delivery status transition
  async function handleDeliveryStatusTransition(req, res, targetStatus) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).send({ message: "Invalid delivery ID" });
    }

    if (!VALID_DELIVERY_STATUSES.includes(targetStatus)) {
      return res.status(400).send({
        message: `Status must be one of: ${VALID_DELIVERY_STATUSES.join(", ")}`,
      });
    }

    const delivery = await collections.deliveryCollection.findOne({ _id: new ObjectId(id) });
    if (!delivery) {
      return res.status(404).send({ message: "Delivery record not found" });
    }

    const isAdmin = req.user.role === "admin";
    if (!isDeliveryOwner(delivery, req.user) && !isAdmin) {
      return res.status(403).send({
        message: "Forbidden: you are not authorized to update this delivery",
      });
    }

    if (!canTransitionDelivery(delivery.status, targetStatus)) {
      return res.status(400).send({
        message: `Invalid status transition from '${delivery.status}' to '${targetStatus}'`,
      });
    }

    const now = new Date();
    const updateDoc = {
      status: targetStatus,
      updatedAt: now,
    };
    if (targetStatus === "Dispatched") {
      updateDoc.dispatchedDate = now;
    } else if (targetStatus === "Delivered") {
      updateDoc.deliveredDate = now;
    } else if (targetStatus === "Returned") {
      updateDoc.returnedDate = now;
    }

    // Atomic conditional update guarantees a stage transition only succeeds once
    const updatedRes = await collections.deliveryCollection.findOneAndUpdate(
      { _id: new ObjectId(id), status: delivery.status },
      { $set: updateDoc },
      { returnDocument: "after" }
    );
    const updatedDelivery =
      updatedRes && updatedRes.value !== undefined ? updatedRes.value : updatedRes;

    if (!updatedDelivery) {
      return res.status(409).send({
        message: "Delivery status was modified concurrently; transition aborted",
      });
    }

    if (targetStatus === "Delivered") {
      if (isValidObjectId(delivery.librarianId)) {
        await collections.userCollection.updateOne(
          { _id: new ObjectId(delivery.librarianId) },
          { $inc: { completedDeliveries: 1 } }
        );
      } else if (delivery.librarianEmail) {
        await collections.userCollection.updateOne(
          { email: delivery.librarianEmail.toLowerCase() },
          { $inc: { completedDeliveries: 1 } }
        );
      }
      // Note: Book stays "Checked Out" upon Delivered until Returned!
    } else if (targetStatus === "Returned") {
      if (isValidObjectId(delivery.bookId)) {
        await collections.bookCollection.updateOne(
          { _id: new ObjectId(delivery.bookId) },
          { $set: { availability: "Available", updatedAt: now } }
        );
      }
    }

    return res.send({ acknowledged: true, status: targetStatus, delivery: updatedDelivery });
  }

  // Librarian / Admin: Update Delivery Status (Pending -> Dispatched -> Delivered -> Returned)
  app.patch("/api/deliveries/:id/status", verifyToken, verifyLibrarian, async (req, res) => {
    try {
      const { status } = req.body || {};
      return await handleDeliveryStatusTransition(req, res, status);
    } catch (error) {
      return sendSafeError(res, 500, "Failed to update delivery status", error);
    }
  });

  // Librarian / Admin: Dedicated Book Return endpoint (Delivered -> Returned, restores availability)
  app.patch("/api/deliveries/:id/return", verifyToken, verifyLibrarian, async (req, res) => {
    try {
      return await handleDeliveryStatusTransition(req, res, "Returned");
    } catch (error) {
      return sendSafeError(res, 500, "Failed to process book return", error);
    }
  });

  // ─── Verified Review System ───────────────────────────────────────────────

  // Get all reviews for a book (public, omits userEmail)
  app.get("/api/reviews/book/:bookId", async (req, res) => {
    try {
      const { bookId } = req.params;
      if (!isValidObjectId(bookId)) {
        return res.status(400).send({ message: "Invalid book ID" });
      }
      const reviews = await collections.reviewCollection
        .find({ bookId: bookId.toString() })
        .sort({ createdAt: -1 })
        .toArray();

      return res.send(reviews.map((r) => sanitizeReview(r, { includeEmail: false })));
    } catch (error) {
      return sendSafeError(res, 500, "Failed to fetch book reviews", error);
    }
  });

  // Check if user is eligible to review (has Delivered or Returned delivery)
  app.get("/api/reviews/can-review/:bookId", verifyToken, async (req, res) => {
    try {
      const { bookId } = req.params;
      if (!isValidObjectId(bookId)) {
        return res.status(400).send({ message: "Invalid book ID" });
      }

      const userId = req.user._id.toString();
      const userEmail = req.user.email.toLowerCase();

      const deliveredRecord = await collections.deliveryCollection.findOne({
        bookId: bookId.toString(),
        status: { $in: ["Delivered", "Returned"] },
        $or: [{ userId }, { userEmail }],
      });

      const existingReview = await collections.reviewCollection.findOne({
        bookId: bookId.toString(),
        $or: [{ userId }, { userEmail }],
      });

      return res.send({
        canReview: Boolean(deliveredRecord),
        hasDelivered: Boolean(deliveredRecord),
        hasReviewed: Boolean(existingReview),
        delivery: deliveredRecord || null,
        existingReview: existingReview || null,
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to check review eligibility", error);
    }
  });

  // Create Verified Review (strictly enforces Delivered/Returned order & unique user/book)
  app.post("/api/reviews", verifyToken, async (req, res) => {
    try {
      const { bookId } = req.body || {};
      if (!isValidObjectId(String(bookId || ""))) {
        return res.status(400).send({ message: "A valid Book ID is required" });
      }

      const { errors, data } = validateReviewPayload(req.body, { isUpdate: false });
      if (errors.length > 0) {
        return res.status(400).send({ message: errors[0], errors });
      }

      const book = await collections.bookCollection.findOne({ _id: new ObjectId(String(bookId)) });
      if (!book) {
        return res.status(404).send({ message: "Book not found" });
      }

      const userId = req.user._id.toString();
      const userEmail = req.user.email.toLowerCase();

      const verifiedDelivery = await collections.deliveryCollection.findOne({
        bookId: book._id.toString(),
        status: { $in: ["Delivered", "Returned"] },
        $or: [{ userId }, { userEmail }],
      });

      if (!verifiedDelivery) {
        return res.status(403).send({
          message:
            "Verification failed: Only readers with a Delivered order for this book can leave a review.",
        });
      }

      const existingReview = await collections.reviewCollection.findOne({
        bookId: book._id.toString(),
        $or: [{ userId }, { userEmail }],
      });

      if (existingReview) {
        return res.status(409).send({
          message: "You have already reviewed this book. Please edit your existing review instead.",
          existingReviewId: existingReview._id,
        });
      }

      const newReview = {
        bookId: book._id.toString(),
        userId,
        userEmail,
        userName: req.user.name || "Verified Reader",
        userAvatar: req.user.image || DEFAULT_AVATAR,
        rating: data.rating,
        comment: data.comment,
        verifiedDelivery: true,
        deliveryId: verifiedDelivery._id.toString(),
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const result = await collections.reviewCollection.insertOne(newReview);
      await recalculateBookRating(book._id.toString());

      return res.status(201).send({
        acknowledged: true,
        insertedId: result.insertedId,
        review: sanitizeReview({ ...newReview, _id: result.insertedId }, { includeEmail: true }),
      });
    } catch (error) {
      if (error?.code === 11000) {
        return res.status(409).send({
          message: "You have already submitted a review for this book.",
        });
      }
      return sendSafeError(res, 500, "Failed to submit review", error);
    }
  });

  // Reader: Get all their reviews
  app.get("/api/reviews/user", verifyToken, async (req, res) => {
    try {
      const userId = req.user._id.toString();
      const userEmail = req.user.email.toLowerCase();

      const reviews = await collections.reviewCollection
        .find({ $or: [{ userId }, { userEmail }] })
        .sort({ createdAt: -1 })
        .toArray();

      const bookIds = reviews
        .map((r) => (isValidObjectId(r.bookId) ? new ObjectId(r.bookId) : null))
        .filter(Boolean);
      const books = await collections.bookCollection.find({ _id: { $in: bookIds } }).toArray();
      const bookMap = {};
      books.forEach((b) => {
        bookMap[b._id.toString()] = sanitizeBook(b, { includeInternal: false });
      });

      const enriched = reviews.map((r) => ({
        ...r,
        book: bookMap[r.bookId] || null,
      }));

      return res.send(enriched);
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load user reviews", error);
    }
  });

  // Reader / Admin: Edit Review (with strict validation & rating recalculation)
  app.put("/api/reviews/:id", verifyToken, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid review ID" });
      }

      const review = await collections.reviewCollection.findOne({ _id: new ObjectId(id) });
      if (!review) return res.status(404).send({ message: "Review not found" });

      const isOwner =
        review.userId === req.user._id.toString() ||
        review.userEmail?.toLowerCase() === req.user.email.toLowerCase();
      if (!isOwner && req.user.role !== "admin") {
        return res.status(403).send({ message: "Forbidden: cannot edit this review" });
      }

      const { errors, data } = validateReviewPayload(req.body, { isUpdate: true });
      if (errors.length > 0) {
        return res.status(400).send({ message: errors[0], errors });
      }
      if (Object.keys(data).length === 0) {
        return res.status(400).send({ message: "No valid review fields provided" });
      }

      const updateDoc = { ...data, updatedAt: new Date() };
      const result = await collections.reviewCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updateDoc }
      );

      await recalculateBookRating(review.bookId);

      return res.send({ acknowledged: true, modifiedCount: result.modifiedCount });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to update review", error);
    }
  });

  // Reader / Admin: Delete Review (recalculates book average rating)
  app.delete("/api/reviews/:id", verifyToken, async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid review ID" });
      }

      const review = await collections.reviewCollection.findOne({ _id: new ObjectId(id) });
      if (!review) return res.status(404).send({ message: "Review not found" });

      const isOwner =
        review.userId === req.user._id.toString() ||
        review.userEmail?.toLowerCase() === req.user.email.toLowerCase();
      if (!isOwner && req.user.role !== "admin") {
        return res.status(403).send({ message: "Forbidden: cannot delete this review" });
      }

      const result = await collections.reviewCollection.deleteOne({ _id: new ObjectId(id) });
      await recalculateBookRating(review.bookId);

      return res.send({ acknowledged: true, deletedCount: result.deletedCount });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to delete review", error);
    }
  });

  // ─── Wishlist / Bookmarks ─────────────────────────────────────────────────

  app.get("/api/wishlist", verifyToken, async (req, res) => {
    try {
      const userId = req.user._id.toString();
      const wishlists = await collections.wishlistCollection
        .find({ userId })
        .sort({ createdAt: -1 })
        .toArray();

      const bookIds = wishlists
        .map((w) => (isValidObjectId(w.bookId) ? new ObjectId(w.bookId) : null))
        .filter(Boolean);
      const books = await collections.bookCollection
        .find({ _id: { $in: bookIds }, status: "Published" })
        .toArray();

      return res.send(books.map((b) => sanitizeBook(b, { includeInternal: false })));
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load wishlist", error);
    }
  });

  app.post("/api/wishlist", verifyToken, async (req, res) => {
    try {
      const { bookId } = req.body || {};
      if (!isValidObjectId(String(bookId || ""))) {
        return res.status(400).send({ message: "A valid Book ID is required" });
      }

      const book = await collections.bookCollection.findOne({
        _id: new ObjectId(String(bookId)),
        status: "Published",
      });
      if (!book) {
        return res.status(404).send({ message: "Published book not found" });
      }

      const userId = req.user._id.toString();
      const result = await collections.wishlistCollection.insertOne({
        userId,
        bookId: book._id.toString(),
        createdAt: new Date(),
      });
      return res.status(201).send({ acknowledged: true, insertedId: result.insertedId });
    } catch (error) {
      if (error?.code === 11000) {
        return res.send({ acknowledged: true, alreadyExists: true });
      }
      return sendSafeError(res, 500, "Failed to add to wishlist", error);
    }
  });

  app.delete("/api/wishlist/:bookId", verifyToken, async (req, res) => {
    try {
      const { bookId } = req.params;
      if (!isValidObjectId(bookId)) {
        return res.status(400).send({ message: "Invalid book ID" });
      }
      const userId = req.user._id.toString();
      const result = await collections.wishlistCollection.deleteOne({
        userId,
        bookId: bookId.toString(),
      });
      return res.send({ acknowledged: true, deletedCount: result.deletedCount });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to remove from wishlist", error);
    }
  });

  app.get("/api/wishlist/check/:bookId", verifyToken, async (req, res) => {
    try {
      const { bookId } = req.params;
      if (!isValidObjectId(bookId)) {
        return res.status(400).send({ message: "Invalid book ID" });
      }
      const userId = req.user._id.toString();
      const existing = await collections.wishlistCollection.findOne({
        userId,
        bookId: bookId.toString(),
      });
      return res.send({ wishlisted: Boolean(existing) });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to check wishlist status", error);
    }
  });

  // Backward-compatible Bookmark endpoints (strictly scoped to authenticated user)
  app.get("/api/bookmarks", verifyToken, async (req, res) => {
    try {
      const userId = req.user._id.toString();
      if (req.query.userId && req.query.userId !== userId && req.user.role !== "admin") {
        return res.status(403).send({ message: "Forbidden: cannot access another user's bookmarks" });
      }
      const list = await collections.wishlistCollection.find({ userId }).toArray();
      return res.send(list);
    } catch (error) {
      return sendSafeError(res, 500, "Failed to fetch bookmarks", error);
    }
  });

  app.post("/api/bookmarks", verifyToken, async (req, res) => {
    try {
      const { bookId } = req.body || {};
      if (!isValidObjectId(String(bookId || ""))) {
        return res.status(400).send({ message: "A valid Book ID is required" });
      }
      const book = await collections.bookCollection.findOne({
        _id: new ObjectId(String(bookId)),
        status: "Published",
      });
      if (!book) {
        return res.status(404).send({ message: "Published book not found" });
      }
      const userId = req.user._id.toString();
      const result = await collections.wishlistCollection.insertOne({
        userId,
        bookId: book._id.toString(),
        createdAt: new Date(),
      });
      return res.status(201).send({ acknowledged: true, insertedId: result.insertedId });
    } catch (error) {
      if (error?.code === 11000) {
        return res.send({ acknowledged: true, alreadyExists: true });
      }
      return sendSafeError(res, 500, "Failed to create bookmark", error);
    }
  });

  app.delete("/api/bookmarks", verifyToken, async (req, res) => {
    try {
      const { bookId } = req.query;
      if (!isValidObjectId(String(bookId || ""))) {
        return res.status(400).send({ message: "A valid Book ID is required" });
      }
      const userId = req.user._id.toString();
      const result = await collections.wishlistCollection.deleteOne({
        userId,
        bookId: String(bookId),
      });
      return res.send({ acknowledged: true, deletedCount: result.deletedCount });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to remove bookmark", error);
    }
  });

  app.get("/api/bookmarks/check", verifyToken, async (req, res) => {
    try {
      const { bookId, userId: queryUserId } = req.query;
      if (!isValidObjectId(String(bookId || ""))) {
        return res.status(400).send({ message: "A valid Book ID is required" });
      }
      const userId = req.user._id.toString();
      if (queryUserId && queryUserId !== userId && req.user.role !== "admin") {
        return res.status(403).send({ message: "Forbidden: cannot check another user's bookmarks" });
      }
      const existing = await collections.wishlistCollection.findOne({
        userId,
        bookId: String(bookId),
      });
      return res.send({ bookmarked: Boolean(existing) });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to check bookmark", error);
    }
  });

  // ─── My Reading List ──────────────────────────────────────────────────────

  app.get("/api/user/reading-list", verifyToken, async (req, res) => {
    try {
      const userId = req.user._id.toString();
      const userEmail = req.user.email.toLowerCase();

      const deliveredOrders = await collections.deliveryCollection
        .find({
          status: { $in: ["Delivered", "Returned"] },
          $or: [{ userId }, { userEmail }],
        })
        .sort({ deliveredDate: -1, requestDate: -1 })
        .toArray();

      const bookIds = Array.from(
        new Set(
          deliveredOrders
            .map((d) => (isValidObjectId(d.bookId) ? d.bookId : null))
            .filter(Boolean)
        )
      ).map((id) => new ObjectId(id));

      const books = await collections.bookCollection
        .find({ _id: { $in: bookIds } })
        .toArray();

      return res.send(books.map((b) => sanitizeBook(b, { includeInternal: false })));
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load reading list", error);
    }
  });

  // ─── Dashboard Overview Endpoints ─────────────────────────────────────────

  // 1. User Dashboard Overview
  app.get("/api/dashboard/user-overview", verifyToken, async (req, res) => {
    try {
      const userId = req.user._id.toString();
      const userEmail = req.user.email.toLowerCase();

      const [allDeliveries, userPayments, wishlistCount, reviewsCount] = await Promise.all([
        collections.deliveryCollection
          .find({ $or: [{ userId }, { userEmail }] })
          .sort({ requestDate: -1 })
          .toArray(),
        collections.paymentCollection
          .find({ status: "paid", $or: [{ userId }, { userEmail }] })
          .toArray(),
        collections.wishlistCollection.countDocuments({ userId }),
        collections.reviewCollection.countDocuments({ $or: [{ userId }, { userEmail }] }),
      ]);

      const totalRead = allDeliveries.filter(
        (d) => d.status === "Delivered" || d.status === "Returned"
      ).length;
      const pendingDeliveries = allDeliveries.filter(
        (d) => d.status === "Pending" || d.status === "Dispatched"
      ).length;

      const { uniquePaid, totalAmount: totalSpent } = summarizeVerifiedPayments(userPayments);

      const { buckets, bucketMap } = buildRollingMonthlyBuckets(new Date(), 12);
      allDeliveries.forEach((d) => {
        const key = getUtcMonthKey(d.requestDate || d.createdAt);
        const bucket = key ? bucketMap.get(key) : null;
        if (bucket) {
          bucket.deliveries += 1;
        }
      });
      uniquePaid.forEach((p) => {
        const key = getUtcMonthKey(p.paidAt || p.createdAt);
        const bucket = key ? bucketMap.get(key) : null;
        if (bucket) {
          bucket.spent = parseFloat((bucket.spent + Number(p.amount || 0)).toFixed(2));
        }
      });

      return res.send({
        totalRead,
        pendingDeliveries,
        totalSpent,
        wishlistCount,
        reviewsCount,
        monthlyData: buckets,
        recentDeliveries: allDeliveries.slice(0, 5),
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load user dashboard", error);
    }
  });

  // 2. Librarian Dashboard Overview
  app.get("/api/dashboard/librarian-overview", verifyToken, verifyLibrarian, async (req, res) => {
    try {
      const librarianId = req.user._id.toString();
      const librarianEmail = req.user.email.toLowerCase();

      const [myBooks, myDeliveries, myPayments] = await Promise.all([
        collections.bookCollection
          .find({
            $or: [{ librarianId }, { writerId: librarianId }, { librarianEmail }],
          })
          .toArray(),
        collections.deliveryCollection
          .find({
            $or: [{ librarianId }, { librarianEmail }],
          })
          .toArray(),
        collections.paymentCollection
          .find({
            status: "paid",
            $or: [{ librarianId }, { librarianEmail }],
          })
          .toArray(),
      ]);

      const totalListed = myBooks.length;
      const completedDeliveries = myDeliveries.filter(
        (d) => d.status === "Delivered" || d.status === "Returned"
      ).length;
      const pendingRequests = myDeliveries.filter((d) => d.status === "Pending").length;
      const { uniquePaid, totalAmount: totalEarnings } = summarizeVerifiedPayments(myPayments);

      const mostRequested = [...myBooks]
        .sort((a, b) => (b.requestCount || 0) - (a.requestCount || 0))
        .slice(0, 5);

      const { buckets, bucketMap } = buildRollingMonthlyBuckets(new Date(), 12);
      myDeliveries.forEach((d) => {
        const key = getUtcMonthKey(d.requestDate || d.createdAt);
        const bucket = key ? bucketMap.get(key) : null;
        if (bucket) {
          bucket.deliveries += 1;
        }
      });
      uniquePaid.forEach((p) => {
        const key = getUtcMonthKey(p.paidAt || p.createdAt);
        const bucket = key ? bucketMap.get(key) : null;
        if (bucket) {
          bucket.earnings = parseFloat((bucket.earnings + Number(p.amount || 0)).toFixed(2));
        }
      });

      return res.send({
        totalListed,
        totalEarnings,
        completedDeliveries,
        pendingRequests,
        mostRequested,
        monthlyData: buckets,
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load librarian dashboard", error);
    }
  });

  // 3. Admin Dashboard Overview
  app.get("/api/dashboard/admin-overview", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const [
        totalUsers,
        totalBooks,
        totalDeliveries,
        completedDeliveries,
        allDeliveries,
        paidPayments,
        categoryAgg,
        pendingQueueCount,
      ] = await Promise.all([
        collections.userCollection.countDocuments(),
        collections.bookCollection.countDocuments(),
        collections.deliveryCollection.countDocuments(),
        collections.deliveryCollection.countDocuments({
          status: { $in: ["Delivered", "Returned"] },
        }),
        collections.deliveryCollection
          .find()
          .project({ requestDate: 1, createdAt: 1, status: 1 })
          .toArray(),
        collections.paymentCollection.find({ status: "paid" }).toArray(),
        collections.bookCollection
          .aggregate([
            {
              $group: {
                _id: { $ifNull: ["$category", { $ifNull: ["$genre", "General"] }] },
                count: { $sum: 1 },
              },
            },
            { $sort: { count: -1 } },
          ])
          .toArray(),
        collections.bookCollection.countDocuments({ status: "Pending Approval" }),
      ]);

      const { uniquePaid, totalAmount: totalRevenue } = summarizeVerifiedPayments(paidPayments);

      const categoryData = categoryAgg.map((c) => ({
        name: c._id || "Other",
        value: c.count,
      }));

      const { buckets, bucketMap } = buildRollingMonthlyBuckets(new Date(), 12);
      allDeliveries.forEach((d) => {
        const key = getUtcMonthKey(d.requestDate || d.createdAt);
        const bucket = key ? bucketMap.get(key) : null;
        if (bucket) {
          bucket.deliveries += 1;
        }
      });
      uniquePaid.forEach((p) => {
        const key = getUtcMonthKey(p.paidAt || p.createdAt);
        const bucket = key ? bucketMap.get(key) : null;
        if (bucket) {
          bucket.revenue = parseFloat((bucket.revenue + Number(p.amount || 0)).toFixed(2));
        }
      });

      return res.send({
        totalUsers,
        totalBooks,
        totalDeliveries,
        completedDeliveries,
        totalRevenue,
        categoryData,
        monthlyData: buckets,
        pendingQueueCount,
      });
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load admin dashboard", error);
    }
  });

  // Admin: View All Verified Payment Transactions
  app.get("/api/admin/transactions", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const payments = await collections.paymentCollection
        .find({ status: "paid" })
        .sort({ paidAt: -1, createdAt: -1 })
        .toArray();

      const { uniquePaid } = summarizeVerifiedPayments(payments);

      const formatted = uniquePaid.map((p) => ({
        transactionId: p.paymentIntentId || p.stripeSessionId || `tx_${p._id}`,
        stripeSessionId: p.stripeSessionId || null,
        paymentIntentId: p.paymentIntentId || null,
        userEmail: p.userEmail,
        userName: p.userName,
        librarianEmail: p.librarianEmail || "",
        amount: p.amount,
        currency: p.currency || "usd",
        bookTitle: p.bookTitle,
        status: p.status,
        date: p.paidAt || p.createdAt,
      }));

      return res.send(formatted);
    } catch (error) {
      return sendSafeError(res, 500, "Failed to load transactions", error);
    }
  });

  // Global Error Handler (prevents stack trace / internal error leaks)
  app.use((err, req, res, next) => {
    if (err?.type === "entity.parse.failed") {
      return res.status(400).send({ message: "Malformed JSON request body" });
    }
    const status = err?.statusCode || err?.status || 500;
    const message = status < 500 ? err.message : "Internal server error";
    if (status >= 500) {
      console.error("[Unhandled Server Error]", err);
    }
    return res.status(status).send({ message });
  });

  return app;
}

const app = createApp();

if (require.main === module && (process.env.NODE_ENV !== "production" || !process.env.VERCEL)) {
  const port = process.env.PORT || 8000;
  app.listen(port, () => {
    console.log(`BiblioDrop Backend API Server listening on port ${port}`);
  });
}

module.exports = app;
module.exports.createApp = createApp;

module.exports.createApp = createApp;