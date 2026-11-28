require('dotenv').config();

const {
  SHOPIFY_SHOP,
  SHOPIFY_API_VERSION = '2026-10',
  SHOPIFY_CLIENT_ID,
  SHOPIFY_CLIENT_SECRET,
} = process.env;

let cachedToken = null;
let tokenExpiresAt = 0;

async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 5 * 60 * 1000) {
    return cachedToken;
  }

  const res = await fetch(
    `https://${SHOPIFY_SHOP}.myshopify.com/admin/oauth/access_token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: SHOPIFY_CLIENT_ID,
        client_secret: SHOPIFY_CLIENT_SECRET,
      }),
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Token request failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + data.expires_in * 1000;
  return cachedToken;
}

async function shopifyGraphQL(query, variables = {}, maxRetries = 3) {
  const endpoint = `https://${SHOPIFY_SHOP}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const token = await getAccessToken();

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token,
      },
      body: JSON.stringify({ query, variables }),
    });

    if (response.status === 429 || response.status >= 500) {
      if (attempt === maxRetries) {
        throw new Error(`Shopify HTTP ${response.status} after ${maxRetries} retries`);
      }
      await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
      continue;
    }

    const result = await response.json();

    const isThrottled = result.errors?.some(
      (e) => e.extensions?.code === 'THROTTLED'
    );

    if (isThrottled) {
      if (attempt === maxRetries) {
        throw new Error('Shopify GraphQL rate limit exceeded after retries');
      }
      await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
      continue;
    }

    if (result.errors) {
      throw new Error(`GraphQL Error: ${JSON.stringify(result.errors)}`);
    }

    return result.data;
  }
}

module.exports = { getAccessToken, shopifyGraphQL };