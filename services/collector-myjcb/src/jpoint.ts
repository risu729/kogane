import { parse, type DefaultTreeAdapterMap } from "parse5";
import { MYJCB_CARD_HINTS, myJcbCardKeyForLabel } from "../../../packages/domain/src/myjcb-cards";
import { extractGeneralJsonDiscriminator } from "./parsers";
import type { MyJcbReadClient } from "./client";
import type { JPointCollectionCode, RawArtifact } from "./types";

type Node = DefaultTreeAdapterMap["node"];
function className(node: Node, name: string): boolean {
  return (
    "attrs" in node &&
    (node.attrs.find((attr) => attr.name === "class")?.value ?? "").split(/\s+/u).includes(name)
  );
}
function text(node: Node): string {
  if (node.nodeName === "#text" && "value" in node) return node.value;
  return "childNodes" in node ? node.childNodes.map(text).join("") : "";
}
/**
 * Only the products whose own J-POINT account was observed, read from the
 * selected product marker of the logged-in mypage: JCB Card W and the Kyoto
 * JCB debit card. The site offers no point page for the other three cards
 * (docs/sources/myjcb.md "Which cards have J-POINT (2026-12-25)").
 */
export function isObservedJPointProduct(html: string): boolean {
  const products: string[] = [];
  function visit(node: Node): void {
    if (
      node.nodeName === "span" &&
      className(node, "txt") &&
      "parentNode" in node &&
      node.parentNode?.nodeName === "p" &&
      className(node.parentNode, "user-stage")
    ) {
      products.push(text(node).normalize("NFKC").trim());
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  }
  visit(parse(html));
  if (products.length !== 1) return false;
  const product = products[0]!;
  if (myJcbCardKeyForLabel(product) === "kyoto-jcb-debit")
    // Another tier of the card was never observed, so it is not admitted.
    return (
      !/ゴールド|プラチナ|GOLD|PLATINUM/iu.test(product) &&
      product.split(MYJCB_CARD_HINTS["kyoto-jcb-debit"]).length === 2
    );
  if (
    /(?:リクルートカード|JCB(?:カード|\s*CARD)?\s*(?:ゴールド|プラチナ|デビット|GOLD|PLATINUM|DEBIT))/iu.test(
      product,
    )
  )
    return false;
  if (/W\s*(?:(?:plus|プラス|\+)\s*L|L)/iu.test(product)) return false;
  return [...product.matchAll(/(?<![\p{L}\p{N}])JCBカードW(?![\p{L}\p{N}])/gu)].length === 1;
}

export async function collectJPoint(
  client: Pick<MyJcbReadClient, "postJPointJson">,
  html: string,
): Promise<{
  readonly code: JPointCollectionCode;
  readonly artifacts: readonly RawArtifact[];
}> {
  if (!isObservedJPointProduct(html)) return { code: "unsupported", artifacts: [] };
  try {
    const response = await client.postJPointJson(extractGeneralJsonDiscriminator(html));
    return {
      code: "collected",
      artifacts: [
        {
          dataset: "jpoint-balance",
          filename: "jpoint-balance.json",
          body: response.body,
          mediaType: "application/json",
        },
      ],
    };
  } catch {
    return { code: "unavailable", artifacts: [] };
  }
}
