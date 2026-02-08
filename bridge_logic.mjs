import axios from "axios";
import dotenv from "dotenv";
dotenv.config();

const OCC_PATH = `${process.env.SAP_BASE_URL}/occ/v2/${process.env.SAP_SITE_ID}`;

function hasRealSapUserCreds() {
  const username = process.env.SAP_USERNAME;
  const password = process.env.SAP_PASSWORD;
  return Boolean(
    username &&
    password &&
    !String(username).startsWith('your-') &&
    !String(password).startsWith('your-')
  );
}

function getOccUserId() {
  if (hasRealSapUserCreds()) return String(process.env.SAP_USERNAME);
  const configured = (process.env.SAP_USER_ID || '').trim();
  return configured || 'anonymous';
}

async function getSapToken() {
  const authUrl = `${process.env.SAP_BASE_URL}/authorizationserver/oauth/token`;
  const clientId = process.env.SAP_CLIENT_ID;
  const clientSecret = process.env.SAP_CLIENT_SECRET;
  const username = process.env.SAP_USERNAME;
  const password = process.env.SAP_PASSWORD;

  // Prefer client_credentials unless real user creds are provided.
  const grantType = hasRealSapUserCreds() ? 'password' : 'client_credentials';

  const params = new URLSearchParams({ grant_type: grantType });
  if (grantType === 'password') {
    params.set('username', username);
    params.set('password', password);
  }
  if (process.env.SAP_OAUTH_SCOPE) {
    params.set('scope', process.env.SAP_OAUTH_SCOPE);
  }

  const res = await axios.post(authUrl, params, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    auth: clientId && clientSecret ? { username: clientId, password: clientSecret } : undefined
  });
  return res.data.access_token;
}

export async function checkSapOAuthAndOcc() {
  const checkedAt = new Date().toISOString();
  try {
    const token = await getSapToken();
    // Verify the token also works against OCC (lightweight call).
    const res = await axios.get(`${OCC_PATH}/products/search`, {
      params: {
        query: 'camera',
        currentPage: 0,
        pageSize: 1,
        fields: 'products(name,code)'
      },
      headers: { Authorization: `Bearer ${token}` }
    });

    const count = Array.isArray(res.data?.products) ? res.data.products.length : 0;
    return { ok: true, checkedAt, details: { token: true, occ: true, sampleCount: count } };
  } catch (err) {
    return {
      ok: false,
      checkedAt,
      error: err?.response?.data || err?.message || String(err)
    };
  }
}

export async function searchProducts(query) {
  const token = await getSapToken();
  const res = await axios.get(`${OCC_PATH}/products/search`, {
    params: {
      query,
      currentPage: 0,
      pageSize: 3,
      fields: 'products(name,code,price(formattedValue),stock(stockLevelStatus),images(DEFAULT,url,format))'
    },
    headers: { Authorization: `Bearer ${token}` }
  });
  return res.data?.products || [];
}

export async function addToCart(sku, qty) {
  const token = await getSapToken();
  const userId = encodeURIComponent(getOccUserId());
  const cartRes = await axios.post(`${OCC_PATH}/users/${userId}/carts`, {}, {
    params: { fields: 'DEFAULT' },
    headers: { Authorization: `Bearer ${token}` }
  });
  const cartId = cartRes.data?.code;
  const guid = cartRes.data?.guid;
  if (!cartId) {
    throw new Error('SAP did not return a cart code');
  }

  // For anonymous carts, OCC often expects the GUID to be used as the cart identifier in the URL.
  const occCartId = (!hasRealSapUserCreds() && guid) ? guid : cartId;
  return await axios.post(
    `${OCC_PATH}/users/${userId}/carts/${encodeURIComponent(occCartId)}/entries`,
    { product: { code: sku }, quantity: qty },
    {
      params: guid ? { guid } : undefined,
      headers: { Authorization: `Bearer ${token}` }
    }
  );
}
