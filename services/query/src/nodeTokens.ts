export class NodeTokenResponseError extends Error {}

// Token data is validated at the node boundary and kept in the node's own shape.
export interface ExplorerTokenPosition {
  token_master: string;
  token_wallet: string;
  last_lt: string;
}

export interface ExplorerTokenMaster {
  [key: string]: unknown;
  "@type": "ext.tokens.tokenMasterData";
  total_supply: string;
  mintable: boolean;
  admin_address: string;
  token_content: string;
  token_wallet_code: string;
  token_name?: string;
  token_symbol?: string;
  token_decimals?: string;
  token_image?: string;
  token_description?: string;
  token_metadata_uri?: string;
}

export interface ExplorerNftItem {
  [key: string]: unknown;
  "@type": "ext.tokens.nftItemData";
  init: boolean;
  index: number;
  collection_address: string;
  owner_address: string;
  individual_content: string;
}

export interface ExplorerNftCollection {
  [key: string]: unknown;
  "@type": "ext.tokens.nftCollectionData";
  next_item_index: number;
  collection_content: string;
  owner_address: string;
}

export type ExplorerTokenData = ExplorerTokenMaster | ExplorerNftItem | ExplorerNftCollection;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new NodeTokenResponseError("Invalid node token response");
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw new NodeTokenResponseError("Invalid node token field");
  return value;
}

export function decodeNodeTokenPositions(value: unknown): ExplorerTokenPosition[] {
  const data = object(value);
  if (!Array.isArray(data.tokens)) throw new NodeTokenResponseError("Invalid node token list: tokens is required");
  return data.tokens.map((item: unknown) => {
    const entry = object(item);
    return { token_master: text(entry.token_master), token_wallet: text(entry.token_wallet), last_lt: text(entry.last_lt) };
  });
}

const metadataFields = ["token_name", "token_symbol", "token_decimals", "token_image", "token_description", "token_metadata_uri"] as const;
export function decodeNodeTokenData(value: unknown): ExplorerTokenData {
  const data = object(value);
  if (data["@type"] === "ext.tokens.nftItemData" || data["@type"] === "ext.tokens.nftCollectionData") return data as ExplorerNftItem | ExplorerNftCollection;
  if (data["@type"] !== "ext.tokens.tokenMasterData") throw new NodeTokenResponseError("Invalid node token data discriminator");
  if (typeof data.mintable !== "boolean" || typeof data.admin_address !== "string") throw new NodeTokenResponseError("Invalid node token master fields");
  for (const field of metadataFields) {
    if (data[field] !== undefined && typeof data[field] !== "string") throw new NodeTokenResponseError(`Invalid node token field: ${field}`);
  }
  return {
    ...data, "@type": "ext.tokens.tokenMasterData", total_supply: text(data.total_supply),
    mintable: data.mintable, admin_address: data.admin_address,
    token_content: text(data.token_content), token_wallet_code: text(data.token_wallet_code),
  };
}
