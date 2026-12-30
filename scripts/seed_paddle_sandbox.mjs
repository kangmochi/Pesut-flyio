#!/usr/bin/env node
/**
 * One-shot LOCAL seeder for Paddle Sandbox (`https://sandbox-api.paddle.com`).
 *
 * SECURITY:
 * - Run ONLY from your local machine using a TEMPORARY write-scoped Paddle Sandbox key:
 *     $env:PADDLE_SEED_KEY="pdl_sdbx_apikey_..." ; node scripts/seed_paddle_sandbox.mjs
 * - NEVER store this key in git or inside the Fly.io Sprite.
 * - REVOKE the temporary seed key immediately after seeding finishes!
 *
 * Creates realistic Paddle Billing Sandbox catalog + customers + addresses (US, DE, GB, SG)
 * + expired promo discount + transactions so you can complete checkouts (or inspect via API).
 */

const BASE = "https://sandbox-api.paddle.com";
const KEY = process.env.PADDLE_SEED_KEY;

if (!KEY) {
  console.error("Missing PADDLE_SEED_KEY env var. Run with a temporary Paddle Sandbox write key.");
  process.exit(1);
}

async function api(path, { method = "GET", body = null } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`Paddle ${method} ${path} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json.data;
}

async function main() {
  console.log("=== Seeding Pesut Demo Catalog & Entities in Paddle Sandbox ===\n");

  // 1. Create Products & Prices matching Box `pricing-policy.json`
  const proProduct = await api("/products", {
    method: "POST",
    body: {
      name: "Pesut SaaS Pro",
      description: "Pro monthly plan for solo founders",
      tax_category: "standard",
      custom_data: { plan_key: "pro_monthly" },
    },
  });
  const proPrice = await api("/prices", {
    method: "POST",
    body: {
      product_id: proProduct.id,
      name: "Pro Monthly",
      description: "Pro Monthly ($49/mo)",
      unit_price: { amount: "4900", currency_code: "USD" },
      billing_cycle: { interval: "month", frequency: 1 },
      custom_data: { plan_key: "pro_monthly" },
    },
  });

  const teamProduct = await api("/products", {
    method: "POST",
    body: {
      name: "Pesut SaaS Team",
      description: "Team monthly plan",
      tax_category: "standard",
      custom_data: { plan_key: "team_monthly" },
    },
  });
  const teamPrice = await api("/prices", {
    method: "POST",
    body: {
      product_id: teamProduct.id,
      name: "Team Monthly",
      description: "Team Monthly ($99/mo)",
      unit_price: { amount: "9900", currency_code: "USD" },
      billing_cycle: { interval: "month", frequency: 1 },
      custom_data: { plan_key: "team_monthly" },
    },
  });

  console.log(`Created Pro Price:  ${proPrice.id} ($49.00/mo)`);
  console.log(`Created Team Price: ${teamPrice.id} ($99.00/mo)`);

  // 2. Create Promo Discount `PROMO50_2025` (listed in Box expired_discounts!)
  const promo = await api("/discounts", {
    method: "POST",
    body: {
      description: "Legacy 50% Launch Promo (expired per Box pricing-policy.json)",
      code: "PROMO50_2025",
      type: "percentage",
      amount: "50",
      recur: true,
      enabled_for_checkout: true,
    },
  });
  console.log(`Created Discount:   ${promo.id} (code=${promo.code}, 50% recurring)`);

  // 3. Create Multi-Country Customers + Addresses (US, DE, GB, SG)
  const specs = [
    { name: "Alice Chen", email: "alice@acme-demo.test", country: "US", postal: "94107", city: "San Francisco", region: "CA" },
    { name: "Bob Mueller", email: "bob@beta-demo.test", country: "DE", postal: "10115", city: "Berlin", region: "BE" },
    { name: "Carol Davies", email: "carol@gamma-demo.test", country: "GB", postal: "EC1A 1BB", city: "London", region: "LDN" },
    { name: "Eve Tan", email: "eve@epsilon-demo.test", country: "SG", postal: "018989", city: "Singapore", region: "SG" },
  ];

  const created = [];
  for (const sp of specs) {
    const cust = await api("/customers", {
      method: "POST",
      body: { name: sp.name, email: sp.email },
    });
    const addr = await api(`/customers/${cust.id}/addresses`, {
      method: "POST",
      body: {
        country_code: sp.country,
        postal_code: sp.postal,
        city: sp.city,
        region: sp.region,
        description: `${sp.name} Billing Address`,
      },
    });
    created.push({ ...sp, customerId: cust.id, addressId: addr.id });
    console.log(`Created Customer:   ${sp.name} (${cust.id}) -> ${sp.country} (${addr.id})`);
  }

  // 4. Create checkout transactions for each scenario
  // Note: Paddle Billing creates active subscriptions & completed transactions when checkout is paid with test card 4242...
  const checkouts = [
    { label: "Alice Sub #1 (US, Pro $49)", who: created[0], priceId: proPrice.id },
    { label: "Alice Sub #2 DUPLICATE (US, Pro $49)", who: created[0], priceId: proPrice.id },
    { label: "Bob Sub w/ STUCK PROMO50_2025 (DE, Team $99 -50%)", who: created[1], priceId: teamPrice.id, discountId: promo.id },
    { label: "Carol Sub (GB, Team $99 — test past_due or completed)", who: created[2], priceId: teamPrice.id },
    { label: "Eve Sub #1 (SG, Pro $49)", who: created[3], priceId: proPrice.id },
    { label: "Eve Sub #2 EXCEPTION DEMO (SG, Pro $49)", who: created[3], priceId: proPrice.id },
  ];

  console.log("\n=== Creating Sandbox Transactions ===");
  for (const ch of checkouts) {
    const payload = {
      customer_id: ch.who.customerId,
      address_id: ch.who.addressId,
      items: [{ price_id: ch.priceId, quantity: 1 }],
      collection_mode: "automatic",
    };
    if (ch.discountId) payload.discount_id = ch.discountId;

    const txn = await api("/transactions", { method: "POST", body: payload });
    console.log(`- ${ch.label}`);
    console.log(`  txn_id: ${txn.id} | status: ${txn.status} | checkout: ${txn.checkout?.url || "(set default payment link in Paddle Checkout settings)"}`);
  }

  console.log("\nDONE! Next steps:");
  console.log("1. Complete the sandbox checkouts above using Paddle's test card (4242 4242 4242 4242) so status becomes `completed` with real tax/fee/earnings.");
  console.log("2. REVOKE your temporary PADDLE_SEED_KEY in Paddle Sandbox Dashboard immediately!");
}

main().catch((err) => {
  console.error("Seeder error:", err.message);
  process.exit(1);
});
