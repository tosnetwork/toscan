declare module "virtual:uptime-schema" {
  import type { UptimeData } from "@/api/uptime";
  const validate: (value: unknown) => value is UptimeData;
  export default validate;
}
