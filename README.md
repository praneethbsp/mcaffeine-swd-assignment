# Shopify Technical Assignment — Theme Section, Product API & Centralized Master Logs

A three-part Shopify engineering implementation built with **Shopify Liquid**, **Node.js (Express)**, and the **Shopify Admin GraphQL API (`2026-10`)**.

## Repository Structure

```text
mcaffeine-swd-assignment/
├── backend/
│   ├── src/
│   │   ├── server.js            # Express REST API, GraphQL CRUD & Master Audit Logs service
│   │   ├── shopifyClient.js     # OAuth 2.0 Client Credentials token cache & GraphQL retry client
│   │   └── activity-logs.json   # Runtime JSON store for normalized audit events (gitignored)
│   ├── .env.example             # Environment variable template
│   └── package.json
├── shopify-theme/
│   └── sections/
│       └── multipurpose-listing.liquid  # Reusable 4-content-type responsive listing section
├── screenshots/                 # Verification screenshots (Theme Editor & Master Audit Logs)
├── .gitignore
└── README.md
```

---

## Part 1: Reusable Multipurpose Listing Section (`shopify-theme/sections/multipurpose-listing.liquid`)

### Key Features
* **4 Dynamic Content Types**: Switchable directly in the Shopify Theme Editor between **Products**, **Collections**, **Blog articles**, and **Pages** via Liquid `{% case %}` rendering.
* **Merchant Customization (`{% schema %}`)**: Configurable heading, subheading, maximum items, desktop columns, mobile card width, spacing, background/text colors, CTA link, and horizontal slider/arrow toggles.
* **Multi-Instance Safety & Performance**: Scoped CSS (`#MultipurposeListing-{{ section.id }}`) and an isolated vanilla JavaScript IIFE ensure multiple instances on the same page operate independently without global DOM collisions. Images use Liquid `image_url` + `image_tag` with `loading="lazy"`.
* **Shopify Admin & Metafield Integration**:
  * Supports Product (`custom.key_ingredient`) and Collection (`custom.banner_tagline`) metafield definitions bound via Dynamic Sources in the Theme Editor.
  * Can be added to any JSON template (`templates/index.json`, `templates/collection.json`) via the Theme Editor's **Add section** picker.
  * Gracefully handles empty collections, unselected blogs/pages, and missing images with clean fallback states so layout alignment never breaks.

---

## Part 2: Shopify Product & Inventory Management API (`backend/`)

### Required Scopes & API Version
* **Shopify Admin GraphQL API Version**: `2026-10`
* **Required OAuth Scopes**: `read_products`, `write_products`, `read_inventory`, `write_inventory`, `read_locations`

### Setup & Running Locally
1. Install dependencies:
   ```bash
   cd backend
   npm install
   ```
2. Copy `.env.example` to `.env` and populate your Shopify Dev Dashboard app credentials:
   ```bash
   cp .env.example .env
   ```
3. Start the Express server:
   ```bash
   node src/server.js
   ```

### Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Verifies OAuth token exchange and store connectivity. |
| `GET` | `/api/products` | Cursor-paginated product list (`?limit=10&after=<cursor>&status=ACTIVE`). |
| `POST` | `/api/products` | Creates a product (`productCreate`), configures default variant price/SKU (`productVariantsBulkUpdate`), enables inventory tracking (`inventoryItemUpdate`), and sets location stock (`inventorySetQuantities`). |
| `PUT` | `/api/products/:id` | Updates product attributes (`productUpdate`), variant price, and location inventory quantity. |
| `POST` | `/api/webhooks/products-update` | HMAC-SHA256 verified, idempotent webhook receiver for `products/update`. |
| `POST` | `/api/webhooks/collections-update` | HMAC-SHA256 verified, idempotent webhook receiver for `collections/update`. |

### API Design Notes (`2026-10`)
* **Inventory Separation & Location Context**: Shopify models inventory independently from `Product` and `ProductVariant`. Modifying stock requires resolving the variant's `inventoryItem.id` and an active `locationId` before calling `inventorySetQuantities`.
* **2026-10 Mutation Contract**: In Admin GraphQL API `2026-10`, `inventorySetQuantities` enforces `@idempotent(key: $idempotencyKey)` and requires `changeFromQuantity` (set to `null` for unconditional updates) inside `InventoryQuantityInput`.
* **Rate Limiting & Resilience**: `shopifyClient.js` caches OAuth client-credentials tokens with a refresh buffer before expiration and retries `429` / `5xx` and GraphQL `THROTTLED` responses using exponential backoff.

---

## Part 3: Centralized Master Audit Logs (MVP + Production Architecture)

### Live Prototype Endpoints & Dashboard
* **`GET /dashboard`**: Web UI displaying normalized multi-store events converted to **Asia/Kolkata (IST)**, filterable by connected store, category (`products` / `collections`), and search query, with a click-to-inspect JSON detail modal.
* **`GET /api/stores`** & **`GET /api/activities`**: REST endpoints backing the multi-store log viewer.
* **Webhook Security & Idempotency**: Verifies `X-Shopify-Hmac-Sha256` against the raw request body using `crypto.timingSafeEqual` and deduplicates deliveries via `X-Shopify-Webhook-Id` so retries never create duplicate audit records.

### Proposed Production Multi-Store Architecture

```text
[Connected Shopify Stores] ──(HTTPS Webhooks + HMAC)──▶ [API Gateway / Ingestion Service]
[GitHub / CI-CD Pipelines] ──(Deployment Webhooks)─────▶         │ (Verify & Enqueue)
                                                                 ▼
[Master Audit Dashboard] ◀──(REST / SSE APIs)─── [PostgreSQL] ◀── [Queue Worker (BullMQ/SQS)]
                                                      ▲           (Normalize, Deduplicate,
                                                      └──────────  Enrich via Admin Events API)
```

### Platform Limitations & Engineering Trade-offs
1. **Actor Attribution**: Standard Shopify resource webhooks (`products/update`, `collections/update`) do not include the staff member or collaborator ID who triggered the edit. The MVP explicitly labels missing attribution as `"Unknown / not supplied by event source"` rather than guessing. In production, a background worker correlates resource timestamps against Shopify's GraphQL `events` query where permitted.
2. **Before / After Diffs**: Resource webhooks deliver post-change state (`updated_values`) without prior snapshots (`previous_values: null`). Production field-level diffs store prior resource snapshots in PostgreSQL on each ingestion cycle.
3. **Theme & Code Tracking**: Visual Theme Editor edits and Git/CI deployments expose different telemetry; production code auditing combines Shopify `themes/publish` webhooks with GitHub Actions deployment webhooks.
4. **Storage Choice**: The MVP persists normalized events to `activity-logs.json` for zero-dependency portability; production replaces this with **PostgreSQL** (indexed on `(store_id, event_timestamp_utc)` with UTC storage and `Asia/Kolkata` presentation).

## Verification Screenshots

### 1. Multipurpose Listing Section (Shopify Theme Editor)
**Products View:**
![Multipurpose Listing Products](screenshots/theme-products-slider.png)

**Dynamic Content Type Switching (Blog Articles Fallback):**
![Multipurpose Listing Blog Fallback](screenshots/theme-blog-fallback.png)

### 2. Centralized Master Audit Logs Dashboard (IST)
![Master Audit Logs Dashboard](screenshots/audit-logs-dashboard.png)