import "server-only";
import type { PermitProvider } from "./types";
import { PermitStackProvider } from "./permitstack";
import { PolkAccelaProvider } from "./polk-accela";
import { PolkAccelaExportProvider } from "./polk-accela-export-provider";
import { CompositeProvider } from "./composite";
import { PolkPAProvider } from "./polk-pa";
import { DavenportIworqProvider } from "./davenport-iworq";

let provider: PermitProvider | null = null;

/** PermitStack (statewide Florida) is primary. Polk portals, saved Polk Accela exports, and the Davenport iWorQ harvest merge in when they apply. */
export function getProvider(): PermitProvider {
  if (!provider) {
    const extras: PermitProvider[] = [];
    if (process.env.POLK_ACCELA_ENABLED !== "false") extras.push(new PolkAccelaProvider());
    // After the live portal, so a record both return keeps the portal's detail link and contractor.
    if (process.env.POLK_ACCELA_EXPORT_ENABLED !== "false") extras.push(new PolkAccelaExportProvider());
    if (process.env.POLK_PA_ENABLED !== "false") extras.push(new PolkPAProvider());
    if (process.env.DAVENPORT_IWORQ_ENABLED !== "false") extras.push(new DavenportIworqProvider());
    provider = new CompositeProvider(new PermitStackProvider(process.env.PERMITSTACK_API_KEY), extras);
  }
  return provider;
}
