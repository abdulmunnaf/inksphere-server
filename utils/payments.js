const Stripe = require("stripe");
const { ObjectId } = require("mongodb");

let cachedStripeClient = null;
let cachedStripeKey = null;

function getStripeClient(overrideClient = null) {
  if (overrideClient) return overrideClient;
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) return null;
  if (!cachedStripeClient || cachedStripeKey !== secretKey) {
    cachedStripeClient = new Stripe(secretKey);
    cachedStripeKey = secretKey;
  }
  return cachedStripeClient;
}

function isTransactionUnsupportedError(err) {
  if (!err) return false;
  const msg = String(err.message || "");
  return (
    err.code === 20 ||
    err.codeName === "IllegalOperation" ||
    msg.includes("Transaction numbers are only allowed on a replica set member or mongos") ||
    msg.includes("does not support transactions") ||
    msg.includes("Sessions are not supported")
  );
}

/**
 * Safely fulfills a verified paid Stripe Checkout Session by creating a delivery record,
 * marking the book Checked Out, incrementing requestCount, and marking the payment paid.
 * Uses MongoDB transactions when supported by the deployment, falling back to an
 * atomic conditional reservation + rollback strategy on standalone topologies.
 */
async function fulfillPaidDelivery({
  client,
  bookCollection,
  deliveryCollection,
  paymentCollection,
  stripeSession,
  paymentRecord,
  user,
  deliveryDetails = {},
}) {
  const stripeSessionId = stripeSession.id;
  const paymentIntentId =
    typeof stripeSession.payment_intent === "string"
      ? stripeSession.payment_intent
      : stripeSession.payment_intent?.id || null;
  const transactionId = paymentIntentId || stripeSessionId;

  const bookIdStr = String(
    paymentRecord?.bookId || stripeSession.metadata?.bookId || ""
  );
  if (!ObjectId.isValid(bookIdStr)) {
    const err = new Error("Invalid book reference on payment");
    err.statusCode = 400;
    throw err;
  }
  const bookObjectId = new ObjectId(bookIdStr);

  const userIdStr = String(
    user?._id?.toString() || paymentRecord?.userId || stripeSession.metadata?.userId || ""
  );
  const userEmail = String(
    user?.email || paymentRecord?.userEmail || stripeSession.customer_details?.email || stripeSession.customer_email || ""
  ).toLowerCase().trim();
  const userName = String(
    user?.name || paymentRecord?.userName || stripeSession.metadata?.userName || "Reader"
  );

  // Fast idempotency check before starting a session/transaction
  const existingDelivery = await deliveryCollection.findOne({
    $or: [
      { stripeSessionId },
      ...(paymentIntentId ? [{ paymentIntentId }] : []),
      { transactionId },
    ],
  });

  if (existingDelivery) {
    if (paymentRecord?._id) {
      await paymentCollection.updateOne(
        { _id: paymentRecord._id, status: { $ne: "paid" } },
        {
          $set: {
            status: "paid",
            paymentIntentId,
            deliveryId: existingDelivery._id.toString(),
            paidAt: existingDelivery.createdAt || new Date(),
            updatedAt: new Date(),
          },
        }
      );
    }
    return { alreadyExists: true, delivery: existingDelivery };
  }

  const now = new Date();
  const address =
    deliveryDetails.deliveryAddress ||
    paymentRecord?.deliveryAddress ||
    "Standard Doorstep Delivery";
  const phone =
    deliveryDetails.deliveryPhone ||
    paymentRecord?.deliveryPhone ||
    "N/A";
  const notes =
    deliveryDetails.deliveryNotes ??
    paymentRecord?.deliveryNotes ??
    "";

  const executeFulfillment = async (session = null) => {
    const sessionOpts = session ? { session } : {};

    // Re-check inside transaction/critical section
    const dupDelivery = await deliveryCollection.findOne(
      {
        $or: [
          { stripeSessionId },
          ...(paymentIntentId ? [{ paymentIntentId }] : []),
          { transactionId },
        ],
      },
      sessionOpts
    );
    if (dupDelivery) {
      return { alreadyExists: true, delivery: dupDelivery };
    }

    // Prevent duplicate active unreturned delivery for the same book/user
    const activeQuery = {
      bookId: bookIdStr,
      status: { $in: ["Pending", "Dispatched", "Delivered"] },
      $or: [
        ...(userIdStr ? [{ userId: userIdStr }] : []),
        ...(userEmail ? [{ userEmail }] : []),
      ],
    };
    if (activeQuery.$or.length > 0) {
      const activeDelivery = await deliveryCollection.findOne(activeQuery, sessionOpts);
      if (activeDelivery) {
        const err = new Error("User already has an active delivery for this book");
        err.statusCode = 409;
        throw err;
      }
    }

    // Atomically verify book exists, is Published, is Available, and reserve it
    const book = await bookCollection.findOneAndUpdate(
      {
        _id: bookObjectId,
        status: "Published",
        availability: "Available",
      },
      {
        $set: { availability: "Checked Out", updatedAt: now },
        $inc: { requestCount: 1 },
      },
      {
        ...sessionOpts,
        returnDocument: "after",
      }
    );

    const updatedBook = book && book.value !== undefined ? book.value : book;
    if (!updatedBook) {
      const currentBook = await bookCollection.findOne({ _id: bookObjectId }, sessionOpts);
      if (!currentBook) {
        const err = new Error("Book not found");
        err.statusCode = 404;
        throw err;
      }
      if (currentBook.status !== "Published") {
        const err = new Error("Book is not published for delivery");
        err.statusCode = 400;
        throw err;
      }
      const err = new Error("Book is no longer available for delivery");
      err.statusCode = 409;
      throw err;
    }

    if (
      updatedBook.librarianId === userIdStr ||
      updatedBook.writerId === userIdStr ||
      (updatedBook.librarianEmail && updatedBook.librarianEmail.toLowerCase() === userEmail)
    ) {
      if (!session) {
        await bookCollection.updateOne(
          { _id: bookObjectId },
          { $set: { availability: "Available", updatedAt: new Date() }, $inc: { requestCount: -1 } }
        );
      }
      const err = new Error("Librarians cannot request delivery for their own books");
      err.statusCode = 400;
      throw err;
    }

    const trustedFee = Number(
      paymentRecord?.amount ?? updatedBook.deliveryFee ?? updatedBook.price
    );

    const deliveryDoc = {
      transactionId,
      stripeSessionId,
      paymentIntentId,
      paymentId: paymentRecord?._id?.toString() || null,
      paymentStatus: "paid",
      bookId: updatedBook._id.toString(),
      bookTitle: updatedBook.title,
      bookCover: updatedBook.coverImage,
      bookCategory: updatedBook.category || updatedBook.genre || "Fiction",
      userId: userIdStr,
      userEmail,
      userName,
      librarianId: updatedBook.librarianId || "",
      librarianEmail: updatedBook.librarianEmail || "",
      deliveryFee: trustedFee,
      deliveryAddress: address,
      deliveryPhone: phone,
      deliveryNotes: notes,
      status: "Pending",
      requestDate: now,
      createdAt: now,
      updatedAt: now,
    };

    let insertResult;
    try {
      insertResult = await deliveryCollection.insertOne(deliveryDoc, sessionOpts);
    } catch (insertErr) {
      if (!session) {
        // Compensating rollback for non-transactional path
        await bookCollection.updateOne(
          { _id: bookObjectId },
          { $set: { availability: "Available", updatedAt: new Date() }, $inc: { requestCount: -1 } }
        );
      }
      if (insertErr?.code === 11000) {
        const existingAfterRace = await deliveryCollection.findOne({
          $or: [
            { stripeSessionId },
            ...(paymentIntentId ? [{ paymentIntentId }] : []),
            { transactionId },
          ],
        });
        if (existingAfterRace) {
          return { alreadyExists: true, delivery: existingAfterRace };
        }
      }
      throw insertErr;
    }

    const savedDelivery = { ...deliveryDoc, _id: insertResult.insertedId };

    if (paymentRecord?._id) {
      await paymentCollection.updateOne(
        { _id: paymentRecord._id },
        {
          $set: {
            status: "paid",
            paymentIntentId,
            deliveryId: insertResult.insertedId.toString(),
            paidAt: now,
            updatedAt: now,
          },
        },
        sessionOpts
      );
    } else {
      await paymentCollection.updateOne(
        { stripeSessionId },
        {
          $set: {
            stripeSessionId,
            paymentIntentId,
            transactionId,
            userId: userIdStr,
            userEmail,
            userName,
            bookId: updatedBook._id.toString(),
            bookTitle: updatedBook.title,
            librarianId: updatedBook.librarianId || "",
            librarianEmail: updatedBook.librarianEmail || "",
            amount: trustedFee,
            amountCents: Math.round(trustedFee * 100),
            currency: stripeSession.currency || "usd",
            status: "paid",
            deliveryId: insertResult.insertedId.toString(),
            paidAt: now,
            updatedAt: now,
          },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true, ...sessionOpts }
      );
    }

    return { alreadyExists: false, delivery: savedDelivery };
  };

  // Attempt MongoDB multi-document transaction if supported by topology
  if (typeof client?.startSession === "function") {
    const mongoSession = client.startSession();
    try {
      let txnResult = null;
      await mongoSession.withTransaction(async () => {
        txnResult = await executeFulfillment(mongoSession);
      });
      return txnResult;
    } catch (err) {
      if (!isTransactionUnsupportedError(err)) {
        throw err;
      }
      // Standalone topology fallback: execute with atomic conditional update + compensating rollback
    } finally {
      await mongoSession.endSession();
    }
  }

  return await executeFulfillment(null);
}

/**
 * Deduplicate verified paid payment records and aggregate totals + rolling 12-month buckets.
 */
function summarizeVerifiedPayments(payments = [], now = new Date()) {
  const seenKeys = new Set();
  const uniquePaid = [];

  for (const p of payments) {
    if (p?.status !== "paid") continue;
    const dedupeKey = p.stripeSessionId || p.paymentIntentId || p.transactionId || String(p._id);
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    uniquePaid.push(p);
  }

  const totalAmount = uniquePaid.reduce((sum, p) => sum + Number(p.amount || 0), 0);

  return {
    uniquePaid,
    totalAmount: Math.round(totalAmount * 100) / 100,
  };
}

/**
 * Generates an ordered 12-month window ending with the current month & year,
 * keyed cleanly by UTC year and month so multi-year data never collides and
 * November/December are never truncated.
 */
function buildRollingMonthlyBuckets(now = new Date(), count = 12) {
  const buckets = [];
  const bucketMap = new Map();
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth();

  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(currentYear, currentMonth - i, 1));
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth();
    const key = `${y}-${String(m + 1).padStart(2, "0")}`;
    const label = `${monthNames[m]} ${String(y).slice(-2)}`;

    const entry = {
      key,
      year: y,
      monthIndex: m,
      month: label,
      revenue: 0,
      earnings: 0,
      spent: 0,
      deliveries: 0,
    };
    buckets.push(entry);
    bucketMap.set(key, entry);
  }

  return { buckets, bucketMap };
}

function getUtcMonthKey(dateInput) {
  if (!dateInput) return null;
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

module.exports = {
  getStripeClient,
  isTransactionUnsupportedError,
  fulfillPaidDelivery,
  summarizeVerifiedPayments,
  buildRollingMonthlyBuckets,
  getUtcMonthKey,
};
