# DineFlowSAAS

QR-based restaurant ordering. Every table gets its own QR code. Guests scan it to see the menu on their phone, order, track their food live, call a waiter, get the Wi-Fi password, pay and leave a review. The kitchen works from a live display, and the owner runs everything from one dashboard.

## Features

**Guests (phone, no app or login needed)**
- Scan the table's QR code to open the digital menu: categories, search, veg-only filter, dish ratings, sold-out and "only N left" labels
- Cart, then a confirm step with cooking instructions, then the order goes straight to the kitchen
- Live order tracking: Sent → Accepted → Cooking → Ready → Served, with an estimated wait
- One-tap **Call waiter**, **Water** and **Wi-Fi** (shows the password with a copy button)
- Itemised bill with tax and service charge. Pay **online (UPI)**, **cash at the table** or **at the counter**
- After paying: rate the visit and each dish

**Kitchen display** (`/kitchen`, PIN login)
- New / Cooking / Ready columns, order timers that turn amber and then red, a chime on new orders
- Waiter calls and bill requests appear as alerts at the top

**Waiter app** (`/waiter`, PIN login, made for phones)
- **Tasks:** food ready to serve with a big "Serve to Table X", table calls (waiter, water, bill) and cash bills to collect. Each comes with a chime and vibration
- **Tables:** live map of every table: free or seated, bill so far, food ready, calls, bill requested
- Open a table to see its orders and bill, **take an order** for guests who don't use the QR menu, or **collect cash and close the bill**
- Waiters can only mark food as served. Cooking steps and cancelling stay with the kitchen and admin, and UPI and counter payments are confirmed by the admin

**Owner / admin dashboard** (`/admin`, password login)
- Live: today's revenue and orders, occupied tables, payments to confirm, calls from tables, orders in progress, top dishes, low stock
- Orders: every order with filters. **Cancel** keeps it on record but takes it off the bill; **Delete** removes it completely. Unserved items go back into stock, and the kitchen and the guest's phone update live. Orders on a paid bill are locked
- Menu & stock: add, edit and delete dishes and categories, **upload dish photos** (shrunk in the browser before upload), set stock (items go "Sold out" at 0), hide or show dishes
- Tables & QR: add tables, download or print all QR codes, issue a new code for a table (the old one stops working)
- Bills history, reviews (per visit and per dish), and settings (name, tax %, service charge %, Wi-Fi, UPI ID, QR address, password and PIN)

## Run it

Requires Node.js 22.13 or newer. Storage uses Node's built-in SQLite, so there is nothing native to compile.

```bash
npm install
npm start
```

The server prints its addresses:

```
Admin dashboard : http://localhost:3000/admin
Kitchen display : http://localhost:3000/kitchen
Waiter app      : http://localhost:3000/waiter
On your Wi-Fi   : http://192.168.x.x:3000   (QR codes point here)
```

On first run it seeds a sample menu and 8 tables. The admin password is `admin123`, the kitchen PIN is `1234` and the waiter PIN is `5678`. **Change them in Admin → Settings.** You can also set them before the first run with `ADMIN_PASSWORD`, `KITCHEN_PIN` and `WAITER_PIN`.

To try it from a phone, connect the phone to the same Wi-Fi as the computer and scan a code from **Admin → Tables & QR**.

### Configuration

| Env var | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `data/dineflow.db` | SQLite file (`:memory:` for throwaway) |
| `PUBLIC_URL` | LAN address | Address printed in QR codes. Admin → Settings → Public URL overrides it |
| `UPLOAD_DIR` | `data/uploads` | Where uploaded dish photos are stored |
| `ADMIN_PASSWORD` / `KITCHEN_PIN` / `WAITER_PIN` | `admin123` / `1234` / `5678` | Used only when they are first created |

## How payment works

- **Online (UPI):** set your UPI ID in Settings. The guest taps *Open UPI app*, which opens a `upi://pay` link with the exact amount, pays, then taps *I've paid* (they can add the UTR). The bill shows up under *Payments to confirm*. Check the credit in your UPI app and press **Mark paid**.
- **Cash:** the waiter is alerted, collects the cash at the table and taps **Cash collected** in the waiter app. The admin can also press **Mark paid**.
- **Counter:** the admin is alerted and presses **Mark paid** after taking the payment.

Marking a bill paid closes the table: the next guests start a fresh bill, and the guest's phone switches to the review screen.

## Tests

```bash
npm test
```

The tests run the full flow end to end against a real server with an in-memory database: QR per table, order, kitchen status changes pushed over websockets, waiter call, bill and tax, payment, review, stock limits and restore on cancel, input validation and QR rotation.

## Project layout

```
server/
  index.js     HTTP server, static pages, LAN address for QR codes
  routes.js    REST API: /api/t/:token (guest), /api/staff, /api/floor (waiter), /api/admin, /api/auth
  services.js  Orders, stock, bills, payments, requests, reviews, stats
  realtime.js  Socket.IO rooms: table:<id>, kitchen, floor, admin, customers
  db.js        Schema, settings and first-run seed
  auth.js      scrypt password hashing and signed staff tokens
public/
  table.html   Guest app (opened from the QR code)
  kitchen.html Kitchen display
  admin.html   Owner dashboard
  waiter.html  Waiter app
test/          End-to-end tests (node:test)
```

## Limitations and next steps

- Single restaurant per deployment. Multi-tenant SaaS (sign-up, one restaurant per account, subdomains) is the next step.
- UPI payments are confirmed by staff. A payment gateway (for example Razorpay) could confirm them automatically.
- The table QR code is the guest's only key. Anyone who saved the link could order for that table until it is settled. The kitchen's Accept/Reject step and **New code** cover this. A per-visit PIN would close it fully.
