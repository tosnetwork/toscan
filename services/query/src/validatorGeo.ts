/** Offline enrichment only. No application/intake address is an input. */
import { stat } from "node:fs/promises";
import maxmind from "maxmind";
import ipaddr from "ipaddr.js";
import type { AsnResponse, CityResponse, Reader } from "maxmind";

export interface NetworkObservation {
  adnl_id: string;
  address: string;
  port?: number;
  observed_at: number;
  expires_at: number;
  source: "verified-dht";
}
/** Implementations must verify the DHT owner/signature and bind the requested ADNL id.
 * The native dht-resolve adapter verifies this independently of account metadata.
 * Undefined observers return unknown, never an intake or roster fallback.
 */
export type NetworkObserver = (adnlId: string) => Promise<NetworkObservation | null>;
export interface GeoRecord { adnl_id: string; public_address: string; public_port: number | null; country: string | null; city: string | null; asn: number | null; provider: string | null; data_center: null; observed_at: number; expires_at: number; database: string; license: string }
export interface GeoLookup { city(ip: string): CityResponse | null; asn(ip: string): AsnResponse | null }
function label(value: unknown): string | null { return typeof value === "string" && value.length > 0 && value.length <= 160 ? value : null; }
export async function locate(adnlId: string, observer: NetworkObserver | undefined, db: GeoLookup | undefined, clock: () => number = () => Math.floor(Date.now()/1000)): Promise<GeoRecord | null> {
  if (!observer) return null;
  const observation = await observer(adnlId);
  if (!observation) return null;
  // Resolver serialization/network I/O may take seconds after the chain snapshot.
  const now = clock();
  if (observation.source !== "verified-dht" || observation.adnl_id !== adnlId || !Number.isSafeInteger(observation.observed_at)
    || !Number.isSafeInteger(observation.expires_at) || observation.observed_at > now + 5 || observation.expires_at <= now) throw new Error("Unbound or expired network address observation");
  let parsed;
  try { parsed = ipaddr.process(observation.address); } catch { throw new Error("Invalid network address"); }
  if (parsed.range() !== "unicast") throw new Error("Network address is not public unicast");
  const address = parsed.toString();
  const city = db?.city(address), asn = db?.asn(address);
  return { adnl_id: adnlId, public_address: address, public_port: observation.port ?? null, country: label(city?.country?.iso_code), city: label(city?.city?.names?.en),
    asn: asn && Number.isSafeInteger(asn.autonomous_system_number) && asn.autonomous_system_number > 0 ? asn.autonomous_system_number : null,
    provider: label(asn?.autonomous_system_organization), data_center: null, observed_at: observation.observed_at, expires_at: observation.expires_at,
    database: db ? "DB-IP Lite City + ASN" : "not installed", license: db ? "CC BY 4.0" : "not applicable" };
}
// The publisher may append the format it is compatible with, as in
// "DBIP-ASN-Lite (compat=GeoLite2-ASN)". That names the record layout, not
// the product, so it is accepted; any other product name is refused.
const LITE_TYPE = (kind: string) => new RegExp(`^DBIP[-_]${kind}[-_]LITE(?: \\(compat=[A-Za-z0-9-]{1,64}\\))?$`, "i");
export function requireLiteMetadata(cityType: string, asnType: string): void {
  if (!LITE_TYPE("CITY").test(cityType) || !LITE_TYPE("ASN").test(asnType)) throw new Error("Only DB-IP Lite City/ASN databases have the declared licence");
}
export async function openGeo(cityPath?: string, asnPath?: string): Promise<GeoLookup | undefined> {
  if (!cityPath && !asnPath) return undefined;
  if (!cityPath || !asnPath) throw new Error("Both offline City and ASN database paths are required");
  for (const path of [cityPath, asnPath]) {
    const file = await stat(path);
    if (!file.isFile() || file.size > 512 * 1024 * 1024) throw new Error("Offline geo database is not a bounded regular file");
  }
  const city: Reader<CityResponse> = await maxmind.open<CityResponse>(cityPath);
  const asn: Reader<AsnResponse> = await maxmind.open<AsnResponse>(asnPath);
  requireLiteMetadata(city.metadata.databaseType, asn.metadata.databaseType);
  return { city: (ip) => city.get(ip), asn: (ip) => asn.get(ip) };
}
