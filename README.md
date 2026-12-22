# BiblioDrop Backend API Server

> **BiblioDrop – Online Book Delivery Management System**  
> REST API built with Node.js, Express.js, MongoDB, JWT & Cookie Authentication, and Stripe payment processing.

---

## 🚀 Overview

BiblioDrop API handles role-based access for readers, librarians, and admins, managing the end-to-end book delivery lifecycle:
- Book inventory management with pending approval queue
- Doorstep book delivery tracking (`Pending` → `Dispatched` → `Delivered`)
- Stripe Checkout integration for delivery fees
- Challenge-grade Verified Review System (only verified readers with "Delivered" orders can leave reviews)
- Admin analytics and book queue approval

---

## 🛠️ Tech Stack & Dependencies

- **Runtime**: Node.js
- **Framework**: Express.js 5
- **Database**: MongoDB (Atlas)
- **Auth**: JWT & Better-Auth session cookie validation
- **Payment**: Stripe API
- **Utilities**: CORS, Cookie-Parser, Dotenv

---

## 🔑 Environment Variables

```env
PORT=8000
MONGODB_URI=mongodb+srv://<username>:<password>@cluster.mongodb.net/?appName=Cluster0
AUTH_DB_NAME=ink-sphere
JWT_SECRET=your_jwt_secret_key
STRIPE_SECRET_KEY=sk_test_...
CLIENT_URL=http://localhost:3000
```

---

## 📡 API Endpoints

### 👥 Users
- `POST /api/users` — Save / sync user on registration
- `GET /api/users/:email` — Get user profile by email
- `GET /api/users` — Get all users (Admin only)
- `PATCH /api/users/role/:id` — Update role: `admin`, `librarian`, `user` (Admin only)
- `PATCH /api/users/:id/ban` — Ban/unban user (Admin only)
- `DELETE /api/users/:id` — Delete user (Admin only)

### 📚 Books
- `GET /api/books` — Browse books with server-side pagination, search, category & fee filtering
- `GET /api/books/featured` — Latest 6 published books
- `GET /api/books/:id` — Single book details
- `POST /api/books` — Add book (Librarian/Admin; initial status strictly `Pending Approval`)
- `PUT /api/books/:id` — Edit book (Owner or Admin)
- `PATCH /api/books/:id/toggle-publish` — Toggle `Published` ↔ `Unpublished`
- `DELETE /api/books/:id` — Delete book (Owner or Admin)

### 🛡️ Admin
- `GET /api/admin/pending-books` — Approval queue for books with `Pending Approval`
- `PATCH /api/admin/books/:id/approve` — Approve & publish book
- `GET /api/dashboard/admin-overview` — Total users, books, deliveries, revenue, and category pie chart
- `GET /api/admin/transactions` — All delivery fee transactions

### 🚚 Deliveries
- `POST /api/deliveries` — Create doorstep delivery request (status: `Pending`)
- `GET /api/deliveries/user` — User's delivery history
- `GET /api/deliveries/librarian` — Deliveries assigned to librarian
- `PATCH /api/deliveries/:id/status` — Update status: `Pending` → `Dispatched` → `Delivered`

### ⭐ Verified Reviews (Challenge Requirement)
- `GET /api/reviews/book/:bookId` — All reviews for a book
- `GET /api/reviews/can-review/:bookId` — Verifies if user has a `Delivered` order for this book
- `POST /api/reviews` — Post review (strictly verifies `Delivered` status in DB first)
- `GET /api/reviews/user` — User's submitted reviews
- `PUT /api/reviews/:id` — Edit review
- `DELETE /api/reviews/:id` — Delete review

---

## 🏃 Running Locally

```bash
npm install
npm start
```
Server will run on `http://localhost:8000`.
