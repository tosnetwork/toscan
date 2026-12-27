// Shared boundary for the private origin and the public Worker. No write routes.
export const reads = new Set('getMasterchainInfo shards getConsensusBlock getConfigParam lookupBlock getBlockHeader getBlockTransactions getBlockTransactionsExt getMasterchainBlockSignatures getProofQuery getTransactions getAddressInformation getAccountCapability getAccountAgents getAccountEvents getAccountTokens getAccountNfts getTokenData getValidatorNodeInfos'.split(' '));
// Served by the wallet index; a gateway with a wallet upstream sends only these there.
export const walletReads = new Set(['getAccountTokens', 'getAccountNfts', 'getAccountEvents']);
export function route(path, method) {
  if (path === '/data/validators-uptime.v1.json' || path === '/data/host-health.v1.json') return method === 'GET' ? 'tally' : 'method';
  if (path === '/healthz') return method === 'GET' ? 'health' : 'method';
  if (/^\/tos-service-api\/explorer\/[a-zA-Z0-9_.:%/-]+$/.test(path)) return method === 'GET' ? 'query' : 'method';
  if (path.startsWith('/tos-rpc/') && reads.has(path.slice(9))) return method === 'POST' ? 'rpc' : 'method';
  return null;
}
