require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { shopifyGraphQL } = require('./shopifyClient');

const app = express();
const PORT = process.env.PORT || 4000;
const LOG_FILE = path.join(__dirname, 'activity-logs.json');
const DEFAULT_SHOP = `${process.env.SHOPIFY_SHOP}.myshopify.com`;

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

async function readLogs() {
  try {
    const raw = await fs.readFile(LOG_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function writeLogs(logs) {
  await fs.writeFile(LOG_FILE, JSON.stringify(logs, null, 2));
}

function verifyShopifyHmac(req) {
  const hmacHeader = req.get('X-Shopify-Hmac-Sha256') || '';
  const secret = process.env.SHOPIFY_CLIENT_SECRET || '';
  const generatedHash = crypto
    .createHmac('sha256', secret)
    .update(req.rawBody || '')
    .digest('base64');

  return (
    hmacHeader.length > 0 &&
    hmacHeader.length === generatedHash.length &&
    crypto.timingSafeEqual(Buffer.from(hmacHeader), Buffer.from(generatedHash))
  );
}

async function getPrimaryLocationId() {
  const data = await shopifyGraphQL(`
    query GetPrimaryLocation {
      locations(first: 1) {
        nodes {
          id
          name
        }
      }
    }
  `);
  const location = data.locations.nodes[0];
  if (!location) throw new Error('No active Shopify location found for inventory');
  return location.id;
}

async function setVariantInventory(inventoryItemId, locationId, quantity) {
  const mutation = `
    mutation InventorySet($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
      inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
        inventoryAdjustmentGroup {
          reason
        }
        userErrors {
          field
          message
        }
      }
    }
  `;
  const input = {
    name: 'available',
    reason: 'correction',
    quantities: [
      {
        inventoryItemId,
        locationId,
        quantity: Number(quantity),
        changeFromQuantity: null,
      },
    ],
  };

  const data = await shopifyGraphQL(mutation, {
    input,
    idempotencyKey: crypto.randomUUID(),
  });
  const errors = data.inventorySetQuantities.userErrors;
  if (errors && errors.length > 0) {
    throw new Error(`Inventory update error: ${JSON.stringify(errors)}`);
  }
}

// ============================================================================
// PART 2: PRODUCT & INVENTORY MANAGEMENT ENDPOINTS
// ============================================================================

app.get('/health', async (_req, res) => {
  try {
    const data = await shopifyGraphQL(`{ shop { name myshopifyDomain } }`);
    res.json({ ok: true, shop: data.shop });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/products?limit=10&after=<cursor>&status=ACTIVE
app.get('/api/products', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const after = req.query.after || null;
    const statusFilter = req.query.status
      ? `status:${req.query.status.toUpperCase()}`
      : null;

    const query = `
      query GetProducts($first: Int!, $after: String, $query: String) {
        products(first: $first, after: $after, query: $query) {
          edges {
            cursor
            node {
              id
              title
              descriptionHtml
              handle
              status
              vendor
              productType
              tags
              totalInventory
              variants(first: 10) {
                nodes {
                  id
                  title
                  sku
                  price
                  inventoryQuantity
                  inventoryItem {
                    id
                  }
                }
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `;

    const data = await shopifyGraphQL(query, {
      first: limit,
      after,
      query: statusFilter,
    });

    const products = data.products.edges.map((edge) => ({
      cursor: edge.cursor,
      ...edge.node,
      variants: edge.node.variants.nodes,
    }));

    res.json({
      ok: true,
      products,
      pageInfo: data.products.pageInfo,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/products
app.post('/api/products', async (req, res) => {
  try {
    const {
      title,
      descriptionHtml,
      vendor,
      productType,
      tags,
      status,
      price,
      sku,
      inventoryQuantity,
      locationId,
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ ok: false, error: 'Product title is required' });
    }

    const createMutation = `
      mutation CreateProduct($input: ProductInput!) {
        productCreate(input: $input) {
          product {
            id
            title
            handle
            status
            vendor
            productType
            tags
            variants(first: 1) {
              nodes {
                id
                price
                sku
                inventoryItem {
                  id
                }
              }
            }
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const input = {
      title: title.trim(),
      ...(descriptionHtml && { descriptionHtml }),
      ...(vendor && { vendor }),
      ...(productType && { productType }),
      ...(tags && { tags }),
      ...(status && { status: status.toUpperCase() }),
    };

    const data = await shopifyGraphQL(createMutation, { input });
    const { product, userErrors } = data.productCreate;

    if (userErrors.length > 0) {
      return res.status(400).json({ ok: false, errors: userErrors });
    }

    const defaultVariant = product.variants.nodes[0];

    if (defaultVariant && (price !== undefined || sku !== undefined)) {
      const variantMutation = `
        mutation UpdateDefaultVariant($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) {
            productVariants {
              id
              price
              sku
            }
            userErrors {
              field
              message
            }
          }
        }
      `;
      const variantInput = {
        id: defaultVariant.id,
        ...(price !== undefined && { price: String(price) }),
        ...(sku !== undefined && {
          inventoryItem: { sku: String(sku), tracked: true },
        }),
      };
      await shopifyGraphQL(variantMutation, {
        productId: product.id,
        variants: [variantInput],
      });
    }

    if (defaultVariant?.inventoryItem?.id && inventoryQuantity !== undefined) {
      await shopifyGraphQL(
        `mutation TrackInventory($id: ID!, $input: InventoryItemInput!) {
          inventoryItemUpdate(id: $id, input: $input) {
            inventoryItem { id tracked }
          }
        }`,
        { id: defaultVariant.inventoryItem.id, input: { tracked: true } }
      );

      const resolvedLocationId = locationId || (await getPrimaryLocationId());
      await setVariantInventory(
        defaultVariant.inventoryItem.id,
        resolvedLocationId,
        inventoryQuantity
      );
    }

    res.status(201).json({ ok: true, product });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// PUT /api/products/:id
app.put('/api/products/:id', async (req, res) => {
  try {
    const rawId = req.params.id;
    const productGid = rawId.startsWith('gid://')
      ? rawId
      : `gid://shopify/Product/${rawId}`;

    const {
      title,
      descriptionHtml,
      vendor,
      productType,
      tags,
      status,
      price,
      variantId,
      inventoryQuantity,
      locationId,
    } = req.body;

    const updateMutation = `
      mutation UpdateProduct($input: ProductInput!) {
        productUpdate(input: $input) {
          product {
            id
            title
            handle
            status
            vendor
            productType
            tags
            variants(first: 5) {
              nodes {
                id
                price
                inventoryItem {
                  id
                }
              }
            }
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const input = {
      id: productGid,
      ...(title !== undefined && { title: title.trim() }),
      ...(descriptionHtml !== undefined && { descriptionHtml }),
      ...(vendor !== undefined && { vendor }),
      ...(productType !== undefined && { productType }),
      ...(tags !== undefined && { tags }),
      ...(status !== undefined && { status: status.toUpperCase() }),
    };

    const data = await shopifyGraphQL(updateMutation, { input });
    const { product, userErrors } = data.productUpdate;

    if (userErrors.length > 0) {
      return res.status(400).json({ ok: false, errors: userErrors });
    }

    const targetVariant = variantId
      ? product.variants.nodes.find((v) => v.id === variantId) || product.variants.nodes[0]
      : product.variants.nodes[0];

    if (targetVariant && price !== undefined) {
      await shopifyGraphQL(
        `mutation UpdateVariantPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) {
            productVariants { id price }
            userErrors { field message }
          }
        }`,
        {
          productId: productGid,
          variants: [{ id: targetVariant.id, price: String(price) }],
        }
      );
    }

    if (targetVariant?.inventoryItem?.id && inventoryQuantity !== undefined) {
      const resolvedLocationId = locationId || (await getPrimaryLocationId());
      await setVariantInventory(
        targetVariant.inventoryItem.id,
        resolvedLocationId,
        inventoryQuantity
      );
    }

    res.json({ ok: true, product });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// PART 3: CENTRALIZED MASTER LOGS, IDEMPOTENT WEBHOOKS & DASHBOARD
// ============================================================================

async function handleShopifyWebhook(req, res, fallbackTopic) {
  try {
    if (!verifyShopifyHmac(req)) {
      return res.status(401).json({ ok: false, error: 'Invalid webhook HMAC signature' });
    }

    const shopDomain = req.get('X-Shopify-Shop-Domain') || DEFAULT_SHOP;
    const topic = req.get('X-Shopify-Topic') || fallbackTopic;
    const webhookId =
      req.get('X-Shopify-Webhook-Id') ||
      `local-${crypto.createHash('sha256').update(req.rawBody || '').digest('hex').slice(0, 16)}`;

    const existingLogs = await readLogs();

    const duplicate = existingLogs.find((item) => item.source_event_id === webhookId);
    if (duplicate) {
      return res.status(200).json({ ok: true, deduplicated: true, activity: duplicate });
    }

    const payload = req.body || {};
    const [resourceCategory, actionRaw] = topic.split('/');
    const eventTimeUtc = payload.updated_at || payload.created_at || new Date().toISOString();

    const activity = {
      id: crypto.randomUUID(),
      source_event_id: webhookId,
      store_domain: shopDomain,
      category: resourceCategory || 'product',
      action: actionRaw || 'updated',
      resource_id: String(payload.id || 'unknown'),
      resource_name: payload.title || `Resource #${payload.id || 'N/A'}`,
      description: `${(resourceCategory || 'Resource').toUpperCase()} "${payload.title || payload.id}" ${actionRaw || 'updated'}`,
      actor_name: 'Unknown / not supplied by event source',
      actor_type: 'unknown',
      source_surface: 'Shopify Webhook',
      changed_fields: Object.keys(payload).slice(0, 8),
      previous_values: null,
      updated_values: {
        title: payload.title,
        status: payload.status,
        vendor: payload.vendor,
        updated_at: payload.updated_at,
      },
      event_timestamp_utc: eventTimeUtc,
      received_at_utc: new Date().toISOString(),
    };

    existingLogs.unshift(activity);
    await writeLogs(existingLogs);

    res.status(200).json({ ok: true, activity });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

app.post('/api/webhooks/products-update', (req, res) =>
  handleShopifyWebhook(req, res, 'products/update')
);
app.post('/api/webhooks/collections-update', (req, res) =>
  handleShopifyWebhook(req, res, 'collections/update')
);

app.get('/api/stores', async (_req, res) => {
  const logs = await readLogs();
  const domains = new Set([DEFAULT_SHOP, ...logs.map((l) => l.store_domain)]);
  const stores = Array.from(domains).map((domain, idx) => ({
    id: `store_${idx + 1}`,
    store_name: domain.replace('.myshopify.com', ''),
    shop_domain: domain,
    installation_status: 'active',
  }));
  res.json({ ok: true, stores });
});

app.get(['/api/activities', '/api/logs'], async (req, res) => {
  const { store, category, search } = req.query;
  let logs = await readLogs();

  if (store) {
    logs = logs.filter((l) => l.store_domain === store);
  }
  if (category) {
    logs = logs.filter((l) => l.category === category);
  }
  if (search) {
    const q = search.toLowerCase();
    logs = logs.filter(
      (l) =>
        (l.resource_name || '').toLowerCase().includes(q) ||
        (l.resource_id || '').toLowerCase().includes(q) ||
        (l.description || '').toLowerCase().includes(q)
    );
  }

  res.json({ ok: true, total: logs.length, activities: logs });
});

app.get('/dashboard', (_req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Master Audit Logs — Multi-Store Shopify Monitor</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 24px; }
    .container { max-width: 1180px; margin: 0 auto; }
    h1 { margin: 0 0 6px; font-size: 24px; }
    .sub { color: #94a3b8; margin-bottom: 20px; font-size: 14px; }
    .filters { display: flex; gap: 12px; margin-bottom: 18px; flex-wrap: wrap; }
    select, input { background: #1e293b; color: #f8fafc; border: 1px solid #334155; padding: 8px 12px; border-radius: 6px; font-size: 14px; }
    table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 8px; overflow: hidden; font-size: 13px; }
    th, td { padding: 12px 14px; text-align: left; border-bottom: 1px solid #334155; }
    th { background: #020617; color: #94a3b8; text-transform: uppercase; font-size: 11px; letter-spacing: 0.05em; }
    tr:hover { background: #263349; cursor: pointer; }
    .badge { padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; background: #334155; }
    .badge-warn { background: #451a03; color: #fbbf24; border: 1px solid #78350f; }
    dialog { background: #1e293b; color: #f8fafc; border: 1px solid #475569; border-radius: 10px; max-width: 640px; width: 90%; padding: 20px; }
    pre { background: #020617; padding: 12px; border-radius: 6px; overflow-x: auto; font-size: 12px; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Centralized Master Audit Logs</h1>
    <div class="sub">Multi-store Shopify activity monitor • Timestamps converted to Asia/Kolkata (IST)</div>
    <div class="filters">
      <select id="storeFilter"><option value="">All Connected Stores</option></select>
      <select id="catFilter">
        <option value="">All Categories</option>
        <option value="products">Products</option>
        <option value="collections">Collections</option>
      </select>
      <input id="searchInput" placeholder="Search resource name or ID..." />
    </div>
    <table>
      <thead>
        <tr>
          <th>Timestamp (IST)</th>
          <th>Store</th>
          <th>Category / Action</th>
          <th>Resource</th>
          <th>Actor Attribution</th>
          <th>Source</th>
        </tr>
      </thead>
      <tbody id="rows"></tbody>
    </table>
  </div>
  <dialog id="detailModal">
    <h3 id="modalTitle" style="margin-top:0">Activity Details</h3>
    <p style="font-size:13px;color:#94a3b8">Note: Standard Shopify resource webhooks do not supply prior field snapshots or human staff IDs.</p>
    <pre id="modalJson"></pre>
    <button onclick="document.getElementById('detailModal').close()" style="padding:8px 14px;border-radius:6px;border:none;background:#3b82f6;color:#fff;cursor:pointer">Close</button>
  </dialog>
  <script>
    function toIST(utcStr) {
      return new Date(utcStr).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium' }) + ' IST';
    }
    async function init() {
      const sRes = await fetch('/api/stores').then(r => r.json());
      const storeSel = document.getElementById('storeFilter');
      sRes.stores.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s.shop_domain;
        opt.textContent = s.shop_domain;
        storeSel.appendChild(opt);
      });
      loadActivities();
    }
    async function loadActivities() {
      const params = new URLSearchParams();
      const store = document.getElementById('storeFilter').value;
      const category = document.getElementById('catFilter').value;
      const search = document.getElementById('searchInput').value;
      if (store) params.set('store', store);
      if (category) params.set('category', category);
      if (search) params.set('search', search);
      const data = await fetch('/api/activities?' + params.toString()).then(r => r.json());
      const tbody = document.getElementById('rows');
      tbody.innerHTML = data.activities.length ? '' : '<tr><td colspan="6" style="text-align:center;color:#94a3b8">No events recorded yet. Trigger a webhook to see live entries.</td></tr>';
      data.activities.forEach(act => {
        const tr = document.createElement('tr');
        tr.innerHTML = \`
          <td>\${toIST(act.event_timestamp_utc)}</td>
          <td><strong>\${act.store_domain}</strong></td>
          <td><span class="badge">\${act.category} • \${act.action}</span></td>
          <td>\${act.resource_name} <span style="color:#94a3b8">(#\${act.resource_id})</span></td>
          <td><span class="badge badge-warn">\${act.actor_name}</span></td>
          <td>\${act.source_surface}</td>
        \`;
        tr.onclick = () => {
          document.getElementById('modalTitle').textContent = act.description;
          document.getElementById('modalJson').textContent = JSON.stringify(act, null, 2);
          document.getElementById('detailModal').showModal();
        };
        tbody.appendChild(tr);
      });
    }
    document.getElementById('storeFilter').onchange = loadActivities;
    document.getElementById('catFilter').onchange = loadActivities;
    document.getElementById('searchInput').oninput = loadActivities;
    init();
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`Master Logs Dashboard: http://localhost:${PORT}/dashboard`);
});