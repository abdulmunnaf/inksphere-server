const { ObjectId } = require("mongodb");

const VALID_BOOK_STATUSES = ["Pending Approval", "Published", "Unpublished"];
const VALID_BOOK_AVAILABILITIES = ["Available", "Checked Out", "Unavailable"];
const VALID_USER_ROLES = ["user", "reader", "librarian", "writer", "admin"];
const VALID_DELIVERY_STATUSES = ["Pending", "Dispatched", "Delivered", "Returned"];

const ALLOWED_DELIVERY_TRANSITIONS = {
  Pending: ["Dispatched"],
  Dispatched: ["Delivered"],
  Delivered: ["Returned"],
  Returned: [],
};

function isValidObjectId(id) {
  return typeof id === "string" && ObjectId.isValid(id) && new ObjectId(id).toString() === id;
}

function toObjectId(id) {
  if (!isValidObjectId(id)) return null;
  return new ObjectId(id);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isValidEmail(email) {
  if (typeof email !== "string") return false;
  const trimmed = email.trim();
  return trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function isValidHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function canTransitionDelivery(currentStatus, nextStatus) {
  const allowed = ALLOWED_DELIVERY_TRANSITIONS[currentStatus];
  if (!Array.isArray(allowed)) return false;
  return allowed.includes(nextStatus);
}

function validateBookPayload(body, { isUpdate = false } = {}) {
  const errors = [];
  const data = {};

  if (!body || typeof body !== "object") {
    return { errors: ["Request body must be a JSON object"], data };
  }

  if (!isUpdate || body.title !== undefined) {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title || title.length < 2 || title.length > 200) {
      errors.push("Title must be a string between 2 and 200 characters");
    } else {
      data.title = title;
    }
  }

  if (body.author !== undefined) {
    if (typeof body.author !== "string" || body.author.trim().length > 150) {
      errors.push("Author must be a string of at most 150 characters");
    } else if (body.author.trim()) {
      data.author = body.author.trim();
    }
  }

  const rawDescription = body.description !== undefined ? body.description : body.shortDescription;
  if (!isUpdate || rawDescription !== undefined) {
    const description = typeof rawDescription === "string" ? rawDescription.trim() : "";
    if (!description || description.length < 10 || description.length > 5000) {
      errors.push("Description must be a string between 10 and 5000 characters");
    } else {
      data.description = description;
      data.shortDescription = description;
    }
  }

  const rawFee = body.deliveryFee !== undefined ? body.deliveryFee : body.price;
  if (rawFee !== undefined) {
    const parsedFee = Number(rawFee);
    if (!Number.isFinite(parsedFee) || parsedFee <= 0 || parsedFee > 500) {
      errors.push("Delivery fee must be a positive number up to 500");
    } else {
      const normalizedFee = Math.round(parsedFee * 100) / 100;
      data.deliveryFee = normalizedFee;
      data.price = normalizedFee;
    }
  } else if (!isUpdate) {
    data.deliveryFee = 3.99;
    data.price = 3.99;
  }

  const rawCategory = body.category !== undefined ? body.category : body.genre;
  if (rawCategory !== undefined) {
    const category = typeof rawCategory === "string" ? rawCategory.trim() : "";
    if (!category || category.length > 80) {
      errors.push("Category must be a non-empty string of at most 80 characters");
    } else {
      data.category = category;
      data.genre = category;
    }
  } else if (!isUpdate) {
    data.category = "Fiction";
    data.genre = "Fiction";
  }

  if (body.coverImage !== undefined && body.coverImage !== "") {
    if (!isValidHttpUrl(body.coverImage)) {
      errors.push("Cover image must be a valid http or https URL");
    } else {
      data.coverImage = body.coverImage.trim();
    }
  }

  if (body.libraryName !== undefined) {
    if (typeof body.libraryName !== "string" || body.libraryName.trim().length > 150) {
      errors.push("Library name must be a string of at most 150 characters");
    } else if (body.libraryName.trim()) {
      data.libraryName = body.libraryName.trim();
    }
  }

  if (isUpdate && body.availability !== undefined) {
    if (!VALID_BOOK_AVAILABILITIES.includes(body.availability)) {
      errors.push(`Availability must be one of: ${VALID_BOOK_AVAILABILITIES.join(", ")}`);
    } else {
      data.availability = body.availability;
    }
  }

  return { errors, data };
}

function validateReviewPayload(body, { isUpdate = false } = {}) {
  const errors = [];
  const data = {};

  if (!body || typeof body !== "object") {
    return { errors: ["Request body must be a JSON object"], data };
  }

  if (!isUpdate || body.rating !== undefined) {
    const numRating = Number(body.rating);
    if (!Number.isInteger(numRating) || numRating < 1 || numRating > 5) {
      errors.push("Rating must be an integer between 1 and 5");
    } else {
      data.rating = numRating;
    }
  }

  if (!isUpdate || body.comment !== undefined) {
    if (typeof body.comment !== "string") {
      errors.push("Comment must be a string");
    } else {
      const trimmed = body.comment.trim();
      if (trimmed.length < 3 || trimmed.length > 2000) {
        errors.push("Comment must be between 3 and 2000 characters");
      } else {
        data.comment = trimmed;
      }
    }
  }

  return { errors, data };
}

function validateDeliveryAddressInput(body) {
  const errors = [];
  const address = typeof body?.deliveryAddress === "string" ? body.deliveryAddress.trim() : "";
  const phone = typeof body?.deliveryPhone === "string" ? body.deliveryPhone.trim() : "";
  const notes = typeof body?.deliveryNotes === "string" ? body.deliveryNotes.trim() : "";

  if (address.length > 300) {
    errors.push("Delivery address must be at most 300 characters");
  }
  if (phone.length > 40) {
    errors.push("Delivery phone must be at most 40 characters");
  }
  if (notes.length > 500) {
    errors.push("Delivery notes must be at most 500 characters");
  }

  return {
    errors,
    deliveryAddress: address || "Standard Doorstep Delivery",
    deliveryPhone: phone || "N/A",
    deliveryNotes: notes,
  };
}

module.exports = {
  VALID_BOOK_STATUSES,
  VALID_BOOK_AVAILABILITIES,
  VALID_USER_ROLES,
  VALID_DELIVERY_STATUSES,
  ALLOWED_DELIVERY_TRANSITIONS,
  isValidObjectId,
  toObjectId,
  escapeRegex,
  isValidEmail,
  isValidHttpUrl,
  canTransitionDelivery,
  validateBookPayload,
  validateReviewPayload,
  validateDeliveryAddressInput,
};
