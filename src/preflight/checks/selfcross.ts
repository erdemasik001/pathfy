import { assetEquals, assetName, fromHorizon, type AssetRef } from "../../assets.js";
import type { HorizonOffer } from "../../horizon/accounts.js";
import { fillByInput, fillByOutput } from "../../horizon/orderbook.js";
import type { HopBook, Mode, PreflightCheck } from "../types.js";

/**
 * A hop A→B consumes offers that sell B for A. The source's own offer on that
 * side (selling B, buying A) is crossed when the payment walks the book up to
 * its price. Offer `price` is buying per selling = A per B, the same unit as asks.
 */
export function crossingOffers(offers: HorizonOffer[], a: AssetRef, b: AssetRef): HorizonOffer[] {
  return offers.filter((o) => assetEquals(fromHorizon(o.selling), b) && assetEquals(fromHorizon(o.buying), a));
}

/**
 * The book as the payment can use it: the source's own offers on the crossing
 * side are removed (a path payment may not take them), so the walk reaches as
 * far as it really would.
 */
export function withoutOwnOffers(asks: Array<{ price: number; amount: number }>, own: HorizonOffer[]) {
  const out = asks.map((l) => ({ ...l }));
  for (const o of own) {
    const p = Number(o.price);
    const lvl = out.find((l) => Math.abs(l.price - p) <= 1e-9 * Math.max(1, p));
    if (lvl) lvl.amount = Math.max(0, lvl.amount - Number(o.amount));
  }
  return out.filter((l) => l.amount > 0);
}

export interface HopNeed {
  hop: number;
  /** Highest price the payment is expected to reach on this hop (A per B), or null if the book alone cannot fill it. */
  marginalPrice: number | null;
}

/**
 * Estimate how far each hop's book is walked, using book liquidity only.
 * strict_receive walks backwards from the destination amount; strict_send forwards from the send amount.
 */
export function estimateHopReach(mode: Mode, chain: AssetRef[], books: HopBook[], amount: number): HopNeed[] {
  const hops = chain.length - 1;
  const bookFor = (i: number) => books.find((b) => assetEquals(b.from, chain[i]!) && assetEquals(b.to, chain[i + 1]!));
  const out: HopNeed[] = [];
  if (mode === "strict_receive") {
    let need: number | null = amount;
    for (let i = hops - 1; i >= 0; i--) {
      const book = bookFor(i);
      if (need === null || !book) {
        out.unshift({ hop: i, marginalPrice: null });
        need = null;
        continue;
      }
      const f = fillByOutput(book.asks, need);
      out.unshift({ hop: i, marginalPrice: f.filled ? f.marginalPrice : null });
      need = f.filled ? f.costA : null;
    }
  } else {
    let have: number | null = amount;
    for (let i = 0; i < hops; i++) {
      const book = bookFor(i);
      if (have === null || !book) {
        out.push({ hop: i, marginalPrice: null });
        have = null;
        continue;
      }
      const f = fillByInput(book.asks, have);
      out.push({ hop: i, marginalPrice: f.filled ? f.marginalPrice : null });
      have = f.filled ? f.outB : null;
    }
  }
  return out;
}

/** OFFER_CROSS_SELF — the payment must not consume the source's own offers. */
export function checkSelfCross(
  mode: Mode,
  chain: AssetRef[] | null,
  offers: HorizonOffer[],
  books: HopBook[],
  amount: string | undefined,
): PreflightCheck {
  const id = "NO_SELF_CROSS";
  const maps_to = "OFFER_CROSS_SELF";
  if (!chain) return { id, maps_to, status: "SKIPPED", evidence: "no path" };

  const hits = chain.slice(0, -1).map((a, i) => ({ hop: i, a, b: chain[i + 1]!, offers: crossingOffers(offers, a, chain[i + 1]!) }));
  const exposed = hits.filter((h) => h.offers.length);
  if (!exposed.length)
    return { id, maps_to, status: "PASS", evidence: `source has ${offers.length} open offer(s), none on the crossing side of any hop` };

  const usable = books.map((b) => ({ ...b, asks: withoutOwnOffers(b.asks, crossingOffers(offers, b.from, b.to)) }));
  const reach = estimateHopReach(mode, chain, usable, Number(amount ?? 0));
  const crossed: string[] = [];
  const atRisk: string[] = [];
  for (const h of exposed) {
    const r = reach[h.hop]!;
    for (const o of h.offers) {
      const p = Number(o.price);
      const label = `offer ${o.id} sells ${o.amount} ${assetName(h.b)} at ${o.price} ${assetName(h.a)}/${assetName(h.b)} (hop ${h.hop + 1}: ${assetName(h.a)} → ${assetName(h.b)})`;
      if (r.marginalPrice !== null && p <= r.marginalPrice) crossed.push(`${label}; payment reaches ${r.marginalPrice}`);
      else atRisk.push(`${label}; ${r.marginalPrice === null ? "hop depth not resolvable from the book" : `payment reaches only ${r.marginalPrice}`}`);
    }
  }
  const remedy =
    "Per the Stellar path payments guide: split the payment into two smaller path payments, or keep your own offers away from the top of the book (or cancel them) before paying. Pathfy splits automatically when a second path without your offers can carry the rest.";
  if (crossed.length) return { id, maps_to, status: "FAIL", evidence: crossed.join("; "), remedy };
  return { id, maps_to, status: "WARN", evidence: atRisk.join("; "), remedy };
}
