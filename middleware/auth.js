const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");

let authInstance = null;
let fromNodeHeadersFn = null;
let authInitPromise = null;
let warnedMissingBetterAuthSecret = false;

/**
 * Lazily initialize the official Better Auth instance backed by MongoDB.
 * Uses BETTER_AUTH_SECRET from environment variables without any hardcoded fallback.
 */
async function getBetterAuth({ db, client }) {
  if (authInstance && fromNodeHeadersFn) {
    return { auth: authInstance, fromNodeHeaders: fromNodeHeadersFn };
  }

  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    if (!warnedMissingBetterAuthSecret) {
      console.warn("BETTER_AUTH_SECRET is not set; Better Auth session verification is disabled.");
      warnedMissingBetterAuthSecret = true;
    }
    return { auth: null, fromNodeHeaders: null };
  }

  if (!authInitPromise) {
    authInitPromise = (async () => {
      const [betterAuthMod, mongoAdapterMod, pluginsMod, nodeMod] = await Promise.all([
        import("better-auth"),
        import("better-auth/adapters/mongodb"),
        import("better-auth/plugins"),
        import("better-auth/node"),
      ]);

      const baseURL = process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || "http://localhost:3000";

      authInstance = betterAuthMod.betterAuth({
        secret,
        baseURL,
        emailAndPassword: {
          enabled: true,
        },
        database: mongoAdapterMod.mongodbAdapter(db, { client }),
        user: {
          additionalFields: {
            role: {
              type: "string",
              defaultValue: "user",
              input: false,
            },
          },
        },
        plugins: [
          pluginsMod.admin(),
          pluginsMod.bearer(),
        ],
      });

      fromNodeHeadersFn = nodeMod.fromNodeHeaders;
      return { auth: authInstance, fromNodeHeaders: fromNodeHeadersFn };
    })();
  }

  try {
    return await authInitPromise;
  } catch (err) {
    authInitPromise = null;
    throw err;
  }
}

function resetAuthInstanceForTests() {
  authInstance = null;
  fromNodeHeadersFn = null;
  authInitPromise = null;
  warnedMissingBetterAuthSecret = false;
}

function sanitizeUser(user, { includePrivate = false } = {}) {
  if (!user) return null;
  const base = {
    _id: user._id,
    name: user.name || "Reader",
    role: user.role || "user",
    image: user.image || null,
  };

  if (!includePrivate) {
    return base;
  }

  return {
    ...base,
    email: user.email,
    libraryName: user.libraryName || null,
    banned: Boolean(user.banned),
    completedDeliveries: user.completedDeliveries || 0,
    rating: user.rating || 0,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function extractBearerToken(req) {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  return null;
}

function looksLikeJwt(token) {
  return typeof token === "string" && token.split(".").length === 3;
}

async function resolveUserFromDb(userCollection, { userId, email }) {
  if (!userCollection) return null;

  if (userId) {
    const idStr = String(userId);
    if (ObjectId.isValid(idStr)) {
      const byObjectId = await userCollection.findOne({ _id: new ObjectId(idStr) });
      if (byObjectId) return byObjectId;
    }
    const byStringId = await userCollection.findOne({ _id: idStr });
    if (byStringId) return byStringId;
  }

  if (email && typeof email === "string") {
    return await userCollection.findOne({ email: email.toLowerCase().trim() });
  }

  return null;
}

/**
 * Factory creating reusable authentication and authorization middlewares.
 * Supports dependency injection for testing and standard runtime DB refs.
 */
function createAuthMiddlewares(getDeps) {
  async function authenticateRequest(req) {
    const { db, client, userCollection, customAuth } = getDeps();
    if (!userCollection) {
      return { errorStatus: 500, errorMessage: "Database not initialized" };
    }

    // 1. Official Better Auth session verification (cookies & Bearer session tokens)
    const hasCookieOrAuth = Boolean(req.headers?.cookie || req.headers?.authorization);
    if (hasCookieOrAuth) {
      try {
        const resolved = customAuth
          ? { auth: customAuth, fromNodeHeaders: (h) => new Headers(Object.entries(h || {}).filter(([, v]) => typeof v === "string")) }
          : await getBetterAuth({ db, client });

        if (resolved.auth && resolved.fromNodeHeaders) {
          const headers = resolved.fromNodeHeaders(req.headers);
          const sessionResult = await resolved.auth.api.getSession({ headers });

          if (sessionResult?.session && sessionResult?.user) {
            const dbUser = await resolveUserFromDb(userCollection, {
              userId: sessionResult.user.id || sessionResult.session.userId,
              email: sessionResult.user.email,
            });

            if (!dbUser) {
              return { errorStatus: 401, errorMessage: "Unauthorized: user account not found" };
            }
            if (dbUser.banned) {
              return { errorStatus: 403, errorMessage: "Forbidden: account is suspended" };
            }

            return { user: dbUser, authSession: sessionResult.session, authMethod: "better-auth" };
          }
        }
      } catch (err) {
        // Continue to JWT verification if Better Auth session verification did not match
      }
    }

    // 2. Proper JWT verification (only when JWT_SECRET is explicitly configured)
    const jwtSecret = process.env.JWT_SECRET;
    const candidateJwt = req.cookies?.token || extractBearerToken(req);

    if (jwtSecret && candidateJwt && looksLikeJwt(candidateJwt)) {
      try {
        const decoded = jwt.verify(candidateJwt, jwtSecret, { algorithms: ["HS256"] });
        const dbUser = await resolveUserFromDb(userCollection, {
          userId: decoded?.userId || decoded?.sub,
          email: decoded?.email,
        });

        if (!dbUser) {
          return { errorStatus: 401, errorMessage: "Unauthorized: user account not found" };
        }
        if (dbUser.banned) {
          return { errorStatus: 403, errorMessage: "Forbidden: account is suspended" };
        }

        return { user: dbUser, authSession: null, authMethod: "jwt" };
      } catch (err) {
        return { errorStatus: 401, errorMessage: "Unauthorized: invalid or expired token" };
      }
    }

    return { errorStatus: 401, errorMessage: "Unauthorized access: valid session or token required" };
  }

  const verifyToken = async (req, res, next) => {
    try {
      const result = await authenticateRequest(req);
      if (result.user) {
        req.user = result.user;
        req.authSession = result.authSession || null;
        req.authMethod = result.authMethod;
        return next();
      }
      return res.status(result.errorStatus || 401).send({ message: result.errorMessage || "Unauthorized access" });
    } catch (error) {
      return res.status(401).send({ message: "Unauthorized access" });
    }
  };

  const optionalAuth = async (req, res, next) => {
    try {
      const hasCredentials = Boolean(req.headers?.cookie || req.headers?.authorization || req.cookies?.token);
      if (hasCredentials) {
        const result = await authenticateRequest(req);
        if (result.user) {
          req.user = result.user;
          req.authSession = result.authSession || null;
          req.authMethod = result.authMethod;
        }
      }
    } catch {
      // Optional auth ignores invalid credentials and treats request as anonymous
    }
    return next();
  };

  const verifyAdmin = (req, res, next) => {
    const role = (req.user?.role || "").toLowerCase();
    if (role !== "admin") {
      return res.status(403).send({ message: "Forbidden access: admin role required" });
    }
    return next();
  };

  const verifyLibrarian = (req, res, next) => {
    const role = (req.user?.role || "").toLowerCase();
    if (role !== "librarian" && role !== "admin" && role !== "writer") {
      return res.status(403).send({ message: "Forbidden access: librarian role required" });
    }
    return next();
  };

  return {
    authenticateRequest,
    verifyToken,
    optionalAuth,
    verifyAdmin,
    verifyLibrarian,
  };
}

module.exports = {
  createAuthMiddlewares,
  getBetterAuth,
  resetAuthInstanceForTests,
  sanitizeUser,
  resolveUserFromDb,
};
