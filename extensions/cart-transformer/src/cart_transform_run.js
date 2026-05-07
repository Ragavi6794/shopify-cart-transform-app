// @ts-check

/**
 * @typedef {import("../generated/api").CartTransformRunInput} CartTransformRunInput
 * @typedef {import("../generated/api").CartTransformRunResult} CartTransformRunResult
 */

// ─── Bundle Config Schema (stored in CartTransform metafield) ─────────────────
//
// Bundle rules live in a CartTransform metafield so you never need to redeploy
// the function when adding or changing bundles.
//
// Metafield:  namespace = "custom"  |  key = "bundle_configs"  |  type = "json"
//
// JSON shape (array of bundle rules):
// [
//   {
//     "id": "bundle_a_b",                         ← unique key (internal only)
//     "title": "Bundle (A + B)",                  ← cart line title
//     "parentVariantId": "gid://shopify/ProductVariant/123",
//     "discount": {
//       "type": "fixedPerProduct",                ← "fixedPerProduct" | "percentage"
//       "value": 100                              ← ₹100 off each component unit
//                                                    OR  10 → 10% off the bundle
//     },
//     "components": [
//       { "variantId": "gid://shopify/ProductVariant/111", "quantity": 1 },
//       { "variantId": "gid://shopify/ProductVariant/222", "quantity": 1 }
//     ]
//   }
// ]
//
// How to set this metafield on your CartTransform object (run once in GraphiQL):
//
//   mutation {
//     cartTransformUpdate(id: "<your-cartTransform-id>", metafields: [{
//       namespace: "custom"
//       key: "bundle_configs"
//       type: "json"
//       value: "[{\"id\":\"bundle_a_b\",\"title\":\"Bundle (A + B)\",\"parentVariantId\":\"gid://shopify/ProductVariant/BUNDLE_ID\",\"discount\":{\"type\":\"fixedPerProduct\",\"value\":100},\"components\":[{\"variantId\":\"gid://shopify/ProductVariant/A_ID\",\"quantity\":1},{\"variantId\":\"gid://shopify/ProductVariant/B_ID\",\"quantity\":1}]}]"
//     }]) {
//       cartTransform { id }
//       userErrors { field message }
//     }
//   }
//
// ─────────────────────────────────────────────────────────────────────────────

const NO_CHANGES = { operations: [] };

/**
 * @typedef {{ id: string; title: string; parentVariantId: string; discount: { type: string; value: number }; components: Array<{ variantId: string; quantity: number }> }} BundleConfig
 * @typedef {{ lineId: string; remaining: number; unitPrice: number }} LineEntry
 */

/**
 * Reads bundle configs from the CartTransform metafield at runtime.
 * Returns an empty array if the metafield is not set.
 *
 * @param {CartTransformRunInput["cartTransform"]} cartTransform
 * @returns {BundleConfig[]}
 */
function loadBundleConfigs(cartTransform) {
  try {
    const raw = cartTransform?.metafield?.jsonValue;
    if (!raw) return [];
    const parsed = Array.isArray(raw) ? raw : JSON.parse(raw);
    return parsed.filter(
      (b) =>
        b.id &&
        b.title &&
        b.parentVariantId &&
        b.discount?.type &&
        typeof b.discount?.value === "number" &&
        Array.isArray(b.components) &&
        b.components.length > 0
    );
  } catch {
    return [];
  }
}

/**
 * Builds a lookup map: variantId → { lineId, remaining, unitPrice }
 * Only indexes ProductVariant lines; CustomProduct lines are skipped.
 *
 * @param {CartTransformRunInput["cart"]["lines"]} lines
 * @returns {Map<string, LineEntry>}
 */
function buildVariantMap(lines) {
  /** @type {Map<string, LineEntry>} */
  const map = new Map();
  for (const line of lines) {
    if (line.merchandise.__typename === "ProductVariant") {
      map.set(line.merchandise.id, {
        lineId: line.id,
        remaining: line.quantity,
        unitPrice: parseFloat(line.cost.amountPerQuantity.amount),
      });
    }
  }
  return map;
}

/**
 * Returns how many complete bundle units can be formed from remaining cart
 * quantities. Returns 0 if any required component is missing or insufficient.
 *
 * @param {BundleConfig["components"]} components
 * @param {Map<string, LineEntry>} variantMap
 * @returns {number}
 */
function maxBundleCount(components, variantMap) {
  let count = Infinity;
  for (const { variantId, quantity } of components) {
    const entry = variantMap.get(variantId);
    if (!entry || entry.remaining < quantity) return 0;
    count = Math.min(count, Math.floor(entry.remaining / quantity));
  }
  return isFinite(count) ? count : 0;
}

/**
 * Computes the percentageDecrease value to pass to Shopify.
 *
 * Shopify's PriceAdjustment only accepts percentageDecrease, so both discount
 * types are resolved here to a single % off the combined original total.
 *
 *   "percentage"      → same % applied uniformly, e.g. 10 = 10% off
 *   "fixedPerProduct" → ₹N off each component unit, converted to equivalent %
 *                       based on the real cart prices of the matched components
 *
 * @param {BundleConfig["components"]} components
 * @param {Map<string, LineEntry>} variantMap
 * @param {BundleConfig["discount"]} discount
 * @returns {number}
 */
function resolveDiscountPercent(components, variantMap, discount) {
  if (discount.type === "percentage") {
    return Math.min(100, Math.max(0, discount.value));
  }

  // fixedPerProduct: derive equivalent % from real cart prices
  let originalTotal = 0;
  let totalFixedSavings = 0;

  for (const { variantId, quantity } of components) {
    const entry = variantMap.get(variantId);
    if (!entry) return 0;
    originalTotal += entry.unitPrice * quantity;
    totalFixedSavings += discount.value * quantity;
  }

  if (originalTotal <= 0) return 0;

  const clampedSavings = Math.min(totalFixedSavings, originalTotal);
  return Math.round((clampedSavings / originalTotal) * 100 * 100) / 100;
}

/**
 * @param {CartTransformRunInput} input
 * @returns {CartTransformRunResult}
 */
export function cartTransformRun(input) {
  // Load bundle rules from CartTransform metafield — no hardcoded config
  const bundleConfigs = loadBundleConfigs(input.cartTransform);
  if (bundleConfigs.length === 0) return NO_CHANGES;

  const variantMap = buildVariantMap(input.cart.lines);

  /** @type {CartTransformRunResult["operations"]} */
  const operations = [];

  for (const bundle of bundleConfigs) {
    const count = maxBundleCount(bundle.components, variantMap);
    if (count === 0) continue;

    // Deduct consumed quantities so later bundle rules see updated remainders
    for (const { variantId, quantity } of bundle.components) {
      const entry = variantMap.get(variantId);
      if (entry) entry.remaining -= quantity * count;
    }

    const discountPercent = resolveDiscountPercent(
      bundle.components,
      variantMap,
      bundle.discount
    );

    const bundleTitle = count > 1 ? `${bundle.title} ×${count}` : bundle.title;

    operations.push({
      linesMerge: {
        parentVariantId: bundle.parentVariantId,
        title: bundleTitle,
        cartLines: bundle.components.map(({ variantId, quantity }) => {
          const entry = variantMap.get(variantId);
          return {
            cartLineId: entry ? entry.lineId : "",
            quantity: quantity * count,
          };
        }),
        price: discountPercent > 0
          ? { percentageDecrease: { value: String(discountPercent) } }
          : undefined,
      },
    });
  }

  return operations.length > 0 ? { operations } : NO_CHANGES;
}
