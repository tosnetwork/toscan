export class NodeTokenResponseError extends Error {}

// Token data is validated at the node boundary and kept in the node's own shape.
export interface ExplorerTokenPosition {
  token_master: string;
  token_wallet: string;
  last_lt: string;
  /** Base-unit balance the token wallet reported when scanned; null when unread. */
  balance?: string | null;
}

export interface ExplorerNftPosition {
  nft_item: string;
  collection: string | null;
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

// The wallet index prints raw addresses in upper-case hex. The projection stores
// accounts in lower case and looks addresses up in lower case, so a raw address
// is lowered here; any other form is case-sensitive and kept as it is.
const RAW_ADDRESS = /^-?[0-9]+:[0-9a-fA-F]{64}$/;
function address(value: unknown): string {
  const raw = text(value);
  return RAW_ADDRESS.test(raw) ? raw.toLowerCase() : raw;
}

export function decodeNodeTokenPositions(value: unknown): ExplorerTokenPosition[] {
  const data = object(value);
  if (!Array.isArray(data.tokens)) throw new NodeTokenResponseError("Invalid node token list: tokens is required");
  return data.tokens.map((item: unknown) => {
    const entry = object(item);
    return { token_master: address(entry.token_master), token_wallet: address(entry.token_wallet), last_lt: text(entry.last_lt) };
  });
}

export function decodeNodeNftPositions(value: unknown): ExplorerNftPosition[] {
  const data = object(value);
  if (!Array.isArray(data.nfts)) throw new NodeTokenResponseError("Invalid node NFT list: nfts is required");
  return data.nfts.map((item: unknown) => {
    const entry = object(item);
    return {
      nft_item: address(entry.nft_item),
      collection: entry.collection === null || entry.collection === undefined ? null : address(entry.collection),
      last_lt: text(entry.last_lt),
    };
  });
}

/**
 * A holdings answer can carry `index_state`, the wallet index's own account of
 * what it has not settled. Returns why the list cannot be taken as everything
 * the account holds, or null when it can. An answer without `index_state`
 * makes no such statement and is taken as it is.
 */
export function holdingsIndexGap(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const state = (value as Record<string, unknown>).index_state;
  if (state === undefined) return null;
  if (!state || typeof state !== "object" || Array.isArray(state)) return "index_state is malformed";
  const index = state as Record<string, unknown>;
  if (index.complete !== true) {
    const counts = ["pending", "parked", "lost", "unverifiable"]
      .flatMap((name) => typeof index[name] === "number" && index[name] !== 0 ? [`${name}=${String(index[name])}`] : []);
    const flags = ["unfinished_block", "needs_rebuild"].filter((name) => index[name] === true);
    return ["complete is not true", ...counts, ...flags].join(", ");
  }
  if (index.ownership_complete === false) return "ownership is not derived yet";
  if (index.replay !== undefined && index.replay !== null) {
    const replay = index.replay;
    if (typeof replay !== "object" || Array.isArray(replay)) return "index_state.replay is malformed";
    if ((replay as Record<string, unknown>).caught_up !== true) return "replay has not caught up";
  }
  return null;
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
