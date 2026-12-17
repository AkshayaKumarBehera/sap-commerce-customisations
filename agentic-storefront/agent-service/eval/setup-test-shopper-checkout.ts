// Gives the local test shopper (eval/test-shopper.local.json) a delivery address and a saved
// payment method, so the Phase 2 checkout tools can be tried against the local Commerce server.
// Uses the standard Visa test number against the server's mock payment provider. Run once:
//   npx tsx eval/setup-test-shopper-checkout.ts
import { readFileSync } from "node:fs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const s = JSON.parse(readFileSync(new URL("./test-shopper.local.json", import.meta.url), "utf8"));
const host = "https://localhost:9002";
const base = `${host}/occ/v2/electronics-spa`;
const tok = (await (await fetch(`${host}/authorizationserver/oauth/token`, {
  method: "POST",
  body: new URLSearchParams({ grant_type: "password", client_id: s.clientId, client_secret: s.clientSecret, username: s.uid, password: s.password }),
})).json()) as { access_token: string };
const H = { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json" };
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : undefined };
};

const address = {
  titleCode: "mr", firstName: "Agent", lastName: "Tester", line1: "1 Test Street", town: "New York",
  postalCode: "10001", country: { isocode: "US" }, region: { isocode: "US-NY" }, phone: "5550100", defaultAddress: true,
};
const addresses = await call("GET", "/users/current/addresses");
let addressId = addresses.body?.addresses?.[0]?.id;
if (!addressId) {
  const a = await call("POST", "/users/current/addresses", address);
  console.log("address", a.status, a.body?.id ?? JSON.stringify(a.body).slice(0, 200));
  addressId = a.body?.id;
} else console.log("address exists", addressId);

const payments = await call("GET", "/users/current/paymentdetails");
if (payments.body?.payments?.length) {
  console.log("payment exists", payments.body.payments[0].id);
} else {
  // Payment details are created on a cart in OCC; use a throwaway cart, then delete it.
  const cart = await call("POST", "/users/current/carts?fields=code");
  await call("PUT", `/users/current/carts/${cart.body.code}/addresses/delivery?addressId=${addressId}`);
  const p = await call("POST", `/users/current/carts/${cart.body.code}/paymentdetails`, {
    accountHolderName: "Agent Tester",
    cardNumber: "4111111111111111",
    cardType: { code: "visa" },
    expiryMonth: "12",
    expiryYear: "2030",
    defaultPayment: true,
    saved: true,
    billingAddress: { ...address, defaultAddress: undefined },
  });
  console.log("payment", p.status, p.body?.id ?? JSON.stringify(p.body).slice(0, 300));
  const d = await call("DELETE", `/users/current/carts/${cart.body.code}`);
  console.log("throwaway cart deleted", d.status);
}
