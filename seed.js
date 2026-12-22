require("dotenv").config();
const { MongoClient, ServerApiVersion } = require("mongodb");

const ADMIN_PASS = "Admin@123";
const READER_PASS = "Reader@123";

async function ensureBetterAuthUser(auth, userCollection, { name, email, password, role, image, libraryName }) {
  const normalizedEmail = email.toLowerCase().trim();
  let existing = await userCollection.findOne({ email: normalizedEmail });

  if (!existing) {
    try {
      await auth.api.signUpEmail({
        body: {
          email: normalizedEmail,
          password,
          name,
          image,
        },
      });
    } catch (err) {
      // Ignore if already created concurrently
      if (!String(err?.message || "").toLowerCase().includes("exist")) {
        console.warn(`Note creating ${normalizedEmail}:`, err?.message || err);
      }
    }
    existing = await userCollection.findOne({ email: normalizedEmail });
  }

  if (existing) {
    await userCollection.updateOne(
      { _id: existing._id },
      {
        $set: {
          name,
          role,
          image,
          banned: false,
          ...(libraryName ? { libraryName } : {}),
          updatedAt: new Date(),
        },
      }
    );
    existing = await userCollection.findOne({ _id: existing._id });
  }

  return existing;
}

async function seed() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI is not set in .env");
  }

  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not set in .env");
  }

  const client = new MongoClient(uri, {
    serverApi: {
      version: ServerApiVersion.v1,
      strict: true,
      deprecationErrors: true,
    },
  });

  await client.connect();
  const dbName = process.env.AUTH_DB_NAME || "bibliodrop";
  const db = client.db(dbName);
  console.log(`Connected to MongoDB database: ${dbName}`);

  const [betterAuthMod, mongoAdapterMod, pluginsMod] = await Promise.all([
    import("better-auth"),
    import("better-auth/adapters/mongodb"),
    import("better-auth/plugins"),
  ]);

  const auth = betterAuthMod.betterAuth({
    secret,
    baseURL: process.env.BETTER_AUTH_URL || "http://localhost:3000",
    emailAndPassword: { enabled: true },
    database: mongoAdapterMod.mongodbAdapter(db, { client }),
    user: {
      additionalFields: {
        role: { type: "string", defaultValue: "user", input: false },
      },
    },
    plugins: [pluginsMod.admin(), pluginsMod.bearer()],
  });

  const userCollection = db.collection("user");
  const bookCollection = db.collection("book");
  const deliveryCollection = db.collection("delivery");
  const paymentCollection = db.collection("payment");
  const reviewCollection = db.collection("review");
  const wishlistCollection = db.collection("wishlist");

  // 1. Seed Users (Admin, Librarians, Reader)
  const adminUser = await ensureBetterAuthUser(auth, userCollection, {
    name: "BiblioDrop Master Admin",
    email: "admin@gmail.com",
    password: ADMIN_PASS,
    role: "admin",
    image: "https://images.unsplash.com/photo-1472099645785-5658abf4ff4e?auto=format&fit=crop&w=300&q=80",
  });

  const librarian1 = await ensureBetterAuthUser(auth, userCollection, {
    name: "Eleanor Vance",
    email: "eleanor.library@gmail.com",
    password: ADMIN_PASS,
    role: "librarian",
    libraryName: "Beacon Hill Community Library",
    image: "https://images.unsplash.com/photo-1544005313-94ddf0286df2?auto=format&fit=crop&w=300&q=80",
  });

  const librarian2 = await ensureBetterAuthUser(auth, userCollection, {
    name: "Marcus Thorne",
    email: "marcus.books@gmail.com",
    password: ADMIN_PASS,
    role: "librarian",
    libraryName: "Metropolis Central Archives",
    image: "https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?auto=format&fit=crop&w=300&q=80",
  });

  const readerUser = await ensureBetterAuthUser(auth, userCollection, {
    name: "Sophia Reader",
    email: "reader@bibliodrop.com",
    password: READER_PASS,
    role: "user",
    image: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=300&q=80",
  });

  console.log("Seeded users:", {
    admin: adminUser?.email,
    librarian1: librarian1?.email,
    librarian2: librarian2?.email,
    reader: readerUser?.email,
  });

  // 2. Seed Books (Idempotent upsert by title + librarianEmail)
  const now = new Date();
  const sampleBooks = [
    {
      title: "The Midnight Library",
      author: "Matt Haig",
      category: "Fiction",
      genre: "Fiction",
      deliveryFee: 3.99,
      price: 3.99,
      status: "Published",
      availability: "Available",
      coverImage: "https://images.unsplash.com/photo-1544947950-fa07a98d237f?auto=format&fit=crop&w=600&q=80",
      description: "Between life and death there is a library, and within that library, the shelves go on forever. Every book provides a chance to try another life you could have lived.",
      shortDescription: "A dazzling novel about all the choices that go into a life well lived.",
      librarian: librarian1,
      requestCount: 14,
      rating: 4.8,
    },
    {
      title: "Dune",
      author: "Frank Herbert",
      category: "Sci-Fi",
      genre: "Sci-Fi",
      deliveryFee: 4.99,
      price: 4.99,
      status: "Published",
      availability: "Available",
      coverImage: "https://images.unsplash.com/photo-1532012197267-da84d127e765?auto=format&fit=crop&w=600&q=80",
      description: "Set on the desert planet Arrakis, Dune is the story of the boy Paul Atreides, heir to a noble family tasked with ruling an inhospitable world.",
      shortDescription: "The timeless science fiction epic of Arrakis and Paul Atreides.",
      librarian: librarian1,
      requestCount: 22,
      rating: 4.9,
    },
    {
      title: "Sapiens: A Brief History of Humankind",
      author: "Yuval Noah Harari",
      category: "History",
      genre: "History",
      deliveryFee: 4.49,
      price: 4.49,
      status: "Published",
      availability: "Available",
      coverImage: "https://images.unsplash.com/photo-1495446815901-a7297e633e8d?auto=format&fit=crop&w=600&q=80",
      description: "From a renowned historian comes a groundbreaking narrative of humanity's creation and evolution that explores how biology and history have defined us.",
      shortDescription: "A sweeping exploration of the history of our species.",
      librarian: librarian2,
      requestCount: 18,
      rating: 4.7,
    },
    {
      title: "Atomic Habits",
      author: "James Clear",
      category: "Self-Help",
      genre: "Self-Help",
      deliveryFee: 3.49,
      price: 3.49,
      status: "Published",
      availability: "Available",
      coverImage: "https://images.unsplash.com/photo-1512820790803-83ca734da794?auto=format&fit=crop&w=600&q=80",
      description: "An easy and proven way to build good habits and break bad ones through tiny, compounding daily improvements.",
      shortDescription: "Tiny changes, remarkable results.",
      librarian: librarian2,
      requestCount: 31,
      rating: 4.9,
    },
    {
      title: "Introduction to Algorithms",
      author: "Thomas H. Cormen",
      category: "Academic",
      genre: "Academic",
      deliveryFee: 5.99,
      price: 5.99,
      status: "Published",
      availability: "Available",
      coverImage: "https://images.unsplash.com/photo-1516979187457-637abb4f9353?auto=format&fit=crop&w=600&q=80",
      description: "Comprehensive reference covering data structures, graph algorithms, dynamic programming, and computational complexity.",
      shortDescription: "Essential computer science and algorithms textbook.",
      librarian: librarian1,
      requestCount: 11,
      rating: 4.6,
    },
    {
      title: "The Silent Patient",
      author: "Alex Michaelides",
      category: "Mystery",
      genre: "Mystery",
      deliveryFee: 3.99,
      price: 3.99,
      status: "Published",
      availability: "Available",
      coverImage: "https://images.unsplash.com/photo-1543002588-bfa74002ed7e?auto=format&fit=crop&w=600&q=80",
      description: "A shocking psychological thriller of a woman's act of violence against her husband—and of the therapist obsessed with uncovering her motive.",
      shortDescription: "A gripping psychological mystery thriller.",
      librarian: librarian2,
      requestCount: 16,
      rating: 4.5,
    },
    {
      title: "The Name of the Wind",
      author: "Patrick Rothfuss",
      category: "Fantasy",
      genre: "Fantasy",
      deliveryFee: 4.5,
      price: 4.5,
      status: "Published",
      availability: "Checked Out",
      coverImage: "https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?auto=format&fit=crop&w=600&q=80",
      description: "The riveting first-person narrative of Kvothe, a young man who grows to be one of the most notorious magicians his world has ever seen.",
      shortDescription: "Day One of The Kingkiller Chronicle.",
      librarian: librarian1,
      requestCount: 9,
      rating: 4.8,
    },
    {
      title: "Thinking, Fast and Slow",
      author: "Daniel Kahneman",
      category: "Non-Fiction",
      genre: "Non-Fiction",
      deliveryFee: 4.25,
      price: 4.25,
      status: "Published",
      availability: "Available",
      coverImage: "https://images.unsplash.com/photo-1456513080510-7bf3a84b82f8?auto=format&fit=crop&w=600&q=80",
      description: "Nobel laureate Daniel Kahneman takes us on a groundbreaking tour of the mind and explains the two systems that drive the way we think.",
      shortDescription: "Behavioral economics and cognitive psychology classic.",
      librarian: librarian2,
      requestCount: 12,
      rating: 4.7,
    },
    {
      title: "Project Hail Mary",
      author: "Andy Weir",
      category: "Sci-Fi",
      genre: "Sci-Fi",
      deliveryFee: 4.99,
      price: 4.99,
      status: "Pending Approval",
      availability: "Available",
      coverImage: "https://images.unsplash.com/photo-1481627834876-b7833e8f5570?auto=format&fit=crop&w=600&q=80",
      description: "Ryland Grace is the sole survivor on a desperate, last-chance mission—and if he fails, humanity and the earth itself will perish.",
      shortDescription: "An interstellar survival adventure awaiting admin approval.",
      librarian: librarian1,
      requestCount: 0,
      rating: 0,
    },
  ];

  const bookMap = {};
  for (const item of sampleBooks) {
    const lib = item.librarian;
    const libIdStr = lib._id.toString();
    const existingBook = await bookCollection.findOne({
      title: item.title,
      librarianEmail: lib.email,
    });

    if (!existingBook) {
      const doc = {
        title: item.title,
        author: item.author,
        description: item.description,
        shortDescription: item.shortDescription,
        deliveryFee: item.deliveryFee,
        price: item.price,
        category: item.category,
        genre: item.genre,
        coverImage: item.coverImage,
        status: item.status,
        availability: item.availability,
        librarianId: libIdStr,
        writerId: libIdStr,
        librarianName: lib.name,
        librarianEmail: lib.email,
        libraryName: lib.libraryName || "Community Library",
        requestCount: item.requestCount,
        rating: item.rating,
        createdAt: now,
        updatedAt: now,
      };
      const res = await bookCollection.insertOne(doc);
      bookMap[item.title] = { ...doc, _id: res.insertedId };
    } else {
      bookMap[item.title] = existingBook;
    }
  }
  console.log(`Seeded/verified ${Object.keys(bookMap).length} books.`);

  // 3. Seed Verified Payments & Deliveries (Idempotent by stripeSessionId)
  const seedOrders = [
    {
      stripeSessionId: "cs_seed_bibliodrop_001",
      paymentIntentId: "pi_seed_bibliodrop_001",
      book: bookMap["The Midnight Library"],
      status: "Delivered",
      daysAgo: 18,
    },
    {
      stripeSessionId: "cs_seed_bibliodrop_002",
      paymentIntentId: "pi_seed_bibliodrop_002",
      book: bookMap["Dune"],
      status: "Delivered",
      daysAgo: 9,
    },
    {
      stripeSessionId: "cs_seed_bibliodrop_003",
      paymentIntentId: "pi_seed_bibliodrop_003",
      book: bookMap["The Name of the Wind"],
      status: "Dispatched",
      daysAgo: 2,
    },
  ];

  for (const order of seedOrders) {
    if (!order.book) continue;
    const paidAt = new Date(now.getTime() - order.daysAgo * 24 * 60 * 60 * 1000);
    const fee = Number(order.book.deliveryFee || order.book.price || 3.99);
    const amountCents = Math.round(fee * 100);

    const existingPay = await paymentCollection.findOne({ stripeSessionId: order.stripeSessionId });
    let paymentId;
    if (!existingPay) {
      const payRes = await paymentCollection.insertOne({
        userId: readerUser._id.toString(),
        userEmail: readerUser.email,
        userName: readerUser.name,
        bookId: order.book._id.toString(),
        bookTitle: order.book.title,
        librarianId: order.book.librarianId,
        librarianEmail: order.book.librarianEmail,
        amount: fee,
        amountCents,
        currency: "usd",
        deliveryAddress: "221B Baker Street, Apt 4B",
        deliveryPhone: "+1 (555) 234-5678",
        deliveryNotes: "Leave at front desk",
        status: "paid",
        stripeSessionId: order.stripeSessionId,
        paymentIntentId: order.paymentIntentId,
        paidAt,
        createdAt: paidAt,
        updatedAt: paidAt,
      });
      paymentId = payRes.insertedId.toString();
    } else {
      paymentId = existingPay._id.toString();
    }

    const existingDelivery = await deliveryCollection.findOne({ stripeSessionId: order.stripeSessionId });
    if (!existingDelivery) {
      await deliveryCollection.insertOne({
        userId: readerUser._id.toString(),
        userEmail: readerUser.email,
        userName: readerUser.name,
        bookId: order.book._id.toString(),
        bookTitle: order.book.title,
        librarianId: order.book.librarianId,
        librarianEmail: order.book.librarianEmail,
        deliveryFee: fee,
        amount: fee,
        paymentId,
        stripeSessionId: order.stripeSessionId,
        paymentIntentId: order.paymentIntentId,
        transactionId: order.paymentIntentId,
        paymentStatus: "paid",
        deliveryAddress: "221B Baker Street, Apt 4B",
        deliveryPhone: "+1 (555) 234-5678",
        deliveryNotes: "Leave at front desk",
        status: order.status,
        requestDate: paidAt,
        ...(order.status === "Dispatched" || order.status === "Delivered" ? { dispatchedDate: paidAt } : {}),
        ...(order.status === "Delivered" ? { deliveredDate: paidAt } : {}),
        createdAt: paidAt,
        updatedAt: paidAt,
      });
    }
  }

  // Update completedDeliveries count for seeded librarians
  await userCollection.updateOne(
    { _id: librarian1._id },
    { $max: { completedDeliveries: 2 } }
  );

  // 4. Seed Verified Review for Delivered Book
  const reviewedBook = bookMap["The Midnight Library"];
  if (reviewedBook) {
    const existingReview = await reviewCollection.findOne({
      bookId: reviewedBook._id.toString(),
      userId: readerUser._id.toString(),
    });
    if (!existingReview) {
      await reviewCollection.insertOne({
        bookId: reviewedBook._id.toString(),
        userId: readerUser._id.toString(),
        userEmail: readerUser.email,
        userName: readerUser.name,
        userAvatar: readerUser.image,
        rating: 5,
        comment: "Arrived promptly in great condition! A deeply moving read.",
        verifiedDelivery: true,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  // 5. Seed Wishlist Item
  const wishBook = bookMap["Atomic Habits"];
  if (wishBook) {
    const existingWish = await wishlistCollection.findOne({
      userId: readerUser._id.toString(),
      bookId: wishBook._id.toString(),
    });
    if (!existingWish) {
      await wishlistCollection.insertOne({
        userId: readerUser._id.toString(),
        bookId: wishBook._id.toString(),
        createdAt: now,
      });
    }
  }

  console.log("Database seed completed successfully!");
  await client.close();
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
