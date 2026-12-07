import { notFound } from "next/navigation";
import Link from "next/link";
import { getProvider } from "@/lib/providers";
import { Permit, ProviderError } from "@/lib/types";
import { parseAddressQuery } from "@/lib/address";
import { AddressSelectionConfigError, signAddressSelection } from "@/lib/address-selection";
import { bestDate, fmtDate, fmtLabel, fmtMoney, sourceAttribution, statusColor } from "@/lib/format";
import PrintButton from "@/components/PrintButton";

/** A real address search needs the same signed selection the results page checks. */
function allPermitsHref(p: Permit): string {
  const address = p.address?.trim() ?? "";
  const parsed = parseAddressQuery(address);
  if (!address || !parsed.number || !parsed.streetName) return "/";
  let token: string;
  try {
    token = signAddressSelection({
      label: address,
      street: address,
      city: p.city,
      state: "FL",
      zip: p.zip,
      county: p.county ?? null,
      unitType: p.unitType ?? null,
      unitNumber: p.unitNumber ?? null,
    });
  } catch (e) {
    if (e instanceof AddressSelectionConfigError) return "/";
    throw e;
  }
  const params = new URLSearchParams({ mode: "address", q: address, sel: token });
  if (p.city) params.set("city", p.city);
  if (p.state) params.set("state", p.state);
  if (p.zip) params.set("zip", p.zip);
  if (p.county) params.set("county", p.county);
  if (p.unitType) params.set("unitType", p.unitType);
  if (p.unitNumber) params.set("unit", p.unitNumber);
  return `/search?${params}`;
}

export default async function PermitPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let p: Permit | null = null;
  let error: string | null = null;
  try {
    p = await getProvider().getPermit(id);
  } catch (e) {
    error = e instanceof ProviderError ? e.message : "Unexpected error while loading this permit.";
    console.error("permit failed", e);
  }
  if (error) {
    return (
      <div className="mx-auto max-w-xl px-4 py-16 text-center" role="alert">
        <h1 className="text-xl font-semibold text-neutral-950">We couldn&apos;t load that permit</h1>
        <p className="mt-2 text-slate-600">{error}</p>
        <Link href="/" className="mt-4 inline-block text-brand-600 underline">Back to search</Link>
      </div>
    );
  }
  if (!p) notFound();

  const dateLabel = p.dateIssued || !p.dateRecorded ? "Permit Issue Date" : "Record date";
  const dateValue = p.dateIssued ? fmtDate(p.dateIssued) : p.dateRecorded ? fmtDate(p.dateRecorded) : fmtDate(p.dateFiled);
  const rows: [string, React.ReactNode][] = [
    ["Permit number", p.permitNumber],
    ["Type / category", fmtLabel(p.category)],
    ["Tags", p.tags.length ? p.tags.map(fmtLabel).join(", ") : null],
    ["Status", fmtLabel(p.status)],
    [dateLabel, dateValue],
    ["Permit Final Date", fmtDate(p.dateCompleted)],
    ["Date filed", p.dateFiled && p.dateIssued ? fmtDate(p.dateFiled) : null],
    ["Date expired", p.dateExpired ? fmtDate(p.dateExpired) : null],
    ["Street address", p.address],
    ["Unit type", p.unitType],
    ["Unit number", p.unitNumber],
    ["City", p.city],
    ["State", p.state],
    ["ZIP", p.zip],
    ["County", p.county],
    ["Parcel ID", p.parcelId],
    ["Jurisdiction", p.jurisdiction],
    ["Property type", fmtLabel(p.propertyType)],
    ["Estimated value", p.estimatedValue != null ? fmtMoney(p.estimatedValue) : null],
    ["Fees", p.feeAmount != null ? fmtMoney(p.feeAmount) : null],
    ["Contractor", p.contractorName],
    ["Contractor license", p.contractorLicense],
    ["Applicant", p.applicantName],
    ["Owner", p.ownerName],
    ["Square footage", p.squareFootage],
    ["Stories / units", p.stories || p.units ? `${p.stories ?? "—"} / ${p.units ?? "—"}` : null],
    ["Source", sourceAttribution(p)],
    ["Record kind", p.recordKind ? fmtLabel(p.recordKind) : null],
  ];

  return (
    <div className="mx-auto max-w-3xl px-4 py-6">
      <div className="no-print flex justify-between mb-4 text-sm">
        <Link href={allPermitsHref(p)} className="text-brand-600 hover:underline">← All permits at this address</Link>
        <PrintButton />
      </div>
      <article className="rounded-xl border border-slate-200 bg-white shadow-sm">
        <header className="border-b border-slate-200 p-5">
          <p className="text-sm text-slate-500">{fmtDate(bestDate(p))} · {p.jurisdiction}</p>
          <h1 className="mt-1 text-2xl font-bold text-neutral-950">Permit {p.permitNumber}</h1>
          <span className={`mt-2 inline-block rounded-full px-2 py-0.5 text-xs font-medium ${statusColor(p.status)}`}>{fmtLabel(p.status)}</span>
          {p.description && <p className="mt-3 text-slate-700">{p.description}</p>}
        </header>
        <dl className="divide-y divide-slate-100">
          {rows.filter(([k, v]) => k.startsWith("Permit ") || (v != null && v !== "" && v !== "—")).map(([k, v]) => (
            <div key={k} className="grid grid-cols-3 gap-4 px-5 py-2.5 text-sm">
              <dt className="text-slate-500">{k}</dt><dd className="col-span-2 text-slate-900">{v}</dd>
            </div>
          ))}
        </dl>
      </article>
      <p className="mt-4 text-xs text-slate-500">This record is from PermitStack&apos;s Florida dataset. Polk County searches can also include county Accela and Property Appraiser records in the results list. Always confirm with the issuing building department.</p>
    </div>
  );
}
